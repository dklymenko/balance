import { afterEach, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { eq } from "drizzle-orm";
import { createApp } from "../../app.js";
import { createTestDb } from "../../test/db.js";
import { accounts, transactions } from "../../db/schema.js";
import { setChangeSink, type LedgerChange } from "../../lib/ledgerHooks.js";
import { recomputeAccountBalance } from "../../lib/recompute.js";

// Convert to transfer, Convert back, Transfer Matching (link / Not a
// transfer) on Desktop, as Cloud PR #64 defines them. Imported rows stand in
// for what a Synced Desktop receives from Cloud's bank import.

const account = (name: string, base_currency = "USD", exchange_rate = 1) => ({
  name, account_type: "Checking", liquidity_type: "Liquid", base_currency, balance: 0, exchange_rate, balance_usd: 0,
  ticker: null, shares_quantity: null, current_price_usd: null, notes: null,
});

let changes: LedgerChange[] = [];
beforeEach(() => { changes = []; setChangeSink((c) => changes.push(c)); });
afterEach(() => setChangeSink(() => {}));

async function setup() {
  const db = createTestDb();
  const app = createApp(db);
  const checking = (await request(app).post("/api/accounts").send(account("Checking"))).body.id as number;
  const card = (await request(app).post("/api/accounts").send(account("Visa Card"))).body.id as number;
  const euro = (await request(app).post("/api/accounts").send(account("Euro", "EUR", 1.25))).body.id as number;
  const groceries = (await request(app).post("/api/categories").send({ name: "Groceries" })).body.id as number;
  const tag = (await request(app).post("/api/tags").send({ name: "trip" })).body.id as number;
  // An imported row, as Cloud's bank import replicates it.
  const imported = (values: Partial<typeof transactions.$inferInsert> & { account_id: number }) => {
    const row = db.insert(transactions).values({
      date: "2026-03-10", description: "PAYMENT THANK YOU", amount_fx: 25_000, amount_usd: 25_000,
      type: "debit", external_id: `ext-${Math.random()}`, needs_review: true, ...values,
    }).returning().get();
    recomputeAccountBalance(db, row.account_id);
    return row;
  };
  const manual = async (over: Record<string, unknown> = {}) => (await request(app).post("/api/transactions").send({
    account_id: checking, category_id: groceries, date: "2026-03-10", description: "Move to card",
    amount_fx: 250, exchange_rate: 1, type: "debit", ...over,
  })).body as { id: number };
  const balance = (id: number) => db.select({ b: accounts.balance }).from(accounts).where(eq(accounts.id, id)).get()!.b;
  const row = (id: number) => db.select().from(transactions).where(eq(transactions.id, id)).get();
  return { db, app, checking, card, euro, groceries, tag, imported, manual, balance, row };
}

describe("convert to transfer", () => {
  it("creates the other leg with the same value and moves only the other account's balance", async () => {
    const { app, checking, card, tag, manual, balance, row } = await setup();
    const tx = await manual();
    await request(app).put(`/api/tags/transaction/${tx.id}`).send({ tag_ids: [tag] });
    expect(balance(checking)).toBe(-25_000);
    changes = [];

    const res = await request(app).post(`/api/transactions/${tx.id}/convert-to-transfer`).send({ counterpart_account_id: card });
    expect(res.status).toBe(200);
    const [out, inLeg] = res.body.legs;
    expect(out).toMatchObject({ id: tx.id, type: "transfer", transfer_direction: "out", category_id: null, account_id: checking });
    expect(inLeg).toMatchObject({ type: "transfer", transfer_direction: "in", account_id: card, amount_fx: 250, date: "2026-03-10" });
    expect(inLeg.transfer_group_id).toBe(out.transfer_group_id);
    expect(inLeg.tags.map((t: { id: number }) => t.id)).toEqual([tag]);
    expect(out).not.toHaveProperty("transfer_created_by_convert");
    expect(balance(checking)).toBe(-25_000);
    expect(balance(card)).toBe(25_000);
    expect(row(inLeg.id)!.transfer_created_by_convert).toBe(true);
    expect(changes).toMatchObject([{ transfer: {
      type: "transfer_convert", uuid: row(out.id)!.uuid, counterpart_uuid: row(inLeg.id)!.uuid,
      source_type: "debit", amount_fx: 25_000, transfer_group_id: out.transfer_group_id,
      create_account_uuid: expect.any(String),
    } }]);
  });

  it("converts an imported row's type but keeps its amount, date and account", async () => {
    const { app, checking, card, imported, row } = await setup();
    const tx = imported({ account_id: checking, possible_duplicate_of: "other-uuid" });
    const res = await request(app).post(`/api/transactions/${tx.id}/convert-to-transfer`).send({ counterpart_account_id: card });
    expect(res.status).toBe(200);
    expect(row(tx.id)).toMatchObject({
      type: "transfer", transfer_direction: "out", amount_fx: 25_000, date: "2026-03-10", account_id: checking,
      needs_review: false, possible_duplicate_of: null,
    });
    // Editing the imported transfer: only its description may change.
    const groupId = row(tx.id)!.transfer_group_id!;
    const moved = await request(app).patch(`/api/transactions/transfer/${groupId}`).send({
      from_account_id: checking, to_account_id: card, date: "2026-03-11", description: "x", amount_fx: 250,
    });
    expect(moved.status).toBe(400);
    expect(moved.body.code).toBe("bank_owned");
    const renamed = await request(app).patch(`/api/transactions/transfer/${groupId}`).send({
      from_account_id: checking, to_account_id: card, date: "2026-03-10", description: "Card payment", amount_fx: 250,
    });
    expect(renamed.status).toBe(200);
    expect(renamed.body.map((l: { description: string }) => l.description)).toEqual(["Card payment", "Card payment"]);
  });

  it("refuses pending, split and already-transfer rows, and the same account", async () => {
    const { app, checking, card, groceries, imported, manual } = await setup();
    const pending = imported({ account_id: checking, pending: true });
    const r1 = await request(app).post(`/api/transactions/${pending.id}/convert-to-transfer`).send({ counterpart_account_id: card });
    expect([r1.status, r1.body.code]).toEqual([400, "pending"]);

    const split = await manual({ category_id: null });
    const home = (await request(app).post("/api/categories").send({ name: "Home" })).body.id as number;
    await request(app).patch(`/api/transactions/${split.id}`).send({
      account_id: checking, category_id: null, date: "2026-03-10", description: "Move to card", amount_fx: 250,
      exchange_rate: 1, type: "debit", exclude_from_reports: false,
      splits: [{ category_id: groceries, amount: 200 }, { category_id: home, amount: 50 }],
    });
    const r2 = await request(app).post(`/api/transactions/${split.id}/convert-to-transfer`).send({ counterpart_account_id: card });
    expect([r2.status, r2.body.code]).toEqual([400, "split"]);

    const plain = await manual();
    const r3 = await request(app).post(`/api/transactions/${plain.id}/convert-to-transfer`).send({ counterpart_account_id: checking });
    expect([r3.status, r3.body.code]).toEqual([400, "same_account"]);
    await request(app).post(`/api/transactions/${plain.id}/convert-to-transfer`).send({ counterpart_account_id: card });
    const r4 = await request(app).post(`/api/transactions/${plain.id}/convert-to-transfer`).send({ counterpart_account_id: card });
    expect([r4.status, r4.body.code]).toEqual([400, "already_transfer"]);
    const r5 = await request(app).post(`/api/transactions/${plain.id}/convert-to-transfer`).send({});
    expect(r5.status).toBe(400);
  });

  it("links an existing opposite row of the same amount and currency", async () => {
    const { app, checking, card, euro, imported, manual, balance, row } = await setup();
    const out = imported({ account_id: checking });
    const inc = imported({ account_id: card, type: "credit", date: "2026-03-12", description: "ONLINE PAYMENT" });
    const wrong = await manual({ account_id: card, type: "credit", amount_fx: 100, category_id: null });
    const r1 = await request(app).post(`/api/transactions/${out.id}/link-transfer`).send({ counterpart_transaction_id: wrong.id });
    expect([r1.status, r1.body.code]).toEqual([400, "amount_mismatch"]);
    const sameDir = imported({ account_id: card });
    const r2 = await request(app).post(`/api/transactions/${out.id}/link-transfer`).send({ counterpart_transaction_id: sameDir.id });
    expect([r2.status, r2.body.code]).toEqual([400, "direction_mismatch"]);
    const euroRow = imported({ account_id: euro, type: "credit" });
    const r3 = await request(app).post(`/api/transactions/${out.id}/link-transfer`).send({ counterpart_transaction_id: euroRow.id });
    expect([r3.status, r3.body.code]).toEqual([400, "amount_mismatch"]);

    const before = [balance(checking), balance(card)];
    changes = [];
    const res = await request(app).post(`/api/transactions/${out.id}/convert-to-transfer`)
      .send({ counterpart_account_id: card, counterpart_transaction_id: inc.id });
    expect(res.status).toBe(200);
    expect(res.body.legs.map((l: { id: number; transfer_direction: string }) => [l.id, l.transfer_direction]))
      .toEqual([[out.id, "out"], [inc.id, "in"]]);
    expect(row(inc.id)!.date).toBe("2026-03-12");
    expect(changes).toMatchObject([{ transfer: {
      type: "transfer_convert", uuid: out.uuid, counterpart_uuid: inc.uuid, create_account_uuid: null,
      source_type: "debit", amount_fx: 25_000, transfer_group_id: row(out.id)!.transfer_group_id,
    } }]);
    const singleDay = await request(app).get("/api/transactions?date_from=2026-03-12");
    expect(singleDay.body.rows).toMatchObject([{ transfer_from: "Checking", transfer_to: "Visa Card" }]);
    expect([balance(checking), balance(card)]).toEqual(before);
  });
});

describe("convert back", () => {
  it("deletes a leg Convert to transfer created and gives the opened leg its category", async () => {
    const { app, checking, card, groceries, manual, balance, row } = await setup();
    const tx = await manual();
    const legs = (await request(app).post(`/api/transactions/${tx.id}/convert-to-transfer`).send({ counterpart_account_id: card })).body.legs;
    changes = [];
    const res = await request(app).post(`/api/transactions/${tx.id}/convert-from-transfer`).send({ category_id: groceries });
    expect(res.status).toBe(200);
    expect(res.body.transaction).toMatchObject({ id: tx.id, type: "debit", category_id: groceries, transfer_group_id: null, needs_review: false });
    expect(res.body.counterpart).toBeNull();
    expect(row(legs[1].id)).toBeUndefined();
    expect([balance(checking), balance(card)]).toEqual([-25_000, 0]);
    expect(changes).toMatchObject([{ transfer: {
      type: "transfer_undo", uuid: row(tx.id)!.uuid, transfer_group_id: legs[0].transfer_group_id, category_uuid: expect.any(String),
    } }]);
  });

  it("returns a linked or imported leg to review instead of deleting it", async () => {
    const { app, checking, card, imported, row } = await setup();
    const out = imported({ account_id: checking });
    const inc = imported({ account_id: card, type: "credit" });
    await request(app).post(`/api/transactions/${out.id}/link-transfer`).send({ counterpart_transaction_id: inc.id });
    const res = await request(app).post(`/api/transactions/${inc.id}/convert-from-transfer`).send({});
    expect(res.status).toBe(200);
    expect(res.body.transaction).toMatchObject({ id: inc.id, type: "credit", category_id: null });
    expect(res.body.counterpart).toMatchObject({ id: out.id, type: "debit", needs_review: true });
    expect(row(out.id)!.amount_fx).toBe(25_000);
    const r2 = await request(app).post(`/api/transactions/${inc.id}/convert-from-transfer`).send({});
    expect([r2.status, r2.body.code]).toEqual([400, "not_transfer"]);
  });

  it("refuses an income category on the out leg", async () => {
    const { app, card, manual } = await setup();
    const salary = (await request(app).post("/api/categories").send({ name: "Salary", kind: "income" })).body.id as number;
    const tx = await manual();
    await request(app).post(`/api/transactions/${tx.id}/convert-to-transfer`).send({ counterpart_account_id: card });
    const res = await request(app).post(`/api/transactions/${tx.id}/convert-from-transfer`).send({ category_id: salary });
    expect([res.status, res.body.code]).toEqual([400, "income_category"]);
  });
});

describe("transfer matching", () => {
  it("suggests the other side on review rows until linked or dismissed", async () => {
    const { app, checking, card, imported } = await setup();
    const out = imported({ account_id: checking });
    const inc = imported({ account_id: card, type: "credit", date: "2026-03-12", description: "ONLINE PAYMENT" });
    imported({ account_id: card, type: "credit", date: "2026-04-30" }); // too far apart

    const list = await request(app).get("/api/transactions?needs_review=1");
    const byId = new Map(list.body.rows.map((r: { id: number }) => [r.id, r]));
    expect((byId.get(out.id) as { transfer_suggestion: unknown }).transfer_suggestion).toEqual({
      counterpart_transaction_id: inc.id, counterpart_account_id: card, counterpart_account_name: "Visa Card",
      date: "2026-03-12", amount: 250, description: "ONLINE PAYMENT",
    });
    expect((byId.get(inc.id) as { transfer_suggestion: { counterpart_transaction_id: number } }).transfer_suggestion.counterpart_transaction_id).toBe(out.id);

    const dismissed = await request(app).post(`/api/transactions/${out.id}/dismiss-transfer`).send({ counterpart_transaction_id: inc.id });
    expect(dismissed.status).toBe(204);
    const again = await request(app).post(`/api/transactions/${inc.id}/dismiss-transfer`).send({ counterpart_transaction_id: out.id });
    expect(again.status).toBe(204);
    const after = await request(app).get("/api/transactions?needs_review=1");
    expect(after.body.rows.every((r: { transfer_suggestion: unknown }) => r.transfer_suggestion === null)).toBe(true);
    const bad = await request(app).post(`/api/transactions/${out.id}/dismiss-transfer`).send({ counterpart_transaction_id: out.id });
    expect(bad.status).toBe(400);
  });

  it("does not suggest between two manual rows (Standalone)", async () => {
    const { app, card, manual } = await setup();
    await manual({ category_id: null });
    await manual({ account_id: card, type: "credit", category_id: null });
    const list = await request(app).get("/api/transactions");
    expect(list.body.rows.every((r: { transfer_suggestion: unknown }) => r.transfer_suggestion === null)).toBe(true);
  });
});

it("proposes and links matching posted and pending bank payments from the full ledger", async () => {
  const { app, checking, card, imported } = await setup();
  const h = request(app);
  const fields = { amount_fx: 5820, amount_usd: 5820, date: "2026-12-24" };
  const debit = await imported({ ...fields, account_id: checking, description: "Online Banking payment to CRD 2", possible_duplicate_of: "manual-out" });
  const credit = await imported({ ...fields, account_id: card, type: "credit", description: "PENDING PAYMENT", pending: true, possible_duplicate_of: "manual-in" });
  const list = await h.get("/api/transactions");
  expect(list.body.rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: debit.id, transfer_suggestion: expect.objectContaining({ counterpart_transaction_id: credit.id }) }),
    expect.objectContaining({ id: credit.id, transfer_suggestion: expect.objectContaining({ counterpart_transaction_id: debit.id }) }),
  ]));
  const linked = await h.post(`/api/transactions/${credit.id}/link-transfer`).send({ counterpart_transaction_id: debit.id });
  expect(linked.status).toBe(200);
  expect(linked.body.legs).toMatchObject([
    { id: debit.id, transfer_direction: "out" }, { id: credit.id, transfer_direction: "in", pending: true },
  ]);
});

it("suggests the usual account even before the other bank row arrives", async () => {
  const { app, checking, card, imported } = await setup();
  const h = request(app);
  for (const amount of [100, 200]) {
    const debit = await imported({ account_id: checking, description: "Chase autopay", amount_fx: amount, amount_usd: amount });
    const res = await h.post(`/api/transactions/${debit.id}/convert-to-transfer`).send({ counterpart_account_id: card });
    expect(res.status).toBe(200);
  }
  const next = await imported({ account_id: checking, description: "CHASE AUTOPAY 1234" });
  const list = await h.get("/api/transactions?needs_review=1");
  expect(list.body.rows).toMatchObject([{ id: next.id, type: "debit", suggested_transfer_account_id: card, transfer_suggestion: null }]);
});
