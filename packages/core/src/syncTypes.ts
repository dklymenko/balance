// Sync protocol wire types shared by the server and device clients. This file
// is the contract both sides implement so they cannot drift apart silently.
// All wire money is integer cents; all entity
// references are uuids (server integer ids never cross the wire).
//
// Validators are hand-rolled (house style — no schema library): each returns
// the typed value or throws SyncWireError, and is applied to every server
// response before anything touches the local DB.

import { isStorableCents, type TransactionType, type TransferDirection } from "./finance";
import { MAX_SPLIT_PARTS, splitPartsError } from "./split";

export type SyncEntity =
  | "account"
  | "category"
  | "tag"
  | "transaction"
  | "account_adjustment";

export const SYNC_ENTITIES: readonly SyncEntity[] = [
  "account", "category", "tag", "transaction", "account_adjustment",
];

// The production sync server pages transaction snapshots in batches of 5,000.
// Keep the per-response validator aligned with that wire contract; the client
// separately caps a complete enrollment snapshot at 200,000 transactions and
// every HTTP response at 10 MB.
export const SNAPSHOT_TRANSACTION_PAGE_LIMIT = 5_000;

// ---- Entity payloads (syncable fields only; balances never sync — they are
// recomputed from the ledger on each side) ----

export interface AccountData {
  name: string;
  account_type: string;
  base_currency: string;
  liquidity_type: string;
  exchange_rate: number;
  ticker: string | null;
  shares_quantity: number | null;
  current_price_usd: number | null; // cents
  sort_order: number | null;
  notes: string | null;
  is_default: boolean;
  is_active: boolean;
  exclude_from_reports: boolean;
  created_at: string;
  updated_at: string;
}

export interface CategoryData {
  name: string;
  parent_uuid: string | null;
  exclude_from_reports?: boolean;
  kind: string;
  created_at: string;
}

export interface TagData {
  name: string;
  created_at: string;
}

export interface TransactionData {
  account_uuid: string;
  category_uuid: string | null;
  date: string; // YYYY-MM-DD
  description: string;
  amount_fx: number; // cents
  exchange_rate: number;
  // The stored USD value (cents). Optional: older peers omit it and the
  // receiver derives round(amount_fx x exchange_rate). A transfer's derived
  // leg has amount_fx = round(amount_usd / rate), so that recompute can miss
  // the other leg's amount_usd by a cent; sending it keeps the legs equal.
  amount_usd?: number;
  type: TransactionType;
  transfer_group_id: string | null;
  transfer_direction: TransferDirection | null;
  // Server-authored so Convert back can distinguish a synthetic leg from
  // an existing transaction on every replica.
  transfer_created_by_convert?: boolean;
  exclude_from_reports: boolean;
  // Tag links replicate as a replace-the-set list on the transaction (matching
  // PUT /api/tags/transaction/:txId semantics) — naturally LWW, no join-table
  // tombstones.
  tag_uuids: string[];
  // Bank import. Optional on the wire: older servers and devices neither send
  // nor expect them. The server is their only author; a device pushing them
  // back may change needs_review (approving the row) and clear
  // possible_duplicate_of to null ("Keep both"), and nothing else.
  external_id?: string | null; // provider transaction identity; null = not imported
  pending?: boolean; // bank Pending Transaction
  needs_review?: boolean; // the glossary's "Unreviewed"
  possible_duplicate_of?: string | null; // uuid of the transaction it may repeat
  // Split Transaction parts, in the transaction's own currency (cents), in
  // order; [] = not split. Optional: older servers and devices neither send
  // nor expect it, and a push without it leaves the parts unchanged. While
  // split, category_uuid is null. A part's category_uuid is null when its
  // category was deleted.
  splits?: TransactionSplitData[];
  created_at: string;
  updated_at: string;
}

export interface TransactionSplitData {
  category_uuid: string | null;
  amount_fx: number; // cents, positive
}

export interface AdjustmentData {
  account_uuid: string;
  old_balance: number; // cents, observed on the writing device
  new_balance: number; // cents
  reason: string;
  created_at: string;
}

export type EntityData =
  | AccountData
  | CategoryData
  | TagData
  | TransactionData
  | AdjustmentData;

// ---- Push (device → server) ----

export interface UpsertOp {
  op_id: string;
  type: "upsert";
  entity: SyncEntity;
  uuid: string;
  data: Record<string, unknown>;
}

export interface DeleteOp {
  op_id: string;
  type: "delete";
  entity: SyncEntity;
  uuid: string;
}

// Both legs + directions insert atomically server-side via createTransfer.
// Legs later edited/deleted sync as plain upserts/deletes on their leg uuids.
export interface TransferCreateOp {
  op_id: string;
  type: "transfer_create";
  transfer_group_id: string;
  from_account_uuid: string;
  to_account_uuid: string;
  from_leg_uuid: string;
  to_leg_uuid: string;
  date: string;
  description: string;
  amount: number; // cents
}

// Carries old+new observed on the device — the delta is frozen client-side;
// the server inserts the adjustment row and recomputes.
export interface AccountAdjustOp {
  op_id: string;
  type: "account_adjust";
  account_uuid: string;
  adjustment_uuid: string;
  old_balance: number; // cents
  new_balance: number; // cents
  reason: string;
}

// Conversions change a pair atomically. Plain device upserts deliberately
// cannot change a bank-owned type. The server verifies the source and uses
// its own balances, dates and directions, never a stale device copy.
export interface TransferConvertOp {
  op_id: string;
  type: "transfer_convert";
  uuid: string;
  transfer_group_id: string;
  counterpart_uuid: string;
  create_account_uuid: string | null; // null links an existing counterpart
  source_type: "debit" | "credit";
  amount_fx: number;
}

export interface TransferUndoOp {
  op_id: string;
  type: "transfer_undo";
  uuid: string;
  transfer_group_id: string;
  category_uuid: string | null;
}

// Move only the matching category on this transaction, subject to the
// version of its matching amounts and split positions seen on the device.
export interface CategoryRemapOp {
  op_id: string;
  type: "category_remap";
  uuid: string;
  source_uuid: string;
  target_uuid: string;
  version: string;
}

export type PushOp = CategoryRemapOp | UpsertOp | DeleteOp | TransferCreateOp | TransferConvertOp | TransferUndoOp | AccountAdjustOp;

export const PUSH_BATCH_LIMIT = 200;

export interface PushRequest {
  client_id: string;
  base_cursor: number;
  ops: PushOp[];
}

export interface PushConflict {
  reason: "delete_wins" | "stale_overwrite";
  deleted_at?: string;
  deleted_by?: string;
  overwrote_seq?: number;
  overwrote_actor?: string;
}

export interface PushResult {
  op_id: string;
  status: "applied" | "duplicate" | "rejected";
  seq?: number;
  conflict?: PushConflict;
}

export interface PushResponse {
  cursor: number;
  results: PushResult[];
}

// ---- Pull (server → device, coalesced state) ----

export interface PullUpsertChange {
  seq: number;
  entity: SyncEntity;
  uuid: string;
  op: "upsert";
  actor: string | null;
  at: string;
  data: Record<string, unknown>;
}

export interface PullDeleteChange {
  seq: number;
  entity: SyncEntity;
  uuid: string;
  op: "delete";
  actor: string | null;
  at: string;
}

export type PullChange = PullUpsertChange | PullDeleteChange;

export interface PullResponse {
  cursor: number;
  has_more: boolean;
  changes: PullChange[];
}

// ---- Snapshot (new-device hydration) ----

export interface SnapshotResponse {
  cursor: number;
  accounts: ({ uuid: string } & Record<string, unknown>)[];
  categories: ({ uuid: string } & Record<string, unknown>)[];
  tags: ({ uuid: string } & Record<string, unknown>)[];
  transactions: ({ uuid: string } & Record<string, unknown>)[];
  account_adjustments: ({ uuid: string } & Record<string, unknown>)[];
  tx_after: number | null; // pagination handle for the transactions page
  has_more_transactions: boolean;
}

// ---- Validators ----

export class SyncWireError extends Error {}

function must(cond: boolean, msg: string): asserts cond {
  if (!cond) throw new SyncWireError(msg);
}

function isRow(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function isEntity(v: unknown): v is SyncEntity {
  return typeof v === "string" && (SYNC_ENTITIES as string[]).includes(v);
}

const ACCOUNT_TYPES = new Set(["Cash", "Checking", "Savings", "CC", "Investment", "Roth401k", "401k", "HSA", "Asset-NonLiquid", "RSU"]);
const LIQUIDITY_TYPES = new Set(["Liquid", "Invested", "Locked"]);
const CATEGORY_KINDS = new Set(["income", "expense", "both"]);
const MAX_TEXT = 10_000;

function validText(value: unknown, max = MAX_TEXT): value is string {
  return typeof value === "string" && value.length <= max;
}

function validUuid(value: unknown, nullable = false): boolean {
  return (nullable && value === null) || (typeof value === "string" && value.length > 0 && value.length <= 64);
}

function validNumber(value: unknown, max = 1e9, min = 0): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

function validDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
}

function validTimestamp(value: unknown): value is string {
  return validText(value, 64) && value.length > 0 && Number.isFinite(Date.parse(value));
}

function validNullableText(value: unknown, max = MAX_TEXT): boolean {
  return value === null || validText(value, max);
}

function validNullableNumber(value: unknown, max = 1e9): boolean {
  return value === null || validNumber(value, max);
}

// Entity payloads are full replicated records, not partial patches. Keeping
// their validation in the shared wire contract prevents server/device drift.
export function validateEntityData(entity: SyncEntity, raw: unknown): Record<string, unknown> {
  must(isRow(raw), `${entity} payload must be an object`);
  const data = raw;
  const fail = (message: string): never => { throw new SyncWireError(`${entity} payload ${message}`); };
  if (entity === "account") {
    if (!validText(data.name, 200) || data.name.trim().length === 0) fail("has an invalid name");
    if (typeof data.account_type !== "string" || !ACCOUNT_TYPES.has(data.account_type)) fail("has an invalid account_type");
    if (typeof data.base_currency !== "string" || !/^[A-Z]{3}$/.test(data.base_currency)) fail("has an invalid base_currency");
    if (typeof data.liquidity_type !== "string" || !LIQUIDITY_TYPES.has(data.liquidity_type)) fail("has an invalid liquidity_type");
    if (!validNumber(data.exchange_rate, 1e9, Number.MIN_VALUE)) fail("has an invalid exchange_rate");
    if (!validNullableText(data.ticker, 32) || !validNullableNumber(data.shares_quantity) ||
        !(data.current_price_usd === null || (isStorableCents(data.current_price_usd) && data.current_price_usd >= 0)) ||
        !(data.sort_order === null || (Number.isSafeInteger(data.sort_order) && Math.abs(data.sort_order as number) <= 1_000_000)) ||
        !validNullableText(data.notes)) fail("has invalid optional fields");
    if (data.account_type === "RSU" && typeof data.shares_quantity === "number" && typeof data.current_price_usd === "number" &&
        !isStorableCents(Math.round(data.shares_quantity * data.current_price_usd))) fail("has an unrepresentable market value");
    if (typeof data.is_default !== "boolean" || typeof data.is_active !== "boolean" || typeof data.exclude_from_reports !== "boolean") fail("has invalid flags");
  } else if (entity === "category") {
    if (!validText(data.name, 200) || data.name.trim().length === 0 || !validUuid(data.parent_uuid, true) ||
        (data.exclude_from_reports !== undefined && typeof data.exclude_from_reports !== "boolean") ||
        typeof data.kind !== "string" || !CATEGORY_KINDS.has(data.kind)) fail("is invalid");
  } else if (entity === "tag") {
    if (!validText(data.name, 200) || data.name.trim().length === 0) fail("has an invalid name");
  } else if (entity === "transaction") {
    if (!validUuid(data.account_uuid) || !validUuid(data.category_uuid, true) || !validDate(data.date) ||
        !validText(data.description) || !isStorableCents(data.amount_fx) || data.amount_fx <= 0 ||
        !validNumber(data.exchange_rate, 1e9, Number.MIN_VALUE) ||
        (data.type !== "debit" && data.type !== "credit" && data.type !== "transfer") ||
        typeof data.exclude_from_reports !== "boolean") fail("is invalid");
    const isTransfer = data.type === "transfer";
    const hasGroup = typeof data.transfer_group_id === "string" && data.transfer_group_id.length > 0 && data.transfer_group_id.length <= 64;
    const hasDirection = data.transfer_direction === "out" || data.transfer_direction === "in";
    if (isTransfer !== hasGroup || isTransfer !== hasDirection ||
        (!isTransfer && (data.transfer_group_id !== null || data.transfer_direction !== null)) ||
        (isTransfer && data.category_uuid !== null)) fail("has inconsistent transfer metadata");
    if (!Array.isArray(data.tag_uuids) || data.tag_uuids.length > 100 || !data.tag_uuids.every((uuid) => validUuid(uuid)) ||
        new Set(data.tag_uuids).size !== data.tag_uuids.length) fail("has invalid tag references");
    if (!isStorableCents(Math.round((data.amount_fx as number) * (data.exchange_rate as number)))) {
      fail("has an unrepresentable amount_fx x exchange_rate");
    }
    if (data.amount_usd !== undefined && !(isStorableCents(data.amount_usd) && data.amount_usd >= 0)) {
      fail("has an invalid amount_usd");
    }
    // Bank-import fields are optional; validate only those present.
    if ((data.external_id !== undefined && !(data.external_id === null ||
          (validText(data.external_id, 200) && data.external_id.length > 0))) ||
        (data.transfer_created_by_convert !== undefined && typeof data.transfer_created_by_convert !== "boolean") ||
        (data.pending !== undefined && typeof data.pending !== "boolean") ||
        (data.needs_review !== undefined && typeof data.needs_review !== "boolean") ||
        (data.possible_duplicate_of !== undefined && !validUuid(data.possible_duplicate_of, true))) {
      fail("has invalid bank import fields");
    }
    if (data.splits !== undefined) {
      const splits = data.splits;
      if (!Array.isArray(splits) || splits.length > MAX_SPLIT_PARTS ||
          !splits.every((p) => isRow(p) && validUuid(p.category_uuid, true) && isStorableCents(p.amount_fx))) {
        fail("has invalid splits");
      } else if (splits.length > 0) {
        if (splitPartsError(data.amount_fx as number, data.type as TransactionType, splits as { amount_fx: number }[]) ||
            data.category_uuid !== null) fail("has an inconsistent split");
      }
    }
  } else {
    if (!validUuid(data.account_uuid) || !isStorableCents(data.old_balance) || !isStorableCents(data.new_balance) ||
        !validText(data.reason) || data.reason.trim().length === 0) fail("is invalid");
  }
  if (!validTimestamp(data.created_at)) fail("has an invalid created_at");
  if ((entity === "account" || entity === "transaction") && !validTimestamp(data.updated_at)) fail("has an invalid updated_at");
  return data;
}

export function validatePushResponse(raw: unknown): PushResponse {
  must(isRow(raw), "push response must be an object");
  must(typeof raw.cursor === "number" && Number.isSafeInteger(raw.cursor) && raw.cursor >= 0, "push response cursor must be a non-negative integer");
  must(Array.isArray(raw.results), "push response results must be an array");
  must(raw.results.length <= PUSH_BATCH_LIMIT, "push response exceeds the result limit");
  const results = raw.results.map((r): PushResult => {
    must(isRow(r), "push result must be an object");
    must(typeof r.op_id === "string" && r.op_id.length > 0 && r.op_id.length <= 64, "push result op_id is required");
    must(r.status === "applied" || r.status === "duplicate" || r.status === "rejected", "invalid push result status");
    const out: PushResult = { op_id: r.op_id, status: r.status };
    if (typeof r.seq === "number" && Number.isSafeInteger(r.seq) && r.seq >= 0) out.seq = r.seq;
    if (isRow(r.conflict) && (r.conflict.reason === "delete_wins" || r.conflict.reason === "stale_overwrite")) {
      out.conflict = r.conflict as unknown as PushConflict;
    }
    return out;
  });
  must(new Set(results.map((result) => result.op_id)).size === results.length, "push response op_id values must be unique");
  return { cursor: raw.cursor, results };
}

export function validatePullResponse(raw: unknown): PullResponse {
  must(isRow(raw), "pull response must be an object");
  must(typeof raw.cursor === "number" && Number.isSafeInteger(raw.cursor) && raw.cursor >= 0, "pull response cursor must be a non-negative integer");
  must(typeof raw.has_more === "boolean", "pull response has_more must be a boolean");
  must(Array.isArray(raw.changes), "pull response changes must be an array");
  must(raw.changes.length <= 1_000, "pull response exceeds the change limit");
  const changes = raw.changes.map((c): PullChange => {
    must(isRow(c), "pull change must be an object");
    must(typeof c.seq === "number" && Number.isSafeInteger(c.seq) && c.seq >= 0, "pull change seq must be a non-negative integer");
    must(isEntity(c.entity), "pull change entity is invalid");
    must(typeof c.uuid === "string" && c.uuid.length > 0 && c.uuid.length <= 64, "pull change uuid is required");
    const actor = typeof c.actor === "string" ? c.actor : null;
    const at = typeof c.at === "string" ? c.at : "";
    if (c.op === "delete") {
      return { seq: c.seq, entity: c.entity, uuid: c.uuid, op: "delete", actor, at };
    }
    must(c.op === "upsert", "pull change op must be upsert or delete");
    must(isRow(c.data), "pull upsert change requires data");
    return { seq: c.seq, entity: c.entity, uuid: c.uuid, op: "upsert", actor, at, data: c.data };
  });
  for (let i = 0; i < changes.length; i++) {
    must(changes[i].seq <= raw.cursor, "pull change seq cannot exceed the response cursor");
    if (i > 0) must(changes[i].seq > changes[i - 1].seq, "pull changes must have strictly increasing seq values");
  }
  must(new Set(changes.map((change) => `${change.entity}\0${change.uuid}`)).size === changes.length,
    "pull changes must contain at most one record per entity uuid");
  return { cursor: raw.cursor, has_more: raw.has_more, changes };
}

export function validateSnapshotResponse(raw: unknown): SnapshotResponse {
  must(isRow(raw), "snapshot must be an object");
  must(typeof raw.cursor === "number" && Number.isSafeInteger(raw.cursor) && raw.cursor >= 0, "snapshot cursor must be a non-negative integer");
  const table = (name: string, limit: number) => {
    const rows = raw[name] ?? [];
    must(Array.isArray(rows), `snapshot ${name} must be an array`);
    must(rows.length <= limit, `snapshot ${name} exceeds the row limit`);
    rows.forEach((r) => must(isRow(r) && typeof r.uuid === "string" && r.uuid.length > 0 && r.uuid.length <= 64, `snapshot ${name} rows require a uuid`));
    must(new Set(rows.map((row) => (row as { uuid: string }).uuid)).size === rows.length, `snapshot ${name} uuid values must be unique`);
    return rows as ({ uuid: string } & Record<string, unknown>)[];
  };
  must(typeof raw.has_more_transactions === "boolean", "snapshot has_more_transactions must be a boolean");
  must(raw.tx_after === null || (typeof raw.tx_after === "number" && Number.isSafeInteger(raw.tx_after) && raw.tx_after >= 0), "snapshot tx_after must be null or a non-negative integer");
  return {
    cursor: raw.cursor,
    accounts: table("accounts", 2_000),
    categories: table("categories", 2_000),
    tags: table("tags", 5_000),
    transactions: table("transactions", SNAPSHOT_TRANSACTION_PAGE_LIMIT),
    account_adjustments: table("account_adjustments", 20_000),
    tx_after: raw.tx_after as number | null,
    has_more_transactions: raw.has_more_transactions,
  };
}
