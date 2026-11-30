import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { validateEntityData, type PullChange } from "@balance/core";
import * as schema from "../src/schema";
import type { DB } from "../src/types";
import { applyPullPage } from "../src/apply";
import { upsertTransactionOp } from "../src/ops";
import { splitPartsWire } from "../src/splits";

// A transaction's stored USD travels on the wire. A transfer's derived leg
// has amount_fx = round(amount_usd / rate), so re-deriving USD from it can
// miss the other leg by a cent: USD 1.01 -> GBP 0.80 at 1.27 -> USD 1.02.

const DEVICE_DDL = readFileSync(resolve(__dirname, "deviceSchema.sql"), "utf8");

function makeDb(): DB {
  const sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON");
  for (const statement of DEVICE_DDL.split("--> statement-breakpoint")) {
    if (statement.trim()) sqlite.exec(statement);
  }
  return drizzle(sqlite, { schema }) as unknown as DB;
}

const USD = "11111111-1111-4111-8111-111111111111";
const GBP = "22222222-2222-4222-8222-222222222222";
const OUT = "33333333-3333-4333-8333-333333333333";
const IN = "44444444-4444-4444-8444-444444444444";
const T0 = "2026-03-01T00:00:00.000Z";

const account = (name: string, base_currency: string, exchange_rate: number) => ({
  name, account_type: "Checking", base_currency, liquidity_type: "Liquid", exchange_rate,
  ticker: null, shares_quantity: null, current_price_usd: null, sort_order: null, notes: null,
  is_default: false, is_active: true, exclude_from_reports: false, created_at: T0, updated_at: T0,
});
const leg = (account_uuid: string, direction: "out" | "in", amount_fx: number, exchange_rate: number, amount_usd?: number) => ({
  account_uuid, category_uuid: null, date: "2026-03-02", description: "Move", amount_fx, exchange_rate,
  ...(amount_usd !== undefined ? { amount_usd } : {}),
  type: "transfer", transfer_group_id: "group-gbp", transfer_direction: direction,
  exclude_from_reports: false, tag_uuids: [], created_at: T0, updated_at: T0,
});
const up = (entity: PullChange["entity"], uuid: string, data: Record<string, unknown>, seq: number): PullChange =>
  ({ op: "upsert", entity, uuid, data, seq } as unknown as PullChange);

function pullTransfer(db: DB, withUsd: boolean) {
  applyPullPage(db, [
    up("account", USD, account("Checking", "USD", 1), 1),
    up("account", GBP, account("Savings", "GBP", 1.27), 2),
    up("transaction", OUT, leg(USD, "out", 101, 1, withUsd ? 101 : undefined), 3),
    up("transaction", IN, leg(GBP, "in", 80, 1.27, withUsd ? 101 : undefined), 4),
  ], 4);
}
const row = (db: DB, uuid: string) => db.select().from(schema.transactions).where(eq(schema.transactions.uuid, uuid)).get()!;

describe("amount_usd on the sync wire", () => {
  it("stores the sent amount_usd, so a GBP transfer's legs match to the cent", () => {
    const db = makeDb();
    pullTransfer(db, true);
    expect(row(db, OUT).amount_usd).toBe(101);
    expect(row(db, IN).amount_usd).toBe(101);
  });

  it("derives amount_usd for an older server that omits it", () => {
    const db = makeDb();
    pullTransfer(db, false);
    expect(row(db, OUT).amount_usd).toBe(101);
    expect(row(db, IN).amount_usd).toBe(102);
  });

  it("pushes the stored amount_usd back, and a round trip keeps every cent", () => {
    const db = makeDb();
    pullTransfer(db, true);
    const pushed = [OUT, IN].map((uuid) => {
      const r = row(db, uuid);
      const op = upsertTransactionOp(r, r.account_id === row(db, OUT).account_id ? USD : GBP, null, [], splitPartsWire(db, r.id));
      expect(() => validateEntityData("transaction", op.data)).not.toThrow();
      return op;
    });
    expect(pushed.map((op) => op.data.amount_usd)).toEqual([101, 101]);
    // The pushed records come back as the next pull: nothing drifts.
    const again = makeDb();
    applyPullPage(again, [
      up("account", USD, account("Checking", "USD", 1), 1),
      up("account", GBP, account("Savings", "GBP", 1.27), 2),
      up("transaction", OUT, pushed[0].data, 3),
      up("transaction", IN, pushed[1].data, 4),
    ], 4);
    expect([row(again, OUT).amount_usd, row(again, IN).amount_usd]).toEqual([101, 101]);
    expect(row(again, IN).amount_fx).toBe(80);
  });

  it("rejects an amount_usd outside the money range", () => {
    const data = leg(GBP, "in", 80, 1.27, 101);
    expect(() => validateEntityData("transaction", { ...data, amount_usd: 2 ** 31 })).toThrow(/amount_usd/);
    expect(() => validateEntityData("transaction", { ...data, amount_usd: -1 })).toThrow(/amount_usd/);
    expect(() => validateEntityData("transaction", { ...data, amount_usd: 1.5 })).toThrow(/amount_usd/);
  });
});
