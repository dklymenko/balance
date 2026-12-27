import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import request from "supertest";
import { createApp } from "../../app.js";
import { createTestDb } from "../../test/db.js";
import { transactions } from "../../db/schema.js";
import { setChangeSink, type LedgerChange } from "../../lib/ledgerHooks.js";

describe("category audit and remap", () => {
  it("checks the preview and changes only matching lines, preserving splits and review flags", async () => {
    const db = await createTestDb();
    const api = request(createApp(db));
    const account = (await api.post("/api/accounts").send({
      name: "Checking", account_type: "Checking", liquidity_type: "Liquid",
      base_currency: "USD", balance: 0, exchange_rate: 1, balance_usd: 0,
    }).expect(201)).body;
    const add = async (name: string, kind = "expense") =>
      (await api.post("/api/categories").send({ name, kind }).expect(201)).body;
    const source = await add("Coffee");
    const target = await add("Dining");
    const income = await add("Salary", "income");
    const other = await add("Other");
    const row = {
      account_id: account.id, type: "debit", date: new Date().toISOString().slice(0, 10),
      amount_fx: 100, exchange_rate: 1, description: "Cafe", category_id: source.id,
    };
    const direct = (await api.post("/api/transactions").send({ ...row, date: "2008-01-01" }).expect(201)).body;
    const path = "/api/categories/remap";
    const plan = { from: source.id, to: target.id, mode: "preview" };
    const stale = (await api.post(path).send(plan).expect(200)).body.version;
    const split = (await api.post("/api/transactions").send(row).expect(201)).body;
    await api.patch(`/api/transactions/${split.id}`).send({ ...row, category_id: null, splits: [
      { category_id: source.id, amount: 30 }, { category_id: other.id, amount: 70 },
    ] }).expect(200);
    await db.update(transactions).set({ needs_review: true }).where(eq(transactions.id, direct.id));
    expect((await api.get("/api/categories/usage").expect(200)).body.rows)
      .toContainEqual({ id: source.id, total: 2, recent: 1 });
    await api.post(path).send({ ...plan, mode: "apply" }).expect(400);
    await api.post(path).send({ ...plan, to: income.id }).expect(400);
    await api.post(path).send({ ...plan, mode: "apply", version: stale }).expect(409);
    const preview = (await api.post(path).send(plan).expect(200)).body;
    expect(preview).toMatchObject({ count: 2, parts: 1, unreviewed: 1 });
    const move = { ...plan, mode: "apply", version: preview.version };
    const changes: LedgerChange[] = [];
    setChangeSink(change => changes.push(change));
    try {
      await api.post(path).send(move).expect(200);
    } finally {
      setChangeSink(() => {});
    }
    expect(changes.map(c => c.remap)).toEqual([0, 1].map(() => expect.objectContaining({
      type: "category_remap", source_uuid: source.uuid, target_uuid: target.uuid, version: expect.any(String),
    })));
    await api.post(path).send(move).expect(409);
    const list = (await api.get("/api/transactions").expect(200)).body.rows;
    expect(list).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: direct.id, category_id: target.id, needs_review: true }),
      expect.objectContaining({ id: split.id, category_id: null, splits: [
        expect.objectContaining({ category_id: target.id, amount: 30 }),
        expect.objectContaining({ category_id: other.id, amount: 70 }),
      ] }),
    ]));
    expect((await api.get("/api/categories")).body).toHaveLength(4);
  });
});
