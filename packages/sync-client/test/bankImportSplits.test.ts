import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type { PullChange } from "@balance/core";
import * as schema from "../src/schema";
import type { DB } from "../src/types";
import { applyPullPage, hydrateFromSnapshot } from "../src/apply";
import { upsertCategoryOp, upsertTransactionOp } from "../src/ops";
import { splitPartsWire } from "../src/splits";

// Bank-import fields and Split Transaction parts replicate per transaction:
// a device stores them, rebuilds its parts from the wire, and pushes parts
// back on every edit without ever originating import identity.

const DEVICE_DDL = readFileSync(resolve(__dirname, "deviceSchema.sql"), "utf8");

function makeDb(): { db: DB; sqlite: Database.Database } {
  const sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON");
  for (const statement of DEVICE_DDL.split("--> statement-breakpoint")) {
    if (statement.trim()) sqlite.exec(statement);
  }
  return { db: drizzle(sqlite, { schema }) as unknown as DB, sqlite };
}

const ACC = "11111111-1111-4111-8111-111111111111";
const FOOD = "22222222-2222-4222-8222-222222222222";
const HOME = "33333333-3333-4333-8333-333333333333";
const TX = "44444444-4444-4444-8444-444444444444";
const OTHER = "55555555-5555-4555-8555-555555555555";
const T0 = "2026-03-01T00:00:00.000Z";

const account = {
  name: "Checking", account_type: "Checking", base_currency: "USD", liquidity_type: "Liquid", exchange_rate: 1,
  ticker: null, shares_quantity: null, current_price_usd: null, sort_order: null, notes: null,
  is_default: false, is_active: true, exclude_from_reports: false, created_at: T0, updated_at: T0,
};
const category = (name: string) => ({ name, parent_uuid: null, kind: "expense", created_at: T0 });
const txData = (over: Record<string, unknown> = {}) => ({
  account_uuid: ACC, category_uuid: null, date: "2026-03-02", description: "Costco", amount_fx: 10_001,
  exchange_rate: 1.5, type: "debit", transfer_group_id: null, transfer_direction: null,
  exclude_from_reports: false, tag_uuids: [], created_at: T0, updated_at: T0, ...over,
});
const up = (entity: PullChange["entity"], uuid: string, data: Record<string, unknown>, seq: number): PullChange =>
  ({ op: "upsert", entity, uuid, data, seq } as unknown as PullChange);

function seedPage(db: DB, tx: Record<string, unknown>) {
  applyPullPage(db, [
    up("account", ACC, account, 1), up("category", FOOD, category("Food"), 2), up("category", HOME, category("Home"), 3),
    up("transaction", TX, txData(tx), 4),
  ], 4);
}

function storedTx(db: DB) {
  return db.select().from(schema.transactions).where(eq(schema.transactions.uuid, TX)).get()!;
}
function storedParts(db: DB) {
  return db.select({ amount_fx: schema.transactionSplits.amount_fx, amount_usd: schema.transactionSplits.amount_usd, category: schema.categories.name })
    .from(schema.transactionSplits)
    .leftJoin(schema.categories, eq(schema.transactionSplits.category_id, schema.categories.id))
    .orderBy(schema.transactionSplits.position).all();
}

const SPLIT = [{ category_uuid: FOOD, amount_fx: 6_001 }, { category_uuid: HOME, amount_fx: 4_000 }];

describe("bank import and split replication on a device", () => {
  it("replicates category exclusions and tolerates older peers omitting the flag", () => {
    const { db, sqlite } = makeDb();
    try {
      const receive = (seq: number, options: Record<string, unknown>) =>
        applyPullPage(db, [up("category", FOOD, { ...category("Food"), ...options }, seq)], seq);
      const send = () => upsertCategoryOp(db.select().from(schema.categories).get()!, null).data;
      receive(1, { exclude_from_reports: true });
      expect(send().exclude_from_reports).toBe(true);
      receive(2, { name: "Groceries" });
      expect(send()).toMatchObject({ name: "Groceries", exclude_from_reports: true });
      receive(3, { exclude_from_reports: false });
      expect(send().exclude_from_reports).toBe(false);
    } finally { sqlite.close(); }
  });

  it("stores the import fields and the parts, deriving each part's USD from the row", () => {
    const { db, sqlite } = makeDb();
    try {
      seedPage(db, { external_id: "sfin-1", pending: true, needs_review: true, possible_duplicate_of: OTHER, splits: SPLIT });
      expect(storedTx(db)).toMatchObject({
        external_id: "sfin-1", pending: true, needs_review: true, possible_duplicate_of: OTHER, category_id: null, amount_usd: 15_002,
      });
      const parts = storedParts(db);
      expect(parts).toEqual([
        { amount_fx: 6_001, amount_usd: 9_002, category: "Food" },
        { amount_fx: 4_000, amount_usd: 6_000, category: "Home" },
      ]);
      expect(parts[0].amount_usd + parts[1].amount_usd).toBe(15_002);
      expect(splitPartsWire(db, storedTx(db).id)).toEqual(SPLIT);

      // A later version replaces the parts; [] unsplits.
      applyPullPage(db, [up("transaction", TX, txData({ category_uuid: HOME, splits: [], needs_review: false }), 5)], 5);
      expect(storedParts(db)).toEqual([]);
      expect(storedTx(db)).toMatchObject({ needs_review: false, external_id: "sfin-1" });
    } finally { sqlite.close(); }
  });

  it("applies older payloads without the new fields", () => {
    const { db, sqlite } = makeDb();
    try {
      seedPage(db, {});
      expect(storedTx(db)).toMatchObject({ external_id: null, pending: false, needs_review: false, possible_duplicate_of: null });

      seedPage(db, { external_id: "sfin-1", needs_review: true, splits: SPLIT });
      // No import fields and no splits: stored values and parts are kept
      // while the row has no category of its own...
      applyPullPage(db, [up("transaction", TX, txData({ description: "Costco #12" }), 6)], 6);
      expect(storedTx(db)).toMatchObject({ description: "Costco #12", external_id: "sfin-1", needs_review: true });
      expect(storedParts(db)).toHaveLength(2);
      // ...and a category without splits means the split was replaced.
      applyPullPage(db, [up("transaction", TX, txData({ category_uuid: FOOD }), 7)], 7);
      expect(storedParts(db)).toEqual([]);
    } finally { sqlite.close(); }
  });

  it("hydrates fields and parts from a snapshot, replacing old parts", () => {
    const { db, sqlite } = makeDb();
    try {
      seedPage(db, { splits: SPLIT });
      hydrateFromSnapshot(db, {
        cursor: 9,
        accounts: [{ uuid: ACC, ...account }],
        categories: [{ uuid: FOOD, ...category("Food") }, { uuid: HOME, ...category("Home") }],
        tags: [],
        transactions: [{ uuid: TX, ...txData({ external_id: "sfin-9", pending: true, splits: [...SPLIT].reverse() }) }],
        account_adjustments: [],
        tx_after: null,
        has_more_transactions: false,
      } as never, { replace: true });
      expect(storedTx(db)).toMatchObject({ external_id: "sfin-9", pending: true });
      expect(storedParts(db).map((p) => p.category)).toEqual(["Home", "Food"]);
    } finally { sqlite.close(); }
  });

  it("pushes parts on every edit ([] when not split) and never import identity", () => {
    const { db, sqlite } = makeDb();
    try {
      seedPage(db, { external_id: "sfin-1", pending: true, needs_review: true, possible_duplicate_of: OTHER, splits: SPLIT });
      const row = storedTx(db);
      const op = upsertTransactionOp(row, ACC, null, [], splitPartsWire(db, row.id));
      expect(op.data).toMatchObject({ splits: SPLIT, needs_review: true });
      for (const key of ["external_id", "pending", "possible_duplicate_of"]) expect(op.data).not.toHaveProperty(key);

      applyPullPage(db, [up("transaction", TX, txData({ category_uuid: FOOD, splits: [] }), 8)], 8);
      const unsplit = storedTx(db);
      expect(upsertTransactionOp(unsplit, ACC, FOOD, [], splitPartsWire(db, unsplit.id)).data.splits).toEqual([]);
    } finally { sqlite.close(); }
  });

  it("clears a possible duplicate on push after Keep both, and never sends a flag", () => {
    const { db, sqlite } = makeDb();
    try {
      seedPage(db, { external_id: "sfin-1", needs_review: true, possible_duplicate_of: OTHER });
      expect(upsertTransactionOp(storedTx(db), ACC, null, [], []).data).not.toHaveProperty("possible_duplicate_of");
      db.update(schema.transactions).set({ possible_duplicate_of: null }).where(eq(schema.transactions.uuid, TX)).run();
      const op = upsertTransactionOp(storedTx(db), ACC, null, [], []);
      expect(op.data.possible_duplicate_of).toBeNull();
      expect(op.data).not.toHaveProperty("external_id");
    } finally { sqlite.close(); }
  });
});
