import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import * as schema from "../src/schema";
import type { DB } from "../src/types";
import type { SyncApi } from "../src/api";
import {
  completeSnapshot, enrollWithLocalData, recoverInterruptedEnrollment, replaceLocalWithCloud,
} from "../src/enroll";
import { enqueueOps, outboxCount } from "../src/outbox";
import { getSyncMode, setSyncValue } from "../src/state";
import { applyPullPage } from "../src/apply";
import { SyncEngine } from "../src/engine";

const DEVICE_DDL = readFileSync(resolve(__dirname, "deviceSchema.sql"), "utf8");

function makeDb(): { db: DB; sqlite: Database.Database } {
  const sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON");
  for (const statement of DEVICE_DDL.split("--> statement-breakpoint")) {
    if (statement.trim()) sqlite.exec(statement);
  }
  const db = drizzle(sqlite, { schema }) as unknown as DB;
  return { db, sqlite };
}

function localAccount(db: DB, uuid = "local-account") {
  db.insert(schema.accounts).values({
    uuid, name: "Local account", account_type: "Checking", base_currency: "USD",
    liquidity_type: "Liquid", balance: 0, exchange_rate: 1, balance_usd: 0,
  }).run();
}

const cloudAccount = {
  uuid: "cloud-account", name: "Cloud account", account_type: "Checking",
  base_currency: "USD", liquidity_type: "Liquid", exchange_rate: 1,
  ticker: null, shares_quantity: null, current_price_usd: null, sort_order: null,
  notes: null, is_default: false, is_active: true, exclude_from_reports: false,
  created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z",
};

const emptySnapshot = (over: Record<string, unknown> = {}) => ({
  cursor: 7, accounts: [], categories: [], tags: [], transactions: [], account_adjustments: [],
  tx_after: null, has_more_transactions: false, ...over,
});

describe("crash-safe Cloud enrollment", () => {
  it("rejects pagination that does not advance", async () => {
    const snapshot = vi.fn()
      .mockResolvedValueOnce(emptySnapshot({ tx_after: 1, has_more_transactions: true }))
      .mockResolvedValueOnce(emptySnapshot({ tx_after: 1, has_more_transactions: true }));
    await expect(completeSnapshot({ snapshot } as unknown as SyncApi)).rejects.toThrow(/did not advance/);
  });

  it("downloads every snapshot page before atomically replacing local data", async () => {
    const { db, sqlite } = makeDb();
    try {
      localAccount(db);
      const snapshot = vi.fn()
        .mockResolvedValueOnce(emptySnapshot({ accounts: [cloudAccount], tx_after: 1, has_more_transactions: true }))
        .mockResolvedValueOnce(emptySnapshot({ tx_after: 2, has_more_transactions: false }));
      await replaceLocalWithCloud(db, { snapshot } as unknown as SyncApi);
      expect(snapshot).toHaveBeenCalledTimes(2);
      expect(db.select().from(schema.accounts).all().map((row) => row.uuid)).toEqual(["cloud-account"]);
      expect(getSyncMode(db)).toBe("cloud");
    } finally { sqlite.close(); }
  });

  it("leaves the local ledger untouched when a later snapshot page fails", async () => {
    const { db, sqlite } = makeDb();
    try {
      localAccount(db);
      const snapshot = vi.fn()
        .mockResolvedValueOnce(emptySnapshot({ accounts: [cloudAccount], tx_after: 1, has_more_transactions: true }))
        .mockRejectedValueOnce(new Error("network down"));
      await expect(replaceLocalWithCloud(db, { snapshot } as unknown as SyncApi)).rejects.toThrow("network down");
      expect(db.select().from(schema.accounts).all().map((row) => row.uuid)).toEqual(["local-account"]);
      expect(getSyncMode(db)).toBe("local");
    } finally { sqlite.close(); }
  });

  it("queues edits made while a local archive is uploading", async () => {
    const { db, sqlite } = makeDb();
    try {
      localAccount(db);
      let finish!: (value: { cursor: number }) => void;
      const importArchive = vi.fn(() => new Promise<{ cursor: number }>((resolve) => { finish = resolve; }));
      const enrolling = enrollWithLocalData(db, { importArchive } as unknown as SyncApi);
      await vi.waitFor(() => expect(importArchive).toHaveBeenCalledOnce());
      localAccount(db, "during-upload");
      enqueueOps(db, [{ op_id: "op-1", type: "delete", entity: "account", uuid: "during-upload" }]);
      finish({ cursor: 11 });
      await enrolling;
      expect(getSyncMode(db)).toBe("cloud");
      expect(outboxCount(db)).toBe(1);
    } finally { sqlite.close(); }
  });

  it("recovers interrupted enrollment without deleting data", () => {
    const { db, sqlite } = makeDb();
    try {
      localAccount(db);
      setSyncValue(db, "mode", "enrolling");
      enqueueOps(db, [{ op_id: "op-1", type: "delete", entity: "account", uuid: "local-account" }]);
      expect(recoverInterruptedEnrollment(db)).toBe(true);
      expect(getSyncMode(db)).toBe("local");
      expect(outboxCount(db)).toBe(1);
      expect(db.select().from(schema.accounts).all()).toHaveLength(1);
    } finally { sqlite.close(); }
  });

  it("will not replace local data while post-backup edits are pending", async () => {
    const { db, sqlite } = makeDb();
    try {
      localAccount(db);
      setSyncValue(db, "mode", "enrolling");
      enqueueOps(db, [{ op_id: "op-1", type: "delete", entity: "account", uuid: "local-account" }]);
      setSyncValue(db, "mode", "local");
      const snapshot = vi.fn().mockResolvedValue(emptySnapshot({ accounts: [cloudAccount] }));
      await expect(replaceLocalWithCloud(db, { snapshot } as unknown as SyncApi)).rejects.toThrow(/changed/i);
      expect(snapshot).not.toHaveBeenCalled();
    } finally { sqlite.close(); }
  });

  it("rejects malformed Cloud payloads atomically", () => {
    const { db, sqlite } = makeDb();
    try {
      expect(() => applyPullPage(db, [{
        seq: 1, entity: "account", uuid: "bad-account", op: "upsert", actor: null,
        at: "2026-01-01T00:00:00.000Z", data: { name: "Missing required fields" },
      }], 1)).toThrow(/account payload/);
      expect(db.select().from(schema.accounts).all()).toHaveLength(0);
    } finally { sqlite.close(); }
  });

  it("keeps exactly one default account when Cloud changes conflict", () => {
    const { db, sqlite } = makeDb();
    try {
      applyPullPage(db, [
        { seq: 1, entity: "account", uuid: "default-a", op: "upsert", actor: null,
          at: "2026-01-01T00:00:00.000Z", data: { ...cloudAccount, name: "Default A", is_default: true } },
        { seq: 2, entity: "account", uuid: "default-b", op: "upsert", actor: null,
          at: "2026-01-01T00:00:01.000Z", data: { ...cloudAccount, name: "Default B", is_default: true } },
      ], 2);
      expect(db.select({ uuid: schema.accounts.uuid }).from(schema.accounts)
        .where(eq(schema.accounts.is_default, true)).all()).toEqual([{ uuid: "default-b" }]);
    } finally { sqlite.close(); }
  });

  it("stops a paginated pull whose cursor does not advance", async () => {
    const { db, sqlite } = makeDb();
    try {
      setSyncValue(db, "mode", "cloud");
      setSyncValue(db, "client_id", "client-1");
      const pull = vi.fn().mockResolvedValue({ cursor: 0, has_more: true, changes: [] });
      const engine = new SyncEngine(db, { pull } as unknown as SyncApi);
      await engine.syncNow({ force: true });
      expect(pull).toHaveBeenCalledOnce();
      expect(engine.getStatus().state).toBe("error");
    } finally { sqlite.close(); }
  });
});
