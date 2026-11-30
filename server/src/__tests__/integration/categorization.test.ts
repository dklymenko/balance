import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { eq } from "drizzle-orm";
import { createApp } from "../../app.js";
import { createTestDb } from "../../test/db.js";
import { categorizationModel, transactions } from "../../db/schema.js";
import { setChangeSink, type LedgerChange } from "../../lib/ledgerHooks.js";
import {
  RETRAIN_DIRTY_COUNT, RETRAIN_MIN_AGE_MS, isTrainingDue, markCategorizationDirty, trainLedger,
} from "../../lib/categorization.js";
import { FIXTURE_CATEGORIES, generateFixtureHistory } from "../../test/categorizationFixture.js";

// The local categorization engine and Transaction Rules on Desktop (port
// of Balance Cloud PR #59). Imported rows stand in for what a Synced
// Desktop receives from Cloud.

const ACCOUNT = {
  name: "Checking", account_type: "Checking", liquidity_type: "Liquid", base_currency: "USD", balance: 0,
  exchange_rate: 1, balance_usd: 0, ticker: null, shares_quantity: null, current_price_usd: null, notes: null,
};

let changes: LedgerChange[] = [];
beforeEach(() => { changes = []; setChangeSink((c) => changes.push(c)); });
afterEach(() => { setChangeSink(() => {}); vi.useRealTimers(); });

async function setup() {
  const db = createTestDb();
  const app = createApp(db);
  const acc = (await request(app).post("/api/accounts").send(ACCOUNT)).body.id as number;
  const cat = async (name: string, kind = "expense") => (await request(app).post("/api/categories").send({ name, kind })).body.id as number;
  const coffee = await cat("Coffee");
  const dining = await cat("Dining");
  const manual = async (over: Record<string, unknown> = {}) => (await request(app).post("/api/transactions").send({
    account_id: acc, date: "2026-05-01", description: "BLUE BOTTLE COFFEE", amount_fx: 5, type: "debit", ...over,
  })).body as { id: number };
  const row = (id: number) => db.select().from(transactions).where(eq(transactions.id, id)).get()!;
  const suggest = async (description: string) =>
    (await request(app).post("/api/categorize/suggest").send({ description, amount_cents: 500, type: "debit", account_id: acc })).body;
  return { db, app, acc, cat, coffee, dining, manual, row, suggest };
}

describe("category_source and training", () => {
  it("records a person's choice and trains merchant memory from it", async () => {
    const { app, coffee, manual, row, suggest } = await setup();
    const a = await manual({ category_id: coffee, date: "2026-04-01" });
    await manual({ category_id: coffee, date: "2026-04-15" });
    expect(row(a.id).category_source).toBe("user");
    const body = await suggest("BLUE BOTTLE COFFEE #12");
    expect(body.prediction).toMatchObject({ category_id: coffee, source: "merchant" });
    const quality = (await request(app).get("/api/categorization/quality")).body;
    expect(quality).toMatchObject({ status: "trained", rows_used: 2, model_active: false, target_precision: 0.95 });
  });

  it("never trains on a category Cloud set on a row still awaiting review", async () => {
    const { db, acc, coffee, dining, suggest } = await setup();
    // As a Synced Desktop stores Cloud's machine-categorized imports.
    db.insert(transactions).values([1, 2, 3].map((i) => ({
      account_id: acc, category_id: dining, date: `2026-04-0${i}`, description: "BLUE BOTTLE COFFEE",
      amount_fx: 500, amount_usd: 500, type: "debit" as const, external_id: `ext-${i}`, needs_review: true,
    }))).run();
    expect((await suggest("BLUE BOTTLE COFFEE")).prediction.category_id).toBeNull();
    // Approving them makes them training data.
    db.update(transactions).set({ needs_review: false }).run();
    await trainLedger(db);
    expect((await suggest("BLUE BOTTLE COFFEE")).prediction.category_id).toBe(dining);
    void coffee;
  });

  it("turns the classifier on only after the cold start, with a replay-chosen threshold", async () => {
    const { db, app, acc } = await setup();
    const ids = new Map<string, number>();
    for (const [name, kind] of Object.entries(FIXTURE_CATEGORIES)) {
      ids.set(name, (await request(app).post("/api/categories").send({ name, kind })).body.id);
    }
    const rows = generateFixtureHistory({ end: "2026-05-01", days: 420, seed: 7 }).filter((r) => r.category);
    db.insert(transactions).values(rows.map((r) => ({
      account_id: acc, category_id: ids.get(r.category!)!, category_source: "user" as const, date: r.date,
      description: r.description, amount_fx: Math.abs(r.amountCents), amount_usd: Math.abs(r.amountCents),
      type: (r.amountCents < 0 ? "debit" : "credit") as "debit" | "credit",
    }))).run();
    const res = await request(app).post("/api/categorization/retrain");
    expect(res.status).toBe(200);
    expect(res.body.rows_used).toBeGreaterThanOrEqual(100);
    expect(res.body.model_active).toBe(true);
    expect(res.body.threshold).toBeLessThanOrEqual(1);
    expect(res.body.sources.combined.precision).toBeGreaterThanOrEqual(0.9);
  });

  it("schedules a retrain after 25 category changes and on start when a day old", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { db, coffee, manual } = await setup();
    await manual({ category_id: coffee });
    await trainLedger(db);
    const before = db.select().from(categorizationModel).get()!;
    expect(before.dirty_count).toBe(0);
    markCategorizationDirty(db, RETRAIN_DIRTY_COUNT);
    expect(await isTrainingDue(db)).toBe(true);
    vi.setSystemTime(Date.now() + 1000);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(db.select().from(categorizationModel).get()!.trained_at).not.toBe(before.trained_at));
    expect(db.select().from(categorizationModel).get()!.dirty_count).toBe(0);
    expect(await isTrainingDue(db)).toBe(false);
    vi.setSystemTime(Date.now() + RETRAIN_MIN_AGE_MS + 1000);
    expect(await isTrainingDue(db)).toBe(true);
  });

  it("suggest-categories keeps the old suggestions array next to predictions", async () => {
    const { app, coffee, manual } = await setup();
    await manual({ category_id: coffee, date: "2026-04-01" });
    await manual({ category_id: coffee, date: "2026-04-15" });
    const res = await request(app).post("/api/transactions/suggest-categories").send({
      rows: [{ description: "BLUE BOTTLE COFFEE", amount_cents: 500, type: "debit" }, { description: "Unknown", amount_cents: 100, type: "credit" }],
    });
    expect(res.status).toBe(200);
    expect(res.body.suggestions).toEqual([coffee, null]);
    expect(res.body.predictions[0]).toMatchObject({ category_id: coffee, source: "merchant", alternatives: expect.any(Array) });
    expect((await request(app).post("/api/transactions/suggest-categories").send({ rows: [{ description: "x", type: "transfer" }] })).status).toBe(400);
  });
});

describe("Transaction Rules on this Mac", () => {
  it("creates, previews, applies and wins over merchant memory", async () => {
    const { app, acc, coffee, dining, manual, row, suggest } = await setup();
    const tag = (await request(app).post("/api/tags").send({ name: "work" })).body.id as number;
    const a = await manual({ category_id: coffee, date: "2026-04-01" });
    await manual({ category_id: coffee, date: "2026-04-15" });
    const other = await manual({ description: "PEETS COFFEE" });

    const bad = await request(app).post("/api/transaction-rules").send({ set_category_id: dining });
    expect(bad.status).toBe(400);
    const created = await request(app).post("/api/transaction-rules").send({
      desc_contains: "blue bottle", direction: "out", set_category_id: dining, set_label_ids: [tag],
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: "blue bottle", priority: 0, enabled: true, set_label_ids: [tag] });
    const id = created.body.id as number;

    const preview = await request(app).post("/api/transaction-rules/preview").send({ desc_contains: "blue bottle" });
    expect(preview.body.count).toBe(2);
    expect(preview.body.ids).not.toContain(other.id);

    expect((await suggest("BLUE BOTTLE COFFEE")).prediction).toMatchObject({ category_id: dining, source: "rule", rule_id: id });

    changes = [];
    const applied = await request(app).post(`/api/transaction-rules/${id}/apply`).send({ transactionIds: [a.id, other.id] });
    expect(applied.body).toEqual({ applied: 1, transaction_ids: [a.id] });
    expect(row(a.id)).toMatchObject({ category_id: dining, category_source: "rule" });
    expect(changes).toEqual([{ entity: "transaction", entityUuid: row(a.id).uuid, op: "upsert" }]);
    const tags = (await request(app).get(`/api/transactions?search=blue`)).body.rows.find((r: { id: number }) => r.id === a.id).tags;
    expect(tags.map((t: { id: number }) => t.id)).toEqual([tag]);

    const patched = await request(app).patch(`/api/transaction-rules/${id}`).send({ enabled: false });
    expect(patched.body.enabled).toBe(false);
    expect((await request(app).get("/api/transaction-rules")).body).toHaveLength(1);
    expect((await request(app).delete(`/api/transaction-rules/${id}`)).status).toBe(204);
    expect((await request(app).get("/api/transaction-rules")).body).toEqual([]);
    void acc;
  });

  it("drafts a rule from a transaction and disables account rules when the account goes", async () => {
    const { app, acc, coffee, manual } = await setup();
    const tx = await manual({ description: "SQ *BLUE BOTTLE #12 NY", category_id: coffee });
    const draft = await request(app).post(`/api/transaction-rules/from-transaction/${tx.id}`);
    expect(draft.body).toMatchObject({ desc_contains: "blue bottle", direction: "out", set_category_id: coffee });
    const rule = (await request(app).post("/api/transaction-rules").send({ ...draft.body, account_id: acc })).body;
    await request(app).delete(`/api/accounts/${acc}`);
    const [after] = (await request(app).get("/api/transaction-rules")).body;
    expect(after).toMatchObject({ id: rule.id, enabled: false, account_id: null });
  });
});
