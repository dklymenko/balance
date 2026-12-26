// The "Balance archive" (Archive v1): one portable, versioned JSON that is the
// cross-edition data contract — produced by every edition's export, consumed
// by the SaaS import (feat/data-import) and the desktop migration wizard.
// Ported from Balance-saas server/src/routes/data.ts validators (kept in sync
// by hand until @balance/core is vendored). Money is integer cents in the
// archive regardless of edition. Row ids exist only so the importer can remap
// cross-references — they are never reused.
//
// Device-sync extension: each row MAY carry a `uuid`, which the sync
// import preserves so every local row acquires server identity with nothing
// re-downloaded. Plain Archive v1 files without uuids stay valid.
//
// Later additions, all optional so older archives import unchanged: each
// transaction's bank-import and review state (external_id, pending,
// needs_review, possible_duplicate_of; absent = a manual, reviewed row) and
// the transaction_splits table (absent = nothing is split).

import { isStorableCents, type TransactionType } from "./finance.js";
import { splitPartsError } from "./split.js";

export const ARCHIVE_FORMAT = "balance-archive";
export const ARCHIVE_VERSION = 1;

const ACCOUNT_TYPES = new Set<string>([
  "Cash", "Checking", "Savings", "CC", "Investment", "Roth401k", "401k", "HSA",
  "Asset-NonLiquid", "RSU",
]);
const LIQUIDITY_TYPES = new Set<string>(["Liquid", "Invested", "Locked"]);
const TX_TYPES = new Set<string>(["debit", "credit", "transfer"]);
const CATEGORY_KINDS = new Set<string>(["income", "expense", "both"]);

// Generous per-table row caps so a malformed or hostile archive cannot make
// the importer chew through unbounded work.
const MAX_ROWS: Record<string, number> = {
  accounts: 2_000,
  categories: 2_000,
  tags: 5_000,
  transactions: 200_000,
  account_adjustments: 20_000,
  transaction_tags: 400_000,
  transaction_splits: 400_000,
};
const MAX_STR = 10_000;

export class ArchiveError extends Error {}

function must(cond: boolean, msg: string): asserts cond {
  if (!cond) throw new ArchiveError(msg);
}

const isCents = isStorableCents;

// A transfer leg's money is consistent when amount_usd = round(amount_fx x
// exchange_rate), which is how every edition derives USD, or when amount_fx =
// round(amount_usd / exchange_rate), which is how both editions derive the
// counterpart leg from the other leg's USD value. At a rate above 1 only the
// second rule may hold: USD 1.01 -> GBP 0.80 at 1.27 -> USD 1.02.
export function isConsistentTransferLeg(leg: { amount_fx: number; exchange_rate: number; amount_usd: number }): boolean {
  return isCents(leg.amount_fx) && isCents(leg.amount_usd) && (
    Math.round(leg.amount_fx * leg.exchange_rate) === leg.amount_usd ||
    Math.round(leg.amount_usd / leg.exchange_rate) === leg.amount_fx
  );
}

function isPositiveId(v: unknown): v is number {
  return isCents(v) && v > 0;
}

function isDate(v: unknown): v is string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const [year, month, day] = v.split("-").map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
}

function requireUniqueIds(rows: Array<{ id: number }>, table: string): void {
  must(new Set(rows.map((row) => row.id)).size === rows.length, `${table}.id values must be unique`);
}

function isStr(v: unknown): v is string {
  return typeof v === "string" && v.length <= MAX_STR;
}

function optStr(v: unknown): string | null {
  return isStr(v) ? v : null;
}

function optUuid(v: unknown, field: string): string | undefined {
  if (v === undefined) return undefined;
  must(typeof v === "string" && v.length > 0 && v.length <= 64, `${field} must be a non-empty string of at most 64 characters`);
  return v;
}

function requireUniqueUuids(rows: Array<{ uuid?: string }>, table: string): void {
  const values = rows.flatMap((row) => row.uuid === undefined ? [] : [row.uuid]);
  must(new Set(values).size === values.length, `${table}.uuid values must be unique`);
}

function isRow(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function tableOf(archive: Record<string, unknown>, name: string): Record<string, unknown>[] {
  const raw = archive[name] ?? [];
  must(Array.isArray(raw), `${name} must be an array`);
  must(raw.length <= MAX_ROWS[name], `${name} exceeds the ${MAX_ROWS[name]} row limit`);
  raw.forEach((r) => must(isRow(r), `${name} contains a non-object entry`));
  return raw as Record<string, unknown>[];
}

export interface ArchiveAccount {
  id: number;
  uuid?: string;
  name: string;
  account_type: string;
  base_currency: string;
  liquidity_type: string;
  balance: number;
  exchange_rate: number;
  balance_usd: number;
  ticker: string | null;
  shares_quantity: number | null;
  current_price_usd: number | null;
  sort_order: number | null;
  notes: string | null;
  is_default: boolean;
  is_active: boolean;
  exclude_from_reports: boolean;
  created_at?: string;
  updated_at?: string;
}

export interface ArchiveCategory {
  id: number;
  uuid?: string;
  name: string;
  parent_id: number | null;
  exclude_from_reports?: boolean;
  kind: string;
  created_at?: string;
}

export interface ArchiveTag {
  id: number;
  uuid?: string;
  name: string;
  created_at?: string;
}

export interface ArchiveTransaction {
  id: number;
  uuid?: string;
  account_id: number;
  category_id: number | null;
  date: string;
  description: string;
  amount_fx: number;
  exchange_rate: number;
  amount_usd: number;
  type: string;
  transfer_group_id: string | null;
  transfer_direction?: string | null;
  exclude_from_reports: boolean;
  // Bank import and review state; older archives omit them (defaults below).
  external_id: string | null; // provider transaction identity; null = not imported
  pending: boolean; // bank Pending Transaction
  needs_review: boolean; // the glossary's "Unreviewed"
  possible_duplicate_of: string | null; // uuid of the transaction it may repeat
  created_at?: string;
  updated_at?: string;
}

// One part of a Split Transaction, in its transaction's own currency. USD is
// never carried: every edition re-derives it from the transaction's
// amount_usd (allocateUsdCents), so the parts always add up.
export interface ArchiveSplit {
  transaction_id: number;
  category_id: number | null;
  amount_fx: number; // cents, positive
  position: number; // 0-based order within the transaction
}

export interface ArchiveAdjustment {
  id: number;
  uuid?: string;
  account_id: number;
  old_balance: number;
  new_balance: number;
  reason: string;
  created_at?: string;
}

export interface ArchiveTagLink {
  transaction_id: number;
  tag_id: number;
}

export interface BalanceArchive {
  format: typeof ARCHIVE_FORMAT;
  version: typeof ARCHIVE_VERSION;
  exported_at: string;
  accounts: ArchiveAccount[];
  categories: ArchiveCategory[];
  tags: ArchiveTag[];
  transactions: ArchiveTransaction[];
  account_adjustments: ArchiveAdjustment[];
  transaction_tags: ArchiveTagLink[];
  transaction_splits: ArchiveSplit[];
}

// A transaction's bank-import and review state from an archive row, with
// defaults for archives written before these fields existed. Shared with
// importers that validate rows themselves. possible_duplicate_of is kept as
// given; validateArchive clears one that names no transaction in the archive.
export function archiveImportState(t: Record<string, unknown>): Pick<ArchiveTransaction, "external_id" | "pending" | "needs_review" | "possible_duplicate_of"> {
  must(t.external_id == null || (typeof t.external_id === "string" && t.external_id.length > 0 && t.external_id.length <= 200),
    "transactions.external_id must be a string of 1 to 200 characters or null");
  must(t.pending == null || typeof t.pending === "boolean", "transactions.pending must be a boolean");
  must(t.needs_review == null || typeof t.needs_review === "boolean", "transactions.needs_review must be a boolean");
  must(t.possible_duplicate_of == null || (typeof t.possible_duplicate_of === "string" &&
    t.possible_duplicate_of.length > 0 && t.possible_duplicate_of.length <= 64),
  "transactions.possible_duplicate_of must be a string of 1 to 64 characters or null");
  return {
    external_id: t.external_id == null ? null : (t.external_id as string),
    pending: t.pending === true,
    needs_review: t.needs_review === true,
    possible_duplicate_of: t.possible_duplicate_of == null ? null : (t.possible_duplicate_of as string),
  };
}

export function requireUniqueExternalIds(rows: Array<{ external_id: string | null }>): void {
  const values = rows.flatMap((row) => row.external_id == null ? [] : [row.external_id]);
  must(new Set(values).size === values.length, "transactions.external_id values must be unique");
}

// Validate an untrusted parsed-JSON value into a typed archive. Throws
// ArchiveError with a row-level message on the first violation — the caller
// treats any throw as "not a valid Balance archive" (all-or-nothing).
export function validateArchive(raw: unknown): BalanceArchive {
  must(isRow(raw), "archive must be an object");
  must(
    raw.format === ARCHIVE_FORMAT && raw.version === ARCHIVE_VERSION,
    `Expected a Balance archive ({ format: "${ARCHIVE_FORMAT}", version: ${ARCHIVE_VERSION} })`,
  );

  const accounts = tableOf(raw, "accounts").map((a): ArchiveAccount => {
    must(isPositiveId(a.id), "accounts.id must be a positive integer");
    must(isStr(a.name) && a.name.trim().length > 0 && a.name.length <= 200, "accounts.name is required");
    must(typeof a.account_type === "string" && ACCOUNT_TYPES.has(a.account_type), "invalid accounts.account_type");
    must(typeof a.liquidity_type === "string" && LIQUIDITY_TYPES.has(a.liquidity_type), "invalid accounts.liquidity_type");
    must(isCents(a.balance) && isCents(a.balance_usd), "account balances must be integer cents");
    must(a.current_price_usd == null || (isCents(a.current_price_usd) && a.current_price_usd >= 0), "accounts.current_price_usd must be non-negative integer cents or null");
    must(typeof a.exchange_rate === "number" && Number.isFinite(a.exchange_rate) && a.exchange_rate > 0 && a.exchange_rate <= 1e9, "accounts.exchange_rate must be positive");
    must(a.shares_quantity == null || (typeof a.shares_quantity === "number" && Number.isFinite(a.shares_quantity) && a.shares_quantity >= 0 && a.shares_quantity <= 1e9), "invalid accounts.shares_quantity");
    if (a.account_type === "RSU" && typeof a.shares_quantity === "number" && typeof a.current_price_usd === "number") {
      must(isCents(Math.round(a.shares_quantity * a.current_price_usd)), "accounts RSU market value is outside the supported money range");
    }
    must(a.base_currency == null || (typeof a.base_currency === "string" && /^[A-Z]{3}$/.test(a.base_currency)), "invalid accounts.base_currency");
    must(a.ticker == null || (typeof a.ticker === "string" && a.ticker.length <= 32), "invalid accounts.ticker");
    return {
      id: a.id,
      uuid: optUuid(a.uuid, "accounts.uuid"),
      name: a.name,
      account_type: a.account_type,
      base_currency: optStr(a.base_currency) ?? "USD",
      liquidity_type: a.liquidity_type,
      balance: a.balance,
      exchange_rate: a.exchange_rate,
      balance_usd: a.balance_usd,
      ticker: optStr(a.ticker),
      shares_quantity: typeof a.shares_quantity === "number" ? a.shares_quantity : null,
      current_price_usd: a.current_price_usd == null ? null : (a.current_price_usd as number),
      sort_order: isCents(a.sort_order) ? a.sort_order : null,
      notes: optStr(a.notes),
      is_default: a.is_default === true,
      is_active: a.is_active !== false,
      exclude_from_reports: a.exclude_from_reports === true,
      ...(isStr(a.created_at) ? { created_at: a.created_at } : {}),
      ...(isStr(a.updated_at) ? { updated_at: a.updated_at } : {}),
    };
  });
  requireUniqueIds(accounts, "accounts");
  requireUniqueUuids(accounts, "accounts");
  const accountIds = new Set(accounts.map((a) => a.id));

  const categories = tableOf(raw, "categories").map((c): ArchiveCategory => {
    must(isPositiveId(c.id), "categories.id must be a positive integer");
    must(isStr(c.name) && c.name.trim().length > 0 && c.name.length <= 200, "categories.name is required");
    must(c.parent_id == null || isPositiveId(c.parent_id), "categories.parent_id must be a positive integer or null");
    const kind = typeof c.kind === "string" && CATEGORY_KINDS.has(c.kind) ? c.kind : "expense";
    return {
      id: c.id,
      uuid: optUuid(c.uuid, "categories.uuid"),
      name: c.name,
      exclude_from_reports: c.exclude_from_reports === true,
      parent_id: c.parent_id == null ? null : (c.parent_id as number),
      kind,
      ...(isStr(c.created_at) ? { created_at: c.created_at } : {}),
    };
  });
  requireUniqueIds(categories, "categories");
  requireUniqueUuids(categories, "categories");
  const categoryIds = new Set(categories.map((c) => c.id));
  const categoryById = new Map(categories.map((c) => [c.id, c]));
  for (const c of categories) {
    must(c.parent_id == null || categoryIds.has(c.parent_id), "categories.parent_id references a missing category");
    must(c.parent_id !== c.id, "category cannot be its own parent");
    must(c.parent_id == null || categoryById.get(c.parent_id)?.parent_id == null, "categories may be at most one level deep");
  }

  const tags = tableOf(raw, "tags").map((t): ArchiveTag => {
    must(isPositiveId(t.id), "tags.id must be a positive integer");
    must(isStr(t.name) && t.name.trim().length > 0 && t.name.length <= 100, "tags.name is required");
    return {
      id: t.id,
      uuid: optUuid(t.uuid, "tags.uuid"),
      name: t.name,
      ...(isStr(t.created_at) ? { created_at: t.created_at } : {}),
    };
  });
  requireUniqueIds(tags, "tags");
  requireUniqueUuids(tags, "tags");
  const tagIds = new Set(tags.map((t) => t.id));

  const transactions = tableOf(raw, "transactions").map((t): ArchiveTransaction => {
    must(isPositiveId(t.id), "transactions.id must be a positive integer");
    must(isPositiveId(t.account_id) && accountIds.has(t.account_id), "transactions.account_id references a missing account");
    must(t.category_id == null || (isPositiveId(t.category_id) && categoryIds.has(t.category_id)), "transactions.category_id references a missing category");
    must(isDate(t.date), "transactions.date must be a real calendar date in YYYY-MM-DD format");
    must(isCents(t.amount_fx) && t.amount_fx > 0 && isCents(t.amount_usd), "transaction amounts must be positive integer cents");
    must(typeof t.exchange_rate === "number" && Number.isFinite(t.exchange_rate) && t.exchange_rate > 0 && t.exchange_rate <= 1e9, "transactions.exchange_rate must be positive");
    must(typeof t.type === "string" && TX_TYPES.has(t.type), "invalid transactions.type");
    const direction = t.transfer_direction === "out" || t.transfer_direction === "in" ? t.transfer_direction : null;
    return {
      id: t.id,
      uuid: optUuid(t.uuid, "transactions.uuid"),
      account_id: t.account_id,
      category_id: t.category_id == null ? null : (t.category_id as number),
      date: t.date,
      description: optStr(t.description) ?? "",
      amount_fx: t.amount_fx,
      exchange_rate: t.exchange_rate,
      amount_usd: t.amount_usd,
      type: t.type,
      transfer_group_id: optStr(t.transfer_group_id),
      transfer_direction: direction,
      exclude_from_reports: t.exclude_from_reports === true,
      ...archiveImportState(t),
      ...(isStr(t.created_at) ? { created_at: t.created_at } : {}),
      ...(isStr(t.updated_at) ? { updated_at: t.updated_at } : {}),
    };
  });
  requireUniqueIds(transactions, "transactions");
  requireUniqueUuids(transactions, "transactions");
  requireUniqueExternalIds(transactions);
  // A duplicate flag must name a transaction in this archive by uuid; one
  // that does not (an archive without uuids) cannot resolve after import.
  const txUuids = new Set(transactions.flatMap((t) => t.uuid === undefined ? [] : [t.uuid]));
  for (const t of transactions) {
    if (t.possible_duplicate_of != null && !txUuids.has(t.possible_duplicate_of)) t.possible_duplicate_of = null;
  }

  const transferGroups = new Map<string, ArchiveTransaction[]>();
  for (const transaction of transactions) {
    if (transaction.type !== "transfer") {
      must(transaction.transfer_group_id == null && transaction.transfer_direction == null, "non-transfer transactions cannot carry transfer metadata");
      const derived = Math.round(transaction.amount_fx * transaction.exchange_rate);
      must(isCents(derived), "transactions.amount_usd is outside the supported money range");
      must(transaction.amount_usd === derived, "transactions.amount_usd must equal amount_fx x exchange_rate");
      continue;
    }
    must(transaction.category_id == null, "transfer transactions cannot have a category");
    must(typeof transaction.transfer_group_id === "string" && transaction.transfer_group_id.length > 0 && transaction.transfer_group_id.length <= 64, "transfer transactions require a transfer_group_id");
    const group = transferGroups.get(transaction.transfer_group_id);
    if (group) group.push(transaction); else transferGroups.set(transaction.transfer_group_id, [transaction]);
  }
  for (const group of transferGroups.values()) {
    must(group.length === 2, "each transfer group must contain exactly two legs");
    must(group[0].account_id !== group[1].account_id, "transfer legs must use different accounts");
    const out = group.filter((row) => row.transfer_direction === "out");
    const incoming = group.filter((row) => row.transfer_direction === "in");
    if (out.length === 0 && incoming.length === 0) {
      group.sort((a, b) => a.id - b.id);
      group[0].transfer_direction = "out";
      group[1].transfer_direction = "in";
    } else if (out.length === 1 && incoming.length === 0) {
      group.find((row) => row.transfer_direction == null)!.transfer_direction = "in";
    } else if (incoming.length === 1 && out.length === 0) {
      group.find((row) => row.transfer_direction == null)!.transfer_direction = "out";
    }
    must(group.filter((row) => row.transfer_direction === "out").length === 1 &&
      group.filter((row) => row.transfer_direction === "in").length === 1,
    "each transfer group must contain one inbound and one outbound leg");
    const outbound = group.find((row) => row.transfer_direction === "out")!;
    const inbound = group.find((row) => row.transfer_direction === "in")!;
    must(outbound.amount_usd === inbound.amount_usd, "transfer legs must carry the same amount_usd");
    must(isConsistentTransferLeg(outbound), "outbound transfer amount is inconsistent");
    must(isConsistentTransferLeg(inbound), "inbound transfer amount is inconsistent");
  }
  const txIds = new Set(transactions.map((t) => t.id));

  const account_adjustments = tableOf(raw, "account_adjustments").map((a): ArchiveAdjustment => {
    must(isPositiveId(a.id), "account_adjustments.id must be a positive integer");
    must(isPositiveId(a.account_id) && accountIds.has(a.account_id), "account_adjustments.account_id references a missing account");
    must(isCents(a.old_balance) && isCents(a.new_balance), "adjustment balances must be integer cents");
    return {
      id: a.id,
      uuid: optUuid(a.uuid, "account_adjustments.uuid"),
      account_id: a.account_id,
      old_balance: a.old_balance,
      new_balance: a.new_balance,
      reason: optStr(a.reason) ?? "",
      ...(isStr(a.created_at) ? { created_at: a.created_at } : {}),
    };
  });
  requireUniqueIds(account_adjustments, "account_adjustments");
  requireUniqueUuids(account_adjustments, "account_adjustments");

  const transaction_tags = tableOf(raw, "transaction_tags").map((l): ArchiveTagLink => {
    must(isPositiveId(l.transaction_id) && txIds.has(l.transaction_id), "transaction_tags.transaction_id references a missing transaction");
    must(isPositiveId(l.tag_id) && tagIds.has(l.tag_id), "transaction_tags.tag_id references a missing tag");
    return { transaction_id: l.transaction_id, tag_id: l.tag_id };
  });
  must(new Set(transaction_tags.map((link) => `${link.transaction_id}:${link.tag_id}`)).size === transaction_tags.length, "transaction_tags entries must be unique");

  // Split parts: grouped per transaction in position order (ties keep file
  // order), renumbered 0..n-1, and held to the same rules as a live split.
  const txById = new Map(transactions.map((t) => [t.id, t]));
  const partsByTx = new Map<number, ArchiveSplit[]>();
  tableOf(raw, "transaction_splits").forEach((p, index) => {
    must(isPositiveId(p.transaction_id) && txIds.has(p.transaction_id), "transaction_splits.transaction_id references a missing transaction");
    must(p.category_id == null || (isPositiveId(p.category_id) && categoryIds.has(p.category_id)), "transaction_splits.category_id references a missing category");
    must(isCents(p.amount_fx) && p.amount_fx > 0, "transaction_splits.amount_fx must be positive integer cents");
    must(p.position == null || isCents(p.position), "transaction_splits.position must be an integer");
    const list = partsByTx.get(p.transaction_id) ?? [];
    list.push({
      transaction_id: p.transaction_id,
      category_id: p.category_id == null ? null : (p.category_id as number),
      amount_fx: p.amount_fx,
      position: typeof p.position === "number" ? p.position : index,
    });
    partsByTx.set(p.transaction_id, list);
  });
  const transaction_splits: ArchiveSplit[] = [];
  for (const [txId, list] of partsByTx) {
    const parent = txById.get(txId)!;
    list.sort((a, b) => a.position - b.position);
    const structural = splitPartsError(parent.amount_fx, parent.type as TransactionType, list);
    must(structural === null, `transaction_splits for transaction ${txId}: ${structural}`);
    must(parent.category_id == null, `transaction ${txId} is split and cannot also have a category`);
    must(parent.type !== "debit" || list.every((p) => p.category_id == null || categoryById.get(p.category_id)!.kind !== "income"),
      "an income category can't be used on a debit split part");
    list.forEach((p, i) => transaction_splits.push({ ...p, position: i }));
  }

  return {
    format: ARCHIVE_FORMAT,
    version: ARCHIVE_VERSION,
    exported_at: isStr(raw.exported_at) ? raw.exported_at : new Date().toISOString(),
    accounts,
    categories,
    tags,
    transactions,
    account_adjustments,
    transaction_tags,
    transaction_splits,
  };
}
