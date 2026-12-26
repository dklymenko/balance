import { randomUUID } from "node:crypto";
import { and, eq, gte, inArray, lte, ne, or, sql } from "drizzle-orm";
import { findTransferMatches, predictTransferDirections, transferPairKey, TRANSFER_MATCH_WINDOW_DAYS, type TransferMatchRow } from "@balance/core";
import {
  accounts, categories, transactions, transactionTags, transferMatchDismissals, type TransactionType,
} from "../db/schema.js";
import type { DrizzleDB } from "../db/types.js";
import { runTransaction } from "../db/tx.js";
import { assertStorableCents } from "./finance.js";
import { isSplitTx } from "./categorizedLines.js";
import { recomputeAccounts } from "./recompute.js";
import { recordChange } from "./ledgerHooks.js";
import { httpError, splitPartsFor } from "./splits.js";
import { markCategorizationDirty } from "./categorization.js";

// Convert to Transfer, Transfer Matching links and their undo: the local
// port of Balance Cloud's services/transfers.ts. A person turns an ordinary
// expense/income (manual or imported) into one leg of a transfer between two
// of their accounts, either creating the other leg or linking an existing
// row. This is the one path that may change an imported row's type: its
// amount, date and account stay the bank's, so that account's balance never
// moves (debit -> out leg, credit -> in leg). Every write reports through
// recordChange, so a Synced Desktop pushes the resulting legs to Cloud
// (type, transfer_group_id and transfer_direction are on the wire).

type Row = typeof transactions.$inferSelect;

export interface ConvertToTransferInput {
  counterpart_account_id?: number;
  counterpart_transaction_id?: number;
}

const fail = (message: string, code: string, status: 400 | 404 | 409 = 400): never => {
  throw httpError(status, message, code);
};

function requireId(v: unknown, field: string): asserts v is number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0 || v > 2_147_483_647) {
    fail(`${field} must be a positive integer`, "invalid_id");
  }
}

async function loadRow(db: DrizzleDB, id: number): Promise<Row | undefined> {
  const [row] = await db.select().from(transactions).where(eq(transactions.id, id));
  return row;
}

async function accountOf(db: DrizzleDB, id: number) {
  const [a] = await db.select({ id: accounts.id, uuid: accounts.uuid, name: accounts.name, base_currency: accounts.base_currency, exchange_rate: accounts.exchange_rate })
    .from(accounts).where(eq(accounts.id, id));
  return a;
}

async function assertConvertible(db: DrizzleDB, row: Row, which: string, linking: boolean): Promise<void> {
  if (row.type === "transfer") fail(`${which} is already a transfer.`, "already_transfer");
  if ((await splitPartsFor(db, row.id)).length) fail(`${which} is split; remove the split first.`, "split");
  if (row.pending && !linking) fail(`${which} is still pending at the bank; convert it once it posts.`, "pending");
}

// The fields that make an ordinary row one leg of a transfer: no category,
// reviewed (converting is a person's review), no duplicate question.
function legFields(groupId: string, direction: "out" | "in") {
  return {
    type: "transfer" as TransactionType, transfer_group_id: groupId, transfer_direction: direction,
    transfer_created_by_convert: false, category_id: null, category_source: null,
    needs_review: false, possible_duplicate_of: null, updated_at: new Date().toISOString(),
  };
}

// Fields that turn a transfer leg back into an ordinary row: out -> debit,
// in -> credit, uncategorized and back in review.
export function ordinaryLegFields(leg: Pick<Row, "transfer_direction">) {
  return {
    type: (leg.transfer_direction === "out" ? "debit" : "credit") as TransactionType,
    transfer_group_id: null, transfer_direction: null, transfer_created_by_convert: false,
    category_id: null, category_source: null, needs_review: true, updated_at: new Date().toISOString(),
  };
}

function finish(db: DrizzleDB, legs: Row[], createAccountUuid: string | null = null): Row[] {
  recomputeAccounts(db, legs.map((l) => l.account_id));
  const [source, counterpart] = legs;
  // Publish the conversion once, before sorting the response by direction.
  recordChange({
    entity: "transaction", entityUuid: source.uuid, op: "upsert",
    transfer: {
      op_id: randomUUID(), type: "transfer_convert", uuid: source.uuid,
      transfer_group_id: source.transfer_group_id!, counterpart_uuid: counterpart.uuid,
      create_account_uuid: createAccountUuid, amount_fx: source.amount_fx,
      source_type: source.transfer_direction === "out" ? "debit" : "credit",
    },
  });
  return [legs.find((l) => l.transfer_direction === "out")!, legs.find((l) => l.transfer_direction === "in")!];
}

// POST /api/transactions/:id/convert-to-transfer. Returns [out leg, in leg].
export async function convertToTransfer(db: DrizzleDB, id: number, input: ConvertToTransferInput): Promise<Row[]> {
  requireId(id, "transaction id");
  const linking = input.counterpart_transaction_id !== undefined && input.counterpart_transaction_id !== null;
  if (linking) requireId(input.counterpart_transaction_id, "counterpart_transaction_id");
  if (!linking || input.counterpart_account_id !== undefined) requireId(input.counterpart_account_id, "counterpart_account_id");
  return runTransaction(db, async (tx) => {
    const row = await loadRow(tx, id);
    if (!row) throw httpError(404, "Transaction not found");
    await assertConvertible(tx, row, "This transaction", linking);
    const account = await accountOf(tx, row.account_id);
    if (!account) fail("account not found", "account_not_found");

    if (linking) {
      const other = await loadRow(tx, input.counterpart_transaction_id!);
      if (!other) return fail("The other transaction was not found.", "counterpart_not_found");
      if (other.id === row.id) fail("Pick a different transaction to link with.", "same_transaction");
      if (input.counterpart_account_id !== undefined && other.account_id !== input.counterpart_account_id) {
        fail("The other transaction is not in the chosen account.", "account_mismatch");
      }
      if (other.account_id === row.account_id) fail("Both sides of a transfer can't be in the same account.", "same_account");
      await assertConvertible(tx, other, "The other transaction", linking);
      if (other.type === row.type) fail("A transfer links money out of one account with money into another: pick a transaction in the opposite direction.", "direction_mismatch");
      const otherAccount = (await accountOf(tx, other.account_id))!;
      if (other.amount_fx !== row.amount_fx || otherAccount.base_currency !== account!.base_currency) {
        fail("Both transactions must be the same amount in the same currency.", "amount_mismatch");
      }
      const groupId = randomUUID();
      const legs: Row[] = [];
      for (const r of [row, other]) {
        const [updated] = await tx.update(transactions).set(legFields(groupId, r.type === "debit" ? "out" : "in"))
          .where(eq(transactions.id, r.id)).returning();
        legs.push(updated);
      }
      return finish(tx, legs);
    }

    const counterpartId = input.counterpart_account_id!;
    if (counterpartId === row.account_id) fail("Pick a different account for the other side of the transfer.", "same_account");
    const counterpart = await accountOf(tx, counterpartId);
    if (!counterpart) return fail("account not found", "account_not_found");
    // The new leg carries the same USD value in its own account's currency,
    // like POST /transfer's destination leg.
    const rate = counterpart.exchange_rate;
    if (!Number.isFinite(rate) || rate <= 0) fail("The other account's exchange rate is invalid.", "invalid_rate");
    const amountFx = assertStorableCents(Math.round(row.amount_usd / rate), "transfer amount");
    if (amountFx <= 0) fail("The transfer amount rounds to zero in the other account's currency.", "invalid_amount");
    const direction = row.type === "debit" ? "out" : "in";
    const groupId = randomUUID();
    const [updated] = await tx.update(transactions).set(legFields(groupId, direction))
      .where(eq(transactions.id, row.id)).returning();
    const [created] = await tx.insert(transactions).values({
      account_id: counterpartId, date: row.date, description: row.description,
      amount_fx: amountFx, exchange_rate: rate, amount_usd: row.amount_usd,
      type: "transfer", transfer_group_id: groupId, transfer_direction: direction === "out" ? "in" : "out",
      transfer_created_by_convert: true,
    }).returning();
    const tagIds = (await tx.select({ tag_id: transactionTags.tag_id }).from(transactionTags)
      .where(eq(transactionTags.transaction_id, row.id))).map((t) => t.tag_id);
    if (tagIds.length) await tx.insert(transactionTags).values(tagIds.map((tag_id) => ({ transaction_id: created.id, tag_id })));
    return finish(tx, [updated, created], counterpart.uuid);
  });
}

export interface ConvertFromTransferResult {
  transaction: Row;
  counterpart: Row | null; // null when it was deleted
}

// POST /api/transactions/:id/convert-from-transfer. The opened leg becomes
// an expense (out) or income (in) again, with categoryId if given. The other
// leg is deleted when Convert to transfer created it (never an imported
// row); otherwise it becomes an ordinary row back in review.
export async function convertFromTransfer(db: DrizzleDB, id: number, categoryId: number | null): Promise<ConvertFromTransferResult> {
  requireId(id, "transaction id");
  if (categoryId != null) requireId(categoryId, "category_id");
  return runTransaction(db, async (tx) => {
    const row = await loadRow(tx, id);
    if (!row) throw httpError(404, "Transaction not found");
    if (row.type !== "transfer" || !row.transfer_group_id) fail("This transaction is not a transfer.", "not_transfer");
    const pair = await tx.select().from(transactions)
      .where(and(eq(transactions.transfer_group_id, row.transfer_group_id!), eq(transactions.type, "transfer")));
    const other = pair.find((p) => p.id !== row.id);
    if (pair.length !== 2 || !other || other.transfer_direction === row.transfer_direction) {
      throw httpError(409, "Linked transfer is incomplete and cannot be converted safely");
    }
    const fields = ordinaryLegFields(row);
    let categoryUuid: string | null = null;
    if (categoryId != null) {
      const [cat] = await tx.select({ uuid: categories.uuid, name: categories.name, kind: categories.kind }).from(categories).where(eq(categories.id, categoryId));
      if (!cat) fail("category not found", "category_not_found");
      categoryUuid = cat!.uuid;
      if (cat!.kind === "income" && fields.type === "debit") {
        fail(`Category "${cat!.name}" is an income category and can only be used on credit (money-in) transactions.`, "income_category");
      }
    }

    const [updated] = await tx.update(transactions).set({
      ...fields,
      category_id: categoryId, category_source: categoryId != null ? "user" : null,
      needs_review: false, // a person just decided what this row is
    }).where(eq(transactions.id, row.id)).returning();

    let counterpart: Row | null = null;
    if (other.transfer_created_by_convert && other.external_id == null) {
      await tx.delete(transactions).where(eq(transactions.id, other.id));
    } else {
      [counterpart] = await tx.update(transactions).set(ordinaryLegFields(other)).where(eq(transactions.id, other.id)).returning();
    }
    recordChange({
      entity: "transaction", entityUuid: row.uuid, op: "upsert",
      transfer: {
        op_id: randomUUID(), type: "transfer_undo", uuid: row.uuid,
        transfer_group_id: row.transfer_group_id!, category_uuid: categoryUuid,
      },
    });
    recomputeAccounts(tx, [row.account_id, other.account_id]);
    if (categoryId != null) markCategorizationDirty(tx, 1);
    return { transaction: updated, counterpart };
  });
}

// POST /api/transactions/:id/dismiss-transfer: "Not a transfer". Local
// state (no sync): the pair is never suggested again on this device.
export async function dismissTransferMatch(db: DrizzleDB, id: number, counterpartId: unknown): Promise<void> {
  requireId(id, "transaction id");
  requireId(counterpartId, "counterpart_transaction_id");
  if (id === counterpartId) fail("Pick a different transaction.", "same_transaction");
  const found = await db.select({ id: transactions.id }).from(transactions)
    .where(inArray(transactions.id, [id, counterpartId]));
  if (found.length !== 2) throw httpError(404, "Transaction not found");
  await db.insert(transferMatchDismissals).values({
    transaction_a_id: Math.min(id, counterpartId), transaction_b_id: Math.max(id, counterpartId),
  }).onConflictDoNothing();
}

export interface TransferSuggestion {
  counterpart_transaction_id: number;
  counterpart_account_id: number;
  counterpart_account_name: string | null;
  date: string;
  amount_fx: number; // cents, the counterpart's own currency
  description: string;
}

function shiftDate(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Transfer Matching for the given review rows: the best counterpart of each
// (or none), never applied. The pool is every ordinary unsplit row with one
// of those amounts near those dates, so a match is the same whichever page
// the row is on.
export async function transferSuggestionsFor(
  db: DrizzleDB,
  rows: readonly { id: number; date: string; amount_fx: number }[],
) {
  const matches = new Map<number, TransferSuggestion>();
  const directions = new Map<number, number>();
  if (rows.length === 0) return { matches, directions };
  const dates = rows.map((r) => r.date).sort();
  const pool = await db.select({
    id: transactions.id, account_id: transactions.account_id, account_name: accounts.name,
    currency: accounts.base_currency, type: transactions.type, amount_fx: transactions.amount_fx,
    date: transactions.date, description: transactions.description,
    imported: sql<number>`${transactions.external_id} IS NOT NULL`,
  }).from(transactions)
    .innerJoin(accounts, eq(transactions.account_id, accounts.id))
    .where(and(
      ne(transactions.type, "transfer"),
      inArray(transactions.amount_fx, [...new Set(rows.map((r) => r.amount_fx))]),
      gte(transactions.date, shiftDate(dates[0], -TRANSFER_MATCH_WINDOW_DAYS)),
      lte(transactions.date, shiftDate(dates[dates.length - 1], TRANSFER_MATCH_WINDOW_DAYS)),
      sql`NOT ${isSplitTx()}`,
    ));
  // Only posted, complete transfers teach the household's direction model.
  const history = await db.select({
    account_id: transactions.account_id, description: transactions.description,
    transfer_group_id: transactions.transfer_group_id, transfer_direction: transactions.transfer_direction,
  }).from(transactions).where(and(
    eq(transactions.type, "transfer"), eq(transactions.pending, false),
  ));
  const ids = pool.map((p) => p.id);
  const dismissed = new Set<string>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const found = await db.select({ a: transferMatchDismissals.transaction_a_id, b: transferMatchDismissals.transaction_b_id })
      .from(transferMatchDismissals)
      .where(or(inArray(transferMatchDismissals.transaction_a_id, chunk), inArray(transferMatchDismissals.transaction_b_id, chunk)));
    for (const d of found) dismissed.add(transferPairKey(d.a, d.b));
  }
  const matchRows: TransferMatchRow[] = pool.map((p) => ({ ...p, imported: !!p.imported, split: false }));
  const learned = predictTransferDirections(history, matchRows);
  const pairs = findTransferMatches(matchRows, { dismissed, directions: learned });
  const byId = new Map(pool.map((p) => [p.id, p]));
  const wanted = new Set(rows.map((r) => r.id));
  // A dismissal must not resurface as a prompt to create the other leg.
  const declined = new Set([...dismissed].flatMap((key) => key.split(":").map(Number)));
  for (const [id, account] of learned) {
    if (wanted.has(id) && !declined.has(id)) directions.set(id, account);
  }
  for (const m of pairs) {
    for (const [self, other] of [[m.debit_id, m.credit_id], [m.credit_id, m.debit_id]]) {
      if (!wanted.has(self)) continue;
      const c = byId.get(other)!;
      matches.set(self, {
        counterpart_transaction_id: c.id, counterpart_account_id: c.account_id, counterpart_account_name: c.account_name,
        date: c.date, amount_fx: c.amount_fx, description: c.description,
      });
    }
  }
  return { matches, directions };
}
