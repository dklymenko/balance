import { asc, eq, inArray } from "drizzle-orm";
import { allocateUsdCents, splitPartsError } from "@balance/core";
import type { DrizzleDB } from "../db/types.js";
import { categories, transactionSplits, type TransactionType } from "../db/schema.js";

// Split Transaction parts and the bank-owned rule for imported rows, the
// local half of Balance Cloud's services/ledger.ts rules, so a Synced
// Desktop gives the same answer offline that Cloud gives online (and a
// Standalone Desktop can keep parts locally).

type Exec = Pick<DrizzleDB, "select" | "insert" | "delete">;

export interface SplitPartInput {
  category_id: number | null;
  amount_fx: number; // cents, positive
}

// Same wording and code as Cloud; Desktop has no import to discard.
export const BANK_OWNED_MESSAGE = "This amount comes from your bank and can't be edited.";
export const SPLIT_CATEGORY_MESSAGE =
  "This transaction is split across categories. Remove the split first (send splits: []) to give it one category.";

export function httpError(status: 400 | 404 | 409, message: string, code?: string): Error {
  return Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
}

// Imported rows (external_id IS NOT NULL): amount, date, type and account
// belong to the bank feed. Sending the same values is fine.
export function changesBankOwnedFields(
  old: { amount_fx: number; date: string; type: TransactionType; account_id: number },
  next: { amount_fx: number; date: string; type: TransactionType; account_id: number },
): boolean {
  return next.amount_fx !== old.amount_fx || next.date !== old.date || next.type !== old.type || next.account_id !== old.account_id;
}

export async function splitPartsFor(exec: Exec, transactionId: number) {
  return exec.select().from(transactionSplits)
    .where(eq(transactionSplits.transaction_id, transactionId))
    .orderBy(asc(transactionSplits.position), asc(transactionSplits.id));
}

// Structure (2+ parts summing exactly to amountFx, not a transfer), then
// every part's category: it exists, and no income category on a debit.
export async function validateSplit(
  exec: Exec,
  amountFx: number,
  type: TransactionType,
  parts: readonly SplitPartInput[],
  code = "invalid_split",
): Promise<void> {
  const structural = splitPartsError(amountFx, type, parts);
  if (structural) throw httpError(400, structural, code);
  const ids = [...new Set(parts.flatMap((p) => (p.category_id != null ? [p.category_id] : [])))];
  if (ids.length === 0) return;
  const cats = await exec.select({ id: categories.id, name: categories.name, kind: categories.kind })
    .from(categories).where(inArray(categories.id, ids));
  if (cats.length !== ids.length) throw httpError(400, "category not found", code);
  const income = type === "debit" ? cats.find((c) => c.kind === "income") : undefined;
  if (income) {
    throw httpError(400, `Category "${income.name}" is an income category and can only be used on credit (money-in) transactions.`, code);
  }
}

// Replace a transaction's parts (none = not split). USD per part is derived
// from the transaction's own amount_usd so the parts always add up to it.
export async function writeSplitParts(
  exec: Exec,
  row: { id: number; amount_usd: number },
  parts: readonly SplitPartInput[] | null,
): Promise<void> {
  await exec.delete(transactionSplits).where(eq(transactionSplits.transaction_id, row.id));
  if (!parts || parts.length === 0) return;
  const usd = allocateUsdCents(parts.map((p) => p.amount_fx), row.amount_usd);
  await exec.insert(transactionSplits).values(parts.map((p, i) => ({
    transaction_id: row.id,
    category_id: p.category_id ?? null,
    amount_fx: p.amount_fx,
    amount_usd: usd[i],
    position: i,
  })));
}

// PATCH body parts: [{ category_id, amount }] in dollars.
export function parseSplitParts(raw: unknown, toCents: (n: number) => number): { parts: SplitPartInput[] } | { error: string } {
  if (!Array.isArray(raw)) return { error: "splits must be an array of { category_id, amount }" };
  if (raw.length > 50) return { error: "A split has at most 50 parts." };
  const parts: SplitPartInput[] = [];
  for (const [i, p] of raw.entries()) {
    if (!p || typeof p !== "object") return { error: `part ${i}: must be an object` };
    const { category_id, amount } = p as { category_id?: unknown; amount?: unknown };
    if (!Number.isSafeInteger(category_id) || (category_id as number) <= 0) return { error: `part ${i}: category_id must be a positive integer` };
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) return { error: `part ${i}: amount must be a positive number` };
    parts.push({ category_id: category_id as number, amount_fx: toCents(amount) });
  }
  return { parts };
}
