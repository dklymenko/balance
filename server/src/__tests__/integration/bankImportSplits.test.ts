import { afterEach, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import Database from "better-sqlite3";
import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import { fileURLToPath } from "url";
import { eq } from "drizzle-orm";
import { createApp } from "../../app.js";
import { createTestDb } from "../../test/db.js";
import { transactions, transactionSplits } from "../../db/schema.js";
import { setChangeSink, type LedgerChange } from "../../lib/ledgerHooks.js";

// What a Synced Desktop stores for Cloud's bank import and Split
// Transactions, and the local rules that keep it consistent with Cloud.

const ACCOUNT = {
  name: "Checking", account_type: "Checking", liquidity_type: "Liquid",
  base_currency: "USD", balance: 0, exchange_rate: 1, balance_usd: 0,
  ticker: null, shares_quantity: null, current_price_usd: null, notes: null,
};

async function setup() {
  const db = createTestDb();
  const app = createApp(db);
  const accId = (await request(app).post("/api/accounts").send(ACCOUNT)).body.id as number;
  const groceries = (await request(app).post("/api/categories").send({ name: "Groceries" })).body.id as number;
  const home = (await request(app).post("/api/categories").send({ name: "Home" })).body.id as number;
  const created = await request(app).post("/api/transactions").send({
    account_id: accId, category_id: groceries, date: "2026-03-10", description: "Costco",
    amount_fx: 100, exchange_rate: 1, type: "debit",
  });
  return { db, app, accId, groceries, home, txId: created.body.id as number };
}

const body = (accId: number, over: Record<string, unknown> = {}) => ({
  account_id: accId, category_id: null, date: "2026-03-10", description: "Costco",
  amount_fx: 100, exchange_rate: 1, type: "debit", exclude_from_reports: false, ...over,
});

let changes: LedgerChange[] = [];
beforeEach(() => { changes = []; setChangeSink((c) => changes.push(c)); });
afterEach(() => setChangeSink(() => {}));

describe("split transactions on Desktop", () => {
  it("counts split parts under their own categories in reports, drill-down and filters", async () => {
    const { app, accId, groceries, home, txId } = await setup();
    const split = await request(app).patch(`/api/transactions/${txId}`).send(body(accId, {
      splits: [{ category_id: groceries, amount: 60 }, { category_id: home, amount: 40 }],
    }));
    expect(split.status).toBe(200);
    expect(split.body.category_id).toBeNull();
    expect(split.body.splits.map((p: { amount: number }) => p.amount)).toEqual([60, 40]);

    const report = await request(app).get("/api/reports/spend-by-category?start=2026-01&end=2026-12");
    const byCat = Object.fromEntries(report.body.map((r: { category_id: number | null; total_usd: number }) => [r.category_id, r.total_usd]));
    expect(byCat).toEqual({ [groceries]: 60, [home]: 40 });

    const drill = await request(app).get(`/api/reports/spend-by-category/transactions?start=2026-01&end=2026-12&category_ids=${home}`);
    expect(drill.body).toEqual([expect.objectContaining({ id: txId, amount_usd: 40, category_id: home, split: true })]);

    const overTime = await request(app).get(`/api/reports/spend-over-time?start=2026-01&end=2026-12&category_ids=${home}`);
    expect(overTime.body).toEqual([{ period: "2026-03", total_usd: 40 }]);

    const listed = await request(app).get(`/api/transactions?category_ids=${home}`);
    expect(listed.body.rows.map((r: { id: number }) => r.id)).toEqual([txId]);
    expect(listed.body.rows[0].splits).toHaveLength(2);
    const uncategorized = await request(app).get("/api/transactions?uncategorized=1");
    expect(uncategorized.body.total).toBe(0);
  });

  it("never drops parts silently when a split row's category or amount changes", async () => {
    const { db, app, accId, groceries, home, txId } = await setup();
    await request(app).patch(`/api/transactions/${txId}`).send(body(accId, {
      splits: [{ category_id: groceries, amount: 60 }, { category_id: home, amount: 40 }],
    }));

    const recategorize = await request(app).patch(`/api/transactions/${txId}`).send(body(accId, { category_id: home }));
    expect(recategorize.status).toBe(409);
    expect(recategorize.body.code).toBe("split_category");
    const reprice = await request(app).patch(`/api/transactions/${txId}`).send(body(accId, { amount_fx: 120 }));
    expect(reprice.body.code).toBe("split_mismatch");
    expect(db.select().from(transactionSplits).all()).toHaveLength(2);

    // An edit that leaves the category alone keeps the parts.
    const exclude = await request(app).patch(`/api/transactions/${txId}`).send(body(accId, { exclude_from_reports: true, description: "Costco run" }));
    expect(exclude.status).toBe(200);
    expect(exclude.body.splits).toHaveLength(2);

    // Removing the split explicitly gives the row one category again.
    const unsplit = await request(app).patch(`/api/transactions/${txId}`).send(body(accId, { category_id: home, splits: [] }));
    expect(unsplit.status).toBe(200);
    expect(unsplit.body).toMatchObject({ category_id: home, splits: [] });
    expect(db.select().from(transactionSplits).all()).toHaveLength(0);
  });

  it("rejects parts that do not add up", async () => {
    const { app, accId, groceries, home, txId } = await setup();
    const bad = await request(app).patch(`/api/transactions/${txId}`).send(body(accId, {
      splits: [{ category_id: groceries, amount: 60 }, { category_id: home, amount: 30 }],
    }));
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe("invalid_split");
  });
});

describe("bank-imported rows on Desktop", () => {
  it("keeps amount, date, type and account bank-owned but lets the rest change", async () => {
    const { db, app, accId, groceries, home, txId } = await setup();
    db.update(transactions).set({ external_id: "sfin-1", needs_review: true, pending: true }).where(eq(transactions.id, txId)).run();

    for (const over of [{ amount_fx: 99 }, { date: "2026-03-11" }, { type: "credit" }]) {
      const res = await request(app).patch(`/api/transactions/${txId}`).send(body(accId, { category_id: groceries, ...over }));
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("bank_owned");
    }
    const recategorized = await request(app).patch(`/api/transactions/${txId}`).send(body(accId, { category_id: home, description: "Costco #12" }));
    expect(recategorized.status).toBe(200);
    // Choosing a category reviews the row, as on Cloud.
    expect(recategorized.body).toMatchObject({ category_id: home, description: "Costco #12", imported: true, pending: true, needs_review: false });
    expect(recategorized.body).not.toHaveProperty("external_id");
    expect(db.select().from(transactions).where(eq(transactions.id, txId)).get()!.external_id).toBe("sfin-1");
  });

  it("lists markers, filters Unreviewed rows and approves them with a synced change", async () => {
    const { db, app, txId } = await setup();
    db.update(transactions).set({ external_id: "sfin-1", needs_review: true, possible_duplicate_of: "other-uuid" })
      .where(eq(transactions.id, txId)).run();

    const all = await request(app).get("/api/transactions");
    expect(all.body.rows[0]).toMatchObject({ imported: true, pending: false, needs_review: true, possible_duplicate_of: "other-uuid", splits: [] });
    expect((await request(app).get("/api/transactions?needs_review=1")).body.total).toBe(1);

    changes = [];
    const approved = await request(app).post("/api/transactions/review").send({ ids: [txId] });
    expect(approved.body).toEqual({ reviewed: 1 });
    expect(changes).toEqual([expect.objectContaining({ entity: "transaction", op: "upsert" })]);
    expect((await request(app).get("/api/transactions?needs_review=1")).body.total).toBe(0);
    expect((await request(app).post("/api/transactions/review").send({ ids: [txId] })).body).toEqual({ reviewed: 0 });
    expect((await request(app).post("/api/transactions/review").send({})).status).toBe(400);
  });

  it("refuses editing an imported transfer's legs", async () => {
    const { db, app, accId } = await setup();
    const savings = (await request(app).post("/api/accounts").send({ ...ACCOUNT, name: "Savings" })).body.id as number;
    const legs = (await request(app).post("/api/transactions/transfer").send({
      from_account_id: accId, to_account_id: savings, date: "2026-03-12", description: "Move", amount_fx: 50,
    })).body as { id: number; transfer_group_id: string }[];
    db.update(transactions).set({ external_id: "sfin-2" }).where(eq(transactions.id, legs[0].id)).run();
    const res = await request(app).patch(`/api/transactions/transfer/${legs[0].transfer_group_id}`).send({
      from_account_id: accId, to_account_id: savings, date: "2026-03-12", description: "Move", amount_fx: 75,
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("bank_owned");
  });
});

describe("Usually split suggestion on Desktop", () => {
  async function splitCostco(app: ReturnType<typeof createApp>, accId: number, a: number, b: number, date: string) {
    const id = (await request(app).post("/api/transactions").send({
      account_id: accId, category_id: null, date, description: "COSTCO WHOLESALE #12", amount_fx: 100, exchange_rate: 1, type: "debit",
    })).body.id as number;
    await request(app).patch(`/api/transactions/${id}`).send(body(accId, {
      date, description: "COSTCO WHOLESALE #12", splits: [{ category_id: a, amount: 70 }, { category_id: b, amount: 30 }],
    }));
    return id;
  }

  it("suggests the usual categories on review rows of a merchant split at least half the time, three or more times", async () => {
    const { db, app, accId, groceries, home, txId } = await setup();
    for (const d of ["2026-01-05", "2026-02-05"]) await splitCostco(app, accId, groceries, home, d);
    const fresh = (await request(app).post("/api/transactions").send({
      account_id: accId, category_id: null, date: "2026-04-01", description: "Costco Wholesale #34", amount_fx: 80, exchange_rate: 1, type: "debit",
    })).body.id as number;
    const suggestionOf = async (id: number) =>
      (await request(app).get("/api/transactions")).body.rows.find((r: { id: number }) => r.id === id).split_suggestion;

    // Two splits out of three Costco rows: not yet usually split.
    expect(await suggestionOf(fresh)).toBeNull();
    await splitCostco(app, accId, home, groceries, "2026-03-05");
    const suggested = await suggestionOf(fresh);
    expect(suggested).toEqual({ category_ids: [groceries, home] });

    // Only review rows carry one: an already categorized, reviewed row and a split row don't.
    const listed = (await request(app).get("/api/transactions")).body.rows as { id: number; splits: unknown[]; split_suggestion: unknown }[];
    expect(listed.find((r) => r.id === txId)!.split_suggestion).toBeNull();
    expect(listed.filter((r) => r.splits.length > 0).every((r) => r.split_suggestion === null)).toBe(true);
    // An Unreviewed import of the merchant does, even with a category.
    db.update(transactions).set({ external_id: "sfin-9", needs_review: true, description: "Costco Wholesale" }).where(eq(transactions.id, txId)).run();
    expect(await suggestionOf(txId)).toEqual({ category_ids: [groceries, home] });
  });
});

describe("possible duplicates on Desktop", () => {
  it("Keep both clears the flag on an imported row only, with a synced change", async () => {
    const { db, app, accId } = await setup();
    const manual = (await request(app).post("/api/transactions").send({
      account_id: accId, category_id: null, date: "2026-03-10", description: "Costco", amount_fx: 100, exchange_rate: 1, type: "debit",
    })).body.id as number;
    const imported = (await request(app).post("/api/transactions").send({
      account_id: accId, category_id: null, date: "2026-03-10", description: "COSTCO", amount_fx: 100, exchange_rate: 1, type: "debit",
    })).body.id as number;
    db.update(transactions).set({ external_id: "sfin-3", possible_duplicate_of: "manual-uuid" }).where(eq(transactions.id, imported)).run();

    changes = [];
    const kept = await request(app).post(`/api/transactions/${imported}/keep-duplicate`);
    expect(kept.status).toBe(200);
    expect(kept.body).toMatchObject({ id: imported, imported: true, possible_duplicate_of: null });
    expect(changes).toEqual([expect.objectContaining({ entity: "transaction", op: "upsert" })]);
    expect((await request(app).post(`/api/transactions/${manual}/keep-duplicate`)).status).toBe(400);
    expect((await request(app).post("/api/transactions/99999/keep-duplicate")).status).toBe(404);
  });

  it("Discard import deletes only an imported row, syncs the delete and updates the balance", async () => {
    const { db, app, accId, txId } = await setup();
    const imported = (await request(app).post("/api/transactions").send({
      account_id: accId, category_id: null, date: "2026-03-10", description: "COSTCO", amount_fx: 100, exchange_rate: 1, type: "debit",
    })).body.id as number;
    db.update(transactions).set({ external_id: "sfin-4", possible_duplicate_of: "x" }).where(eq(transactions.id, imported)).run();

    expect((await request(app).post(`/api/transactions/${txId}/discard-import`)).status).toBe(400);
    changes = [];
    expect((await request(app).post(`/api/transactions/${imported}/discard-import`)).status).toBe(204);
    expect(changes).toEqual([expect.objectContaining({ entity: "transaction", op: "delete" })]);
    expect(db.select().from(transactions).all().map((r) => r.id)).toEqual([txId]);
    const acc = (await request(app).get("/api/accounts")).body.find((a: { id: number }) => a.id === accId);
    expect(acc.balance).toBe(-100);
  });
});

describe("migration 0002 on an existing ledger", () => {
  it("adds the bank-import columns with defaults and an empty split table, keeping every row", () => {
    const dir = join(fileURLToPath(import.meta.url), "../../../../src/migrations");
    const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
    const sqlite = new Database(":memory:");
    sqlite.pragma("foreign_keys = ON");
    for (const f of files.filter((f) => f < "0002")) sqlite.exec(readFileSync(join(dir, f), "utf-8"));
    sqlite.exec(`
      INSERT INTO accounts (uuid, name, account_type, liquidity_type) VALUES ('a1', 'Checking', 'Checking', 'Liquid');
      INSERT INTO categories (uuid, name) VALUES ('c1', 'Groceries');
      INSERT INTO transactions (uuid, account_id, category_id, date, amount_fx, exchange_rate, amount_usd, type)
        VALUES ('t1', 1, 1, '2026-01-02', 1234, 1, 1234, 'debit');
    `);
    for (const f of files.filter((f) => f >= "0002")) sqlite.exec(readFileSync(join(dir, f), "utf-8"));
    expect(sqlite.prepare("SELECT uuid, category_id, amount_usd, external_id, pending, needs_review, possible_duplicate_of FROM transactions").all())
      .toEqual([{ uuid: "t1", category_id: 1, amount_usd: 1234, external_id: null, pending: 0, needs_review: 0, possible_duplicate_of: null }]);
    sqlite.exec("INSERT INTO transaction_splits (transaction_id, category_id, amount_fx, amount_usd, position) VALUES (1, 1, 1234, 1234, 0)");
    sqlite.exec("DELETE FROM categories");
    expect(sqlite.prepare("SELECT category_id FROM transaction_splits").get()).toEqual({ category_id: null });
    sqlite.exec("DELETE FROM transactions");
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM transaction_splits").get()).toEqual({ n: 0 });
    sqlite.close();
  });
});
