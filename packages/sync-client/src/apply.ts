// Applies pulled changes and snapshots to the local DB. Each page commits in
// ONE SQLite transaction together with the cursor write — kill the app
// between apply and cursor persist and the page simply replays because upserts
// are idempotent by uuid.
//
// Apply order: accounts → categories (parents first) → tags → transactions
// (+tag links, split parts) → adjustments; deletes in reverse. Deleting an account fires
// the local ON DELETE CASCADE, mirroring the server cascade.
import { eq, inArray, ne } from "drizzle-orm";
import {
  accounts, accountAdjustments, categories, syncConflicts, syncOutbox, tags, transactions, transactionSplits,
  transactionTags, type AccountType, type CategoryKind, type LiquidityType, type TransactionType, type TransferDirection,
} from "./schema.js";
import type { DB, DbExecutor, Tx } from "./types.js";
import {
  isStorableCents, validateEntityData,
  type PullChange, type PullUpsertChange, type SnapshotResponse, type SyncEntity, type TransactionSplitData,
} from "@balance/core";
import { recomputeAccounts } from "./recompute.js";
import { setCursor, setSyncValue } from "./state.js";
import { replaceSplitPartsFromWire, splitPartsWire } from "./splits.js";

function str(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}
function num(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}
function bool(v: unknown): boolean {
  return v === true;
}
function strOrNull(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}
function numOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function accountIdByUuid(exec: DbExecutor, uuid: string): number | null {
  return exec.select({ id: accounts.id }).from(accounts).where(eq(accounts.uuid, uuid)).get()?.id ?? null;
}
function categoryIdByUuid(exec: DbExecutor, uuid: string | null): number | null {
  if (!uuid) return null;
  return exec.select({ id: categories.id }).from(categories).where(eq(categories.uuid, uuid)).get()?.id ?? null;
}

// An applied upsert fully overwrites the row's syncable fields (LWW) —
// balances stay local-computed.
function applyAccountUpsert(exec: DbExecutor, uuid: string, d: Record<string, unknown>): number {
  const values = {
    name: str(d.name),
    account_type: str(d.account_type, "Checking") as AccountType,
    base_currency: str(d.base_currency, "USD"),
    liquidity_type: str(d.liquidity_type, "Liquid") as LiquidityType,
    exchange_rate: num(d.exchange_rate, 1),
    ticker: strOrNull(d.ticker),
    shares_quantity: numOrNull(d.shares_quantity),
    current_price_usd: numOrNull(d.current_price_usd),
    sort_order: numOrNull(d.sort_order),
    notes: strOrNull(d.notes),
    is_default: bool(d.is_default),
    is_active: d.is_active !== false,
    exclude_from_reports: bool(d.exclude_from_reports),
    updated_at: str(d.updated_at, new Date().toISOString()),
  };
  const existing = accountIdByUuid(exec, uuid);
  let accountId: number;
  if (existing != null) {
    exec.update(accounts).set(values).where(eq(accounts.id, existing)).run();
    accountId = existing;
  } else {
    const [row] = exec
      .insert(accounts)
      .values({ ...values, uuid, created_at: str(d.created_at, new Date().toISOString()) })
      .returning({ id: accounts.id })
      .all();
    accountId = row.id;
  }
  // Account changes are independent LWW records. If two devices nominate
  // different defaults, sequence order deterministically keeps the last one.
  if (values.is_default) {
    exec.update(accounts).set({ is_default: false }).where(ne(accounts.id, accountId)).run();
  }
  return accountId;
}

function applyCategoryUpsert(exec: DbExecutor, uuid: string, d: Record<string, unknown>): void {
  const values = {
    name: str(d.name),
    kind: (str(d.kind, "expense") || "expense") as CategoryKind,
    parent_id: categoryIdByUuid(exec, strOrNull(d.parent_uuid)),
    ...(typeof d.exclude_from_reports === "boolean" && { exclude_from_reports: d.exclude_from_reports }),
  };
  const existing = exec.select({ id: categories.id }).from(categories).where(eq(categories.uuid, uuid)).get();
  if (existing) {
    exec.update(categories).set(values).where(eq(categories.id, existing.id)).run();
  } else {
    exec.insert(categories).values({ ...values, uuid, created_at: str(d.created_at, new Date().toISOString()) }).run();
  }
}

function applyTagUpsert(exec: DbExecutor, uuid: string, d: Record<string, unknown>): void {
  const existing = exec.select({ id: tags.id }).from(tags).where(eq(tags.uuid, uuid)).get();
  if (existing) {
    exec.update(tags).set({ name: str(d.name) }).where(eq(tags.id, existing.id)).run();
  } else {
    exec.insert(tags).values({ uuid, name: str(d.name), created_at: str(d.created_at, new Date().toISOString()) }).run();
  }
}

// Bank-import fields are optional on the wire (older servers never send
// them): a field that is present overwrites, an absent one leaves the stored
// value (its default on a new row).
function importFields(d: Record<string, unknown>) {
  return {
    ...(d.external_id !== undefined ? { external_id: strOrNull(d.external_id) } : {}),
    ...(d.pending !== undefined ? { pending: bool(d.pending) } : {}),
    ...(d.needs_review !== undefined ? { needs_review: bool(d.needs_review) } : {}),
    ...(d.possible_duplicate_of !== undefined ? { possible_duplicate_of: strOrNull(d.possible_duplicate_of) } : {}),
  };
}

// Returns the touched local account ids (old account too, when a pulled edit
// moved the row between accounts).
function applyTransactionUpsert(exec: DbExecutor, uuid: string, d: Record<string, unknown>): number[] {
  const accountId = accountIdByUuid(exec, str(d.account_uuid));
  // Parent missing locally: the account's delete wins server-side and its
  // tombstone reaches us in this or a later page — dropping the upsert is the
  // converged outcome.
  if (accountId == null) return [];
  const values = {
    account_id: accountId,
    category_id: categoryIdByUuid(exec, strOrNull(d.category_uuid)),
    date: str(d.date),
    description: str(d.description),
    amount_fx: num(d.amount_fx),
    exchange_rate: num(d.exchange_rate, 1),
    // The sender's stored USD when present (keeps a transfer's legs equal);
    // older servers omit it and it is derived as before.
    amount_usd: isStorableCents(d.amount_usd) ? d.amount_usd : Math.round(num(d.amount_fx) * num(d.exchange_rate, 1)),
    type: str(d.type, "debit") as TransactionType,
    transfer_group_id: strOrNull(d.transfer_group_id),
    ...(d.transfer_created_by_convert !== undefined ? { transfer_created_by_convert: bool(d.transfer_created_by_convert) } : {}),
    transfer_direction: (d.transfer_direction === "out" || d.transfer_direction === "in"
      ? d.transfer_direction
      : null) as TransferDirection | null,
    exclude_from_reports: bool(d.exclude_from_reports),
    ...importFields(d),
    updated_at: str(d.updated_at, new Date().toISOString()),
  };
  const existing = exec
    .select({ id: transactions.id, account_id: transactions.account_id })
    .from(transactions)
    .where(eq(transactions.uuid, uuid))
    .get();
  let txId: number;
  const touched = [accountId];
  if (existing) {
    exec.update(transactions).set(values).where(eq(transactions.id, existing.id)).run();
    txId = existing.id;
    if (existing.account_id !== accountId) touched.push(existing.account_id);
  } else {
    const [row] = exec
      .insert(transactions)
      .values({ ...values, uuid, created_at: str(d.created_at, new Date().toISOString()) })
      .returning({ id: transactions.id })
      .all();
    txId = row.id;
  }

  // tag_uuids replicate replace-the-set on the transaction.
  const tagUuids = Array.isArray(d.tag_uuids) ? d.tag_uuids.filter((t): t is string => typeof t === "string") : [];
  exec.delete(transactionTags).where(eq(transactionTags.transaction_id, txId)).run();
  if (tagUuids.length > 0) {
    const tagRows = exec.select({ id: tags.id }).from(tags).where(inArray(tags.uuid, tagUuids)).all();
    if (tagRows.length > 0) {
      exec.insert(transactionTags).values(tagRows.map((t) => ({ transaction_id: txId, tag_id: t.id }))).run();
    }
  }
  // Split parts replicate replace-the-list ([] = not split). A payload
  // without splits (an older server) keeps the parts while the row has no
  // category of its own; a category on it means the split was replaced, the
  // same reading Cloud gives a push without splits.
  if (Array.isArray(d.splits)) {
    replaceSplitPartsFromWire(exec, txId, values.amount_usd, d.splits as TransactionSplitData[]);
  } else if (values.category_id != null) {
    exec.delete(transactionSplits).where(eq(transactionSplits.transaction_id, txId)).run();
  } else {
    // Kept parts re-derive their USD from the row's (possibly new) amount.
    const kept = splitPartsWire(exec, txId);
    if (kept.length > 0) replaceSplitPartsFromWire(exec, txId, values.amount_usd, kept);
  }
  return touched;
}

function applyAdjustmentUpsert(exec: DbExecutor, uuid: string, d: Record<string, unknown>): number[] {
  const accountId = accountIdByUuid(exec, str(d.account_uuid));
  if (accountId == null) return [];
  const values = {
    account_id: accountId,
    old_balance: num(d.old_balance),
    new_balance: num(d.new_balance),
    reason: str(d.reason),
  };
  const existing = exec
    .select({ id: accountAdjustments.id })
    .from(accountAdjustments)
    .where(eq(accountAdjustments.uuid, uuid))
    .get();
  if (existing) {
    exec.update(accountAdjustments).set(values).where(eq(accountAdjustments.id, existing.id)).run();
  } else {
    exec.insert(accountAdjustments).values({ ...values, uuid, created_at: str(d.created_at, new Date().toISOString()) }).run();
  }
  return [accountId];
}

// Delete by uuid; local FK cascades reproduce the server-side cascade.
// Returns touched account ids (for recompute) discovered before the delete.
function applyDelete(exec: DbExecutor, entity: SyncEntity, uuid: string): number[] {
  switch (entity) {
    case "account": {
      const row = exec.select({ id: accounts.id }).from(accounts).where(eq(accounts.uuid, uuid)).get();
      if (row) exec.delete(accounts).where(eq(accounts.id, row.id)).run();
      return [];
    }
    case "category": {
      const row = exec.select({ id: categories.id }).from(categories).where(eq(categories.uuid, uuid)).get();
      if (row) exec.delete(categories).where(eq(categories.id, row.id)).run();
      return [];
    }
    case "tag": {
      const row = exec.select({ id: tags.id }).from(tags).where(eq(tags.uuid, uuid)).get();
      if (row) exec.delete(tags).where(eq(tags.id, row.id)).run();
      return [];
    }
    case "transaction": {
      const row = exec
        .select({ id: transactions.id, account_id: transactions.account_id })
        .from(transactions)
        .where(eq(transactions.uuid, uuid))
        .get();
      if (!row) return [];
      exec.delete(transactions).where(eq(transactions.id, row.id)).run();
      return [row.account_id];
    }
    case "account_adjustment": {
      const row = exec
        .select({ id: accountAdjustments.id, account_id: accountAdjustments.account_id })
        .from(accountAdjustments)
        .where(eq(accountAdjustments.uuid, uuid))
        .get();
      if (!row) return [];
      exec.delete(accountAdjustments).where(eq(accountAdjustments.id, row.id)).run();
      return [row.account_id];
    }
  }
}

const UPSERT_ORDER: SyncEntity[] = ["account", "category", "tag", "transaction", "account_adjustment"];

function applyUpsert(exec: DbExecutor, change: PullUpsertChange): number[] {
  validateEntityData(change.entity, change.data);
  switch (change.entity) {
    case "account":
      return [applyAccountUpsert(exec, change.uuid, change.data)];
    case "category":
      applyCategoryUpsert(exec, change.uuid, change.data);
      return [];
    case "tag":
      applyTagUpsert(exec, change.uuid, change.data);
      return [];
    case "transaction":
      return applyTransactionUpsert(exec, change.uuid, change.data);
    case "account_adjustment":
      return applyAdjustmentUpsert(exec, change.uuid, change.data);
  }
}

// One pulled page: apply + persist cursor atomically; recompute every touched
// account before commit so the UI never observes a stale balance.
export function applyPullPage(db: DB, changes: PullChange[], newCursor: number): void {
  db.transaction((tx: Tx) => {
    const touched = new Set<number>();

    for (const entity of UPSERT_ORDER) {
      const upserts = changes.filter((c): c is PullUpsertChange => c.op === "upsert" && c.entity === entity);
      // Parent categories before children so parent_uuid resolves in-page.
      const ordered = entity === "category"
        ? [...upserts.filter((c) => !c.data.parent_uuid), ...upserts.filter((c) => c.data.parent_uuid)]
        : upserts;
      for (const change of ordered) {
        for (const id of applyUpsert(tx, change)) touched.add(id);
      }
    }

    for (const entity of [...UPSERT_ORDER].reverse()) {
      for (const change of changes.filter((c) => c.op === "delete" && c.entity === entity)) {
        for (const id of applyDelete(tx, change.entity, change.uuid)) touched.add(id);
      }
    }

    // Deleted accounts fall out of the recompute set naturally (their rows
    // are gone; recompute of a missing id is a no-op).
    recomputeAccounts(tx, touched);
    setCursor(tx, newCursor);
  });
}

// New-device hydration (wizard branch b/c): snapshot into an empty ledger.
export function hydrateFromSnapshot(
  db: DB,
  snapshot: SnapshotResponse,
  options: { replace?: boolean; activateClientId?: string } = {},
): void {
  db.transaction((tx: Tx) => {
    if (options.replace) {
      tx.delete(transactionSplits).run();
      tx.delete(transactionTags).run();
      tx.delete(transactions).run();
      tx.delete(accountAdjustments).run();
      tx.delete(tags).run();
      tx.delete(categories).run();
      tx.delete(accounts).run();
      tx.delete(syncOutbox).run();
      tx.delete(syncConflicts).run();
    }
    for (const row of snapshot.accounts) { validateEntityData("account", row); applyAccountUpsert(tx, row.uuid, row); }
    const cats = [...snapshot.categories.filter((c) => !c.parent_uuid), ...snapshot.categories.filter((c) => c.parent_uuid)];
    for (const row of cats) { validateEntityData("category", row); applyCategoryUpsert(tx, row.uuid, row); }
    for (const row of snapshot.tags) { validateEntityData("tag", row); applyTagUpsert(tx, row.uuid, row); }
    for (const row of snapshot.transactions) { validateEntityData("transaction", row); applyTransactionUpsert(tx, row.uuid, row); }
    for (const row of snapshot.account_adjustments) { validateEntityData("account_adjustment", row); applyAdjustmentUpsert(tx, row.uuid, row); }
    const ids = tx.select({ id: accounts.id }).from(accounts).all().map((r) => r.id);
    recomputeAccounts(tx, ids);
    setCursor(tx, snapshot.cursor);
    if (options.activateClientId) {
      setSyncValue(tx, "client_id", options.activateClientId);
      setSyncValue(tx, "mode", "cloud");
    }
  });
}
