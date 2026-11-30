import { describe, it, expect } from "vitest";
import request from "supertest";
import { createApp } from "../../app.js";
import { createTestDb } from "../../test/db.js";
import { setChangeSink, type LedgerChange } from "../../lib/ledgerHooks.js";

async function makeApp() {
  const db = await createTestDb();
  return { app: createApp(db), db };
}

describe("category kind (income/expense)", () => {
  it("defaults kind to 'expense' on create", async () => {
    const { app } = await makeApp();
    const res = await request(app).post("/api/categories").send({ name: "Groceries" });
    expect(res.status).toBe(201);
    expect(res.body.kind).toBe("expense");
  });

  it("accepts kind 'income' on create and returns it", async () => {
    const { app } = await makeApp();
    const res = await request(app).post("/api/categories").send({ name: "Salary", kind: "income" });
    expect(res.status).toBe(201);
    expect(res.body.kind).toBe("income");
  });

  it("GET returns kind for each category", async () => {
    const { app } = await makeApp();
    await request(app).post("/api/categories").send({ name: "Salary", kind: "income" });
    const res = await request(app).get("/api/categories");
    const salary = res.body.find((c: { name: string }) => c.name === "Salary");
    expect(salary.kind).toBe("income");
  });

  it("PATCH can change kind to income", async () => {
    const { app } = await makeApp();
    const cat = (await request(app).post("/api/categories").send({ name: "Bonus" })).body;
    const res = await request(app).patch(`/api/categories/${cat.id}`).send({ kind: "income" });
    expect(res.status).toBe(200);
    expect(res.body.kind).toBe("income");
  });

  it("supports kind 'both' (usable as expense and income)", async () => {
    const { app } = await makeApp();
    const cat = (await request(app).post("/api/categories").send({ name: "Gifts" })).body;
    const res = await request(app).patch(`/api/categories/${cat.id}`).send({ kind: "both" });
    expect(res.status).toBe(200);
    expect(res.body.kind).toBe("both");
  });
});

describe("category rename", () => {
  it("renames a top-level category and a sub-category, trimming the name", async () => {
    const { app } = await makeApp();
    const food = (await request(app).post("/api/categories").send({ name: "Food" })).body;
    const cafe = (await request(app).post("/api/categories").send({ name: "Cafe", parent_id: food.id })).body;
    const top = await request(app).patch(`/api/categories/${food.id}`).send({ name: "  Food & Drink " });
    expect(top.status).toBe(200);
    expect(top.body).toMatchObject({ name: "Food & Drink", parent_id: null });
    const sub = await request(app).patch(`/api/categories/${cafe.id}`).send({ name: "Coffee" });
    expect(sub.status).toBe(200);
    expect(sub.body).toMatchObject({ name: "Coffee", parent_id: food.id });
  });

  it("rejects an empty or over-long name", async () => {
    const { app } = await makeApp();
    const cat = (await request(app).post("/api/categories").send({ name: "Food" })).body;
    expect((await request(app).patch(`/api/categories/${cat.id}`).send({ name: "   " })).status).toBe(400);
    expect((await request(app).patch(`/api/categories/${cat.id}`).send({ name: "x".repeat(201) })).status).toBe(400);
  });

  it("rejects a name a sibling already has, but allows it under another parent or a change of case", async () => {
    const { app } = await makeApp();
    const food = (await request(app).post("/api/categories").send({ name: "Food" })).body;
    const home = (await request(app).post("/api/categories").send({ name: "Home" })).body;
    await request(app).post("/api/categories").send({ name: "Supplies", parent_id: food.id });
    const other = (await request(app).post("/api/categories").send({ name: "Other", parent_id: food.id })).body;
    const homeChild = (await request(app).post("/api/categories").send({ name: "Misc", parent_id: home.id })).body;

    const dup = await request(app).patch(`/api/categories/${other.id}`).send({ name: "supplies" });
    expect(dup.status).toBe(409);
    expect(dup.body.error).toMatch(/already exists/);
    expect((await request(app).patch(`/api/categories/${home.id}`).send({ name: "FOOD" })).status).toBe(409);
    expect((await request(app).patch(`/api/categories/${homeChild.id}`).send({ name: "Supplies" })).status).toBe(200);
    expect((await request(app).patch(`/api/categories/${food.id}`).send({ name: "FOOD" })).body.name).toBe("FOOD");
  });

  it("records the rename in the change log so it syncs", async () => {
    const { app } = await makeApp();
    const cat = (await request(app).post("/api/categories").send({ name: "Food" })).body;
    const changes: LedgerChange[] = [];
    setChangeSink((change) => changes.push({ ...change }));
    try {
      await request(app).patch(`/api/categories/${cat.id}`).send({ name: "Groceries" });
    } finally {
      setChangeSink(() => {});
    }
    expect(changes).toEqual([{ entity: "category", entityUuid: cat.uuid, op: "upsert" }]);
  });
});
