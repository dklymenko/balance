import { afterEach, describe, expect, it } from "vitest";
import request from "supertest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createApp } from "../../app.js";
import { createTestDb } from "../../test/db.js";
import { transactions } from "../../db/schema.js";
import { setChangeSink } from "../../lib/ledgerHooks.js";
import { recomputeAccountBalance } from "../../lib/recompute.js";

// Whole Foods order splits: the desktop posts each order's details-page text,
// the server keeps the parsed orders locally, matches them to bank charges,
// proposes parts and remembers which categories the store taxes.

const FIXTURES = resolve(__dirname, "../../../../desktop/src/__tests__/fixtures/wholefoods");
const NOV25_TEXT = readFileSync(resolve(FIXTURES, "order-113-2286523-7450608.txt"), "utf8");
const COLLAPSED_TEXT = readFileSync(resolve(FIXTURES, "order-113-3165285-2086601.collapsed.txt"), "utf8");

function daysAgo(n: number): string {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

afterEach(() => setChangeSink(() => {}));

async function setup() {
  const db = createTestDb();
  const app = createApp(db, undefined, null, () => ({ amazonDefaultAccountId: null }));
  const account = (await request(app).post("/api/accounts").send({
    name: "Visa", account_type: "CC", liquidity_type: "Liquid", base_currency: "USD", balance: 0, exchange_rate: 1, balance_usd: 0,
  })).body.id as number;
  const food = (await request(app).post("/api/categories").send({ name: "Food" })).body.id as number;
  const groceries = (await request(app).post("/api/categories").send({ name: "Groceries" })).body.id as number;
  const imported = (values: Partial<typeof transactions.$inferInsert> = {}) => {
    const row = db.insert(transactions).values({
      account_id: account, date: daysAgo(4), description: "Whole Foods", amount_fx: 10311, amount_usd: 10311,
      type: "debit", external_id: `ext-${Math.random()}`, needs_review: true, ...values,
    }).returning().get();
    recomputeAccountBalance(db, row.account_id);
    return row;
  };
  const order = (over: Record<string, unknown> = {}) => ({
    amazon_order_id: "113-2286523-7450608", order_date: daysAgo(5), amount_usd: 103.11, text: NOV25_TEXT, ...over,
  });
  return { db, app, account, food, groceries, imported, order };
}

describe("GET /api/imports/amazon-candidates (Whole Foods)", () => {
  it("lists unsplit Whole Foods charges awaiting review on any account, pending ones too", async () => {
    const { app, imported } = await setup();
    const wf = imported();
    const raw = imported({ description: "WHOLEFDS PAL #10234" });
    const pending = imported({ pending: true });
    imported({ needs_review: false });
    imported({ description: "Safeway" });
    imported({ type: "transfer" });
    const res = await request(app).get("/api/imports/amazon-candidates");
    expect(res.status).toBe(200);
    expect(res.body.wholefoods.map((c: { id: number }) => c.id).sort()).toEqual([wf.id, raw.id, pending.id].sort());
    expect(res.body.wholefoods[0].amount_fx).toBe(103.11);
  });

  it("keeps offering a tried charge once a stored order matches it", async () => {
    const { app, imported, order } = await setup();
    const reviewed = imported({ needs_review: false });
    await request(app).post("/api/imports/wholefoods/match").send({ orders: [order()] }).expect(200);
    const res = await request(app).get("/api/imports/amazon-candidates");
    expect(res.body.wholefoods.map((c: { id: number }) => c.id)).toEqual([reviewed.id]);
  });
});

describe("POST /api/imports/wholefoods/match", () => {
  it("matches an order to the charge and returns the parsed items", async () => {
    const { app, imported, order } = await setup();
    const tx = imported();
    const res = await request(app).post("/api/imports/wholefoods/match").send({ orders: [order()] });
    expect(res.status).toBe(200);
    expect(res.body.matches).toHaveLength(1);
    expect(res.body.matches[0].transaction).toMatchObject({ id: tx.id, amount_fx: 103.11 });
    expect(res.body.matches[0].order).toMatchObject({ order_id: "113-2286523-7450608", total_cents: 10311, bag_count: 2 });
    expect(res.body.matches[0].order.items).toHaveLength(17);
  });

  it("keeps an unmatched order for the next run and never matches a split charge", async () => {
    const { app, imported, order, food, groceries } = await setup();
    let res = await request(app).post("/api/imports/wholefoods/match").send({ orders: [order()] });
    expect(res.body).toMatchObject({ matches: [], unmatched_orders: 1 });
    const tx = imported();
    res = await request(app).post("/api/imports/wholefoods/match").send({ orders: [] });
    expect(res.body.matches.map((m: { transaction: { id: number } }) => m.transaction.id)).toEqual([tx.id]);

    await request(app).patch(`/api/transactions/${tx.id}`).send({
      account_id: tx.account_id, date: tx.date, description: tx.description, amount_fx: 103.11, exchange_rate: 1, type: "debit",
      splits: [{ category_id: food, amount: 94.61 }, { category_id: groceries, amount: 8.5 }],
    }).expect(200);
    res = await request(app).post("/api/imports/wholefoods/match").send({ orders: [] });
    expect(res.body.matches).toEqual([]);

    await request(app).post("/api/imports/wholefoods/done").send({ order_ids: ["113-2286523-7450608"] }).expect(200);
    res = await request(app).post("/api/imports/wholefoods/match").send({ orders: [] });
    expect(res.body.unmatched_orders).toBe(0);
  });

  it("never brings back an order whose charge was saved in one category, unsplit", async () => {
    const { app, imported, order, groceries } = await setup();
    const tx = imported();
    let res = await request(app).post("/api/imports/wholefoods/match").send({ orders: [order()] });
    expect(res.body.matches).toHaveLength(1);

    await request(app).patch(`/api/transactions/${tx.id}`).send({
      account_id: tx.account_id, date: tx.date, description: "Whole Foods: Bananas, Sourdough and 15 more", amount_fx: 103.11,
      exchange_rate: 1, type: "debit", category_id: groceries, needs_review: false,
    }).expect(200);
    await request(app).post("/api/imports/wholefoods/done").send({ order_ids: ["113-2286523-7450608"] }).expect(200);

    // The next run scrapes the same order again: it is neither stored nor matched.
    res = await request(app).post("/api/imports/wholefoods/match").send({ orders: [order()] });
    expect(res.body).toMatchObject({ matches: [], unmatched_orders: 0, incomplete_orders: 0 });
    res = await request(app).get("/api/imports/amazon-candidates?all=1");
    expect(res.body.wholefoods).toEqual([]);
    // Another order still matches as before.
    const other = imported({ amount_fx: 2000, amount_usd: 2000 });
    res = await request(app).post("/api/imports/wholefoods/match")
      .send({ orders: [order({ amazon_order_id: "113-0000000-0000001", amount_usd: 20 })] });
    expect(res.body.matches.map((m: { transaction: { id: number } }) => m.transaction.id)).toEqual([other.id]);
  });

  it("does not rematch a durably confirmed charge to a stored or explicitly supplied order", async () => {
    const { app, imported, order, groceries } = await setup();
    const confirmed = imported();
    await request(app).patch(`/api/transactions/${confirmed.id}`).send({
      account_id: confirmed.account_id, date: confirmed.date, description: "Whole Foods", amount_fx: 103.11,
      exchange_rate: 1, type: "debit", category_id: groceries, needs_review: false, amazon_match_confirmed: true,
    }).expect(200);
    const res = await request(app).post("/api/imports/wholefoods/match").send({
      orders: [order()], charge_ids: [confirmed.id],
    }).expect(200);
    expect(res.body.matches).toEqual([]);
    expect((await request(app).get("/api/imports/amazon-candidates?all=1").expect(200)).body.wholefoods).toEqual([]);

    const newCharge = imported();
    const rematch = await request(app).post("/api/imports/wholefoods/match").send({ orders: [] }).expect(200);
    expect(rematch.body.matches.map((m: { transaction: { id: number } }) => m.transaction.id)).toEqual([newCharge.id]);
  });

  it("only accepts order ids as done", async () => {
    const { app } = await setup();
    await request(app).post("/api/imports/wholefoods/done").send({ order_ids: ["../x"] }).expect(400);
    await request(app).post("/api/imports/wholefoods/done").send({ order_ids: [1] }).expect(400);
  });

  it("matches a pending charge only to an order of exactly its amount", async () => {
    const { app, imported, order } = await setup();
    const tx = imported({ pending: true });
    imported({ pending: true, amount_fx: 10312, amount_usd: 10312 });
    const res = await request(app).post("/api/imports/wholefoods/match").send({ orders: [order()] });
    expect(res.body.matches.map((m: { transaction: { id: number } }) => m.transaction.id)).toEqual([tx.id]);
  });

  it("reports a collapsed read as incomplete and never matches it", async () => {
    const { app, imported, order } = await setup();
    imported({ amount_fx: 4385, amount_usd: 4385 });
    const res = await request(app).post("/api/imports/wholefoods/match")
      .send({ orders: [order({ amazon_order_id: "113-3165285-2086601", amount_usd: 43.85, text: COLLAPSED_TEXT })] });
    expect(res.body).toMatchObject({ matches: [], incomplete_orders: 1 });
  });

  it("tries an Amazon-labelled charge it is given as a Whole Foods charge, and only those", async () => {
    const { app, imported, order } = await setup();
    const amazon = imported({ description: "Amazon" });
    let res = await request(app).post("/api/imports/wholefoods/match").send({ orders: [order()] });
    expect(res.body.matches).toEqual([]);
    res = await request(app).post("/api/imports/wholefoods/match").send({ orders: [], charge_ids: [amazon.id] });
    expect(res.body.matches).toHaveLength(1);
    expect(res.body.matches[0].transaction).toMatchObject({ id: amazon.id, description: "Amazon", amount_fx: 103.11 });
    await request(app).post("/api/imports/wholefoods/match").send({ orders: [], charge_ids: ["1"] }).expect(400);
  });

  it("rejects malformed orders", async () => {
    const { app, order } = await setup();
    await request(app).post("/api/imports/wholefoods/match").send({ orders: [order({ amazon_order_id: "../x" })] }).expect(400);
    await request(app).post("/api/imports/wholefoods/match").send({ orders: [order({ order_date: "2026-02-30" })] }).expect(400);
    await request(app).post("/api/imports/wholefoods/match").send({}).expect(400);
  });
});

describe("Whole Foods proposal and taxed categories", () => {
  it("asks about categories with no tax setting, then taxes only the taxed one", async () => {
    const { app, food, groceries } = await setup();
    const items = [
      { title: "Tomatoes", price_cents: 9443, category_id: food },
      { title: "Scrub Daddy", price_cents: 773, category_id: groceries },
    ];
    let res = await request(app).post("/api/imports/wholefoods/propose").send({ items, bag_count: 2, total_cents: 10311 });
    expect(res.status).toBe(200);
    expect(res.body.unknown_tax_category_ids.sort()).toEqual([food, groceries].sort());
    expect(res.body.taxSpread).toBe("all");

    res = await request(app).put("/api/imports/wholefoods/tax").send({ taxed: { [food]: false, [groceries]: true } });
    expect(res.status).toBe(200);
    res = await request(app).post("/api/imports/wholefoods/propose").send({ items, bag_count: 2, total_cents: 10311 });
    expect(res.body).toMatchObject({ unknown_tax_category_ids: [], taxSpread: "taxed" });
    expect(res.body.parts.map((p: { categoryId: number; amountCents: number }) => [p.categoryId, p.amountCents]))
      .toEqual([[food, 9461], [groceries, 850]]);
    expect((await request(app).get("/api/imports/wholefoods/tax")).body.taxed).toEqual({ [food]: false, [groceries]: true });
  });

  it("validates its input", async () => {
    const { app } = await setup();
    await request(app).post("/api/imports/wholefoods/propose").send({ items: [], bag_count: 0, total_cents: 0 }).expect(400);
    await request(app).put("/api/imports/wholefoods/tax").send({ taxed: { 999: true } }).expect(400);
    await request(app).put("/api/imports/wholefoods/tax").send({ taxed: { 1: "yes" } }).expect(400);
  });
});
