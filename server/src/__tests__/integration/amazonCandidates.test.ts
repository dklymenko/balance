import { describe, it, expect, afterEach } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { createApp } from "../../app.js";
import { createTestDb } from "../../test/db.js";
import { isAmazonCharge, isPlainAmazonPayee, isRawAmazonDescriptor } from "../../routes/imports.js";
import { getSetting, setSetting } from "../../routes/settings.js";
import { transactions } from "../../db/schema.js";
import { setChangeSink, type LedgerChange } from "../../lib/ledgerHooks.js";

// Bank-imported Amazon charges: detection of raw card descriptors in the
// designated Amazon account, the per-machine "already tried" memory, the
// Amazon account setting, and the description-only update that follows a match.

function daysAgo(n: number): string {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

async function createAccount(app: Express, name: string): Promise<{ id: number }> {
  const res = await request(app).post("/api/accounts").send({
    name, account_type: "CC", liquidity_type: "Liquid",
    base_currency: "USD", balance: 0, exchange_rate: 1, balance_usd: 0,
  });
  expect(res.status).toBe(201);
  return res.body;
}

async function createTx(app: Express, accountId: number, description: string, date = daysAgo(3), amount = 22.22) {
  const res = await request(app).post("/api/transactions").send({
    account_id: accountId, date, description, amount_fx: amount, exchange_rate: 1, amount_usd: amount, type: "debit",
  });
  expect(res.status).toBe(201);
  return res.body as { id: number; uuid: string };
}

function makeApp(legacyAccountId: number | null = null) {
  return createApp(createTestDb(), undefined, null, () => ({ amazonDefaultAccountId: legacyAccountId }));
}

async function candidates(app: Express) {
  const res = await request(app).get("/api/imports/amazon-candidates");
  expect(res.status).toBe(200);
  return res.body as { account_id: number | null; candidates: Array<{ id: number; description: string }> };
}

afterEach(() => setChangeSink(() => {}));

describe("isRawAmazonDescriptor", () => {
  it.each([
    "AMAZON MKTPL*2K4LN",
    "AMZN Mktp US*RT4Y12",
    "Amazon.com*AB12CD",
    "AMZN.COM/BILL WA",
    "AMAZON MKTPLACE PMTS",
  ])("treats %s as a raw descriptor", (d) => expect(isRawAmazonDescriptor(d)).toBe(true));

  it.each([
    "Echo Dot (5th Gen)",
    "Amazon Basics AA Batteries",
    "Amazon Basics AA*Batteries (+2 more)",
    "Amazon",
    "STARBUCKS*1234",
    "",
  ])("does not treat %s as raw", (d) => expect(isRawAmazonDescriptor(d)).toBe(false));
});

describe("isAmazonCharge", () => {
  it.each(["Amazon", "AMAZON MKTPL*2K4LN", "Amzn Digital", "amazon prime"])(
    "treats %s as an Amazon charge", (d) => expect(isAmazonCharge(d)).toBe(true));
  it.each(["Echo Dot (+2 more)", "Whole Foods", "Whole Foods: Amazon Grocery Bananas and Milk", "STARBUCKS*1234", ""])(
    "does not treat %s as an Amazon charge", (d) => expect(isAmazonCharge(d)).toBe(false));
});

describe("isPlainAmazonPayee", () => {
  it.each(["Amazon", "Amazon Prime", "AMAZON.COM", "amzn digital", " Amazon "])(
    "treats %s as the plain Amazon payee", (d) => expect(isPlainAmazonPayee(d)).toBe(true));
  it.each(["Amazon Basics AA Batteries", "Echo Dot (+2 more)", "Whole Foods", "Amazon refund for lamp", ""])(
    "does not treat %s as the plain Amazon payee", (d) => expect(isPlainAmazonPayee(d)).toBe(false));
});

describe("Amazon candidates: pending, undesignated account, skipped charges", () => {
  function setup() {
    const db = createTestDb();
    const app = createApp(db, undefined, null, () => ({ amazonDefaultAccountId: null }));
    const insert = (account_id: number, description: string, over: Partial<typeof transactions.$inferInsert> = {}) =>
      db.insert(transactions).values({
        account_id, date: daysAgo(2), description, amount_fx: 2222, amount_usd: 2222, type: "debit",
        external_id: `ext-${Math.random()}`, needs_review: true, ...over,
      }).returning().get();
    return { db, app, insert };
  }

  it("offers the owner's pending \"Amazon\" and \"Amazon Prime\" charges in the designated account", async () => {
    const { app, insert } = setup();
    const card = await createAccount(app, "Chase Visa Amazon");
    const a = insert(card.id, "Amazon", { pending: true });
    const prime = insert(card.id, "Amazon Prime", { pending: true, amount_fx: 1499, amount_usd: 1499 });
    insert(card.id, "Amazon", { type: "transfer" });
    await request(app).patch("/api/settings").send({ amazon_account_id: card.id });
    const body = await candidates(app);
    expect(body.candidates.map(c => c.id).sort()).toEqual([a.id, prime.id].sort());
  });

  it("without an Amazon account, offers plain Amazon payees on any account and asks for the account", async () => {
    const { app, insert } = setup();
    const a = await createAccount(app, "Chase Visa Amazon");
    const b = await createAccount(app, "Checking");
    const amazon = insert(a.id, "Amazon", { pending: true });
    const prime = insert(b.id, "Amazon Prime");
    insert(a.id, "Amazon Basics AA Batteries");
    const body = await candidates(app);
    expect(body.account_id).toBeNull();
    expect(body.candidates.map(c => c.id).sort()).toEqual([amazon.id, prime.id].sort());
  });

  it("forgets a skipped charge after 7 days and drops entries in the old format", async () => {
    const { db, app, insert } = setup();
    const card = await createAccount(app, "Card");
    const fresh = insert(card.id, "Amazon");
    const old = insert(card.id, "Amazon");
    const legacy = insert(card.id, "Amazon");
    await request(app).patch("/api/settings").send({ amazon_account_id: card.id });
    await setSetting(db, "amazon_match_tried", JSON.stringify([
      { uuid: fresh.uuid, at: daysAgo(6) }, { uuid: old.uuid, at: daysAgo(7) }, legacy.uuid,
    ]));
    expect((await candidates(app)).candidates.map(c => c.id).sort()).toEqual([old.id, legacy.id].sort());

    await request(app).post("/api/imports/amazon-candidates/tried").send({ ids: [old.id] }).expect(200);
    expect(JSON.parse((await getSetting(db, "amazon_match_tried"))!)).toEqual(expect.arrayContaining([
      { uuid: fresh.uuid, at: daysAgo(6) }, { uuid: old.uuid, at: daysAgo(0) },
    ]));
    expect((await candidates(app)).candidates.map(c => c.id)).toEqual([legacy.id]);
  });

  it("never offers the existing order-number fallback again, even after the old tried record expires", async () => {
    const { app, db, insert } = setup();
    const card = await createAccount(app, "Card");
    const alreadyMatched = insert(card.id, "Amazon order 111-0000000-0000001");
    const raw = insert(card.id, "Amazon");
    await request(app).patch("/api/settings").send({ amazon_account_id: card.id });
    await setSetting(db, "amazon_match_tried", JSON.stringify([{ uuid: alreadyMatched.uuid, at: daysAgo(8) }]));

    expect((await candidates(app)).candidates.map(c => c.id)).toEqual([raw.id]);
    const all = await request(app).get("/api/imports/amazon-candidates?all=1").expect(200);
    expect(all.body.candidates.map((c: { id: number }) => c.id)).toEqual([raw.id]);
  });

  it("keeps confirmed UUIDs excluded even after a description edit or expired skips", async () => {
    const { app, db, insert } = setup();
    const card = await createAccount(app, "Card");
    const confirmed = insert(card.id, "Amazon");
    const skipped = insert(card.id, "Amazon Prime");
    await request(app).patch("/api/settings").send({ amazon_account_id: card.id });
    const current = (await candidates(app)).candidates.find(c => c.id === confirmed.id)!;
    const { id, ...fields } = current;
    const change = { ...fields, description: "Amazon Basics cables", needs_review: false };

    await request(app).patch(`/api/transactions/${id}`).send({ ...change, amazon_match_confirmed: true }).expect(200);
    await request(app).post("/api/imports/amazon-candidates/tried").send({ ids: [skipped.id] }).expect(200);
    expect((await candidates(app)).candidates).toEqual([]);
    expect((await request(app).get("/api/imports/amazon-candidates?all=1").expect(200)).body.candidates.map(
      (c: { id: number }) => c.id)).toEqual([skipped.id]);

    // A later edit can put "Amazon" back in the description without removing the match.
    await request(app).patch(`/api/transactions/${id}`).send({ ...change, description: "Amazon" }).expect(200);
    await setSetting(db, "amazon_match_tried", JSON.stringify([{ uuid: skipped.uuid, at: daysAgo(7) }]));
    expect((await candidates(app)).candidates.map(c => c.id)).toEqual([skipped.id]);
    expect((await request(app).get("/api/imports/amazon-candidates?all=1").expect(200)).body.candidates.map(
      (c: { id: number }) => c.id)).toEqual([skipped.id]);

    // A new charge with the same description is a different transaction UUID.
    const next = insert(card.id, "Amazon");
    expect((await candidates(app)).candidates.map(c => c.id)).toEqual([next.id, skipped.id]);
  });

  it("does not permanently suppress a failed transaction PATCH", async () => {
    const { app, insert } = setup();
    const card = await createAccount(app, "Card");
    const tx = insert(card.id, "Amazon");
    await request(app).patch("/api/settings").send({ amazon_account_id: card.id });
    const [candidate] = (await candidates(app)).candidates;
    const { id, ...fields } = candidate;

    // Invalid category: the ledger update and confirmation must not succeed.
    await request(app).patch(`/api/transactions/${id}`).send({
      ...fields, description: "Amazon order 111-0000000-0000002", category_id: 999999, amazon_match_confirmed: true,
    }).expect(400);
    expect((await candidates(app)).candidates.map(c => c.id)).toEqual([tx.id]);
    expect((await request(app).get("/api/imports/amazon-candidates?all=1").expect(200)).body.candidates.map(
      (c: { id: number }) => c.id)).toEqual([tx.id]);
  });

  it("?all=1 ignores skipped charges, for the explicit Match Amazon orders action", async () => {
    const { app, insert } = setup();
    const card = await createAccount(app, "Card");
    const tx = insert(card.id, "Amazon");
    const wf = insert(card.id, "Whole Foods");
    await request(app).patch("/api/settings").send({ amazon_account_id: card.id });
    await request(app).post("/api/imports/amazon-candidates/tried").send({ ids: [tx.id, wf.id] }).expect(200);
    expect((await candidates(app)).candidates).toEqual([]);
    const all = await request(app).get("/api/imports/amazon-candidates?all=1");
    expect(all.body.candidates.map((c: { id: number }) => c.id)).toEqual([tx.id]);
    expect(all.body.wholefoods.map((c: { id: number }) => c.id)).toEqual([wf.id]);
  });
});

describe("Amazon account setting", () => {
  it("reads, sets and clears the per-machine Amazon account", async () => {
    const app = makeApp();
    const card = await createAccount(app, "Amazon Card");
    expect((await request(app).get("/api/settings")).body).toEqual({ base_currency: "USD", amazon_account_id: null });

    const set = await request(app).patch("/api/settings").send({ amazon_account_id: card.id });
    expect(set.status).toBe(200);
    expect(set.body.amazon_account_id).toBe(card.id);
    expect((await request(app).get("/api/settings")).body.amazon_account_id).toBe(card.id);

    await request(app).patch("/api/settings").send({ amazon_account_id: null });
    expect((await request(app).get("/api/settings")).body.amazon_account_id).toBeNull();
  });

  it("rejects unknown or malformed accounts", async () => {
    const app = makeApp();
    expect((await request(app).patch("/api/settings").send({ amazon_account_id: 999 })).status).toBe(400);
    expect((await request(app).patch("/api/settings").send({ amazon_account_id: "1" })).status).toBe(400);
    expect((await request(app).patch("/api/settings").send({ amazon_account_id: -1 })).status).toBe(400);
  });

  it("falls back to the legacy local-settings file until set here, and feeds amazon-match", async () => {
    const app = makeApp(7);
    expect((await request(app).get("/api/settings")).body.amazon_account_id).toBe(7);
    const card = await createAccount(app, "Amazon Card");
    await request(app).patch("/api/settings").send({ amazon_account_id: card.id });
    const match = await request(app).post("/api/imports/amazon-match").send({
      rows: [{ date: daysAgo(1), amount: "5.00", description: "AMZN Mktp US*1", type: "debit" }],
      orders: [],
    });
    expect(match.body.default_account_id).toBe(card.id);
    // An explicit "none" also overrides the legacy file.
    await request(app).patch("/api/settings").send({ amazon_account_id: null });
    expect((await request(app).get("/api/settings")).body.amazon_account_id).toBeNull();
  });
});

describe("GET /api/imports/amazon-candidates", () => {
  it("finds recent raw descriptors in the Amazon account only", async () => {
    const app = makeApp();
    const card = await createAccount(app, "Amazon Card");
    const other = await createAccount(app, "Checking");
    const raw = await createTx(app, card.id, "AMAZON MKTPL*2K4LN");
    const raw2 = await createTx(app, card.id, "AMZN Mktp US*RT4Y12", daysAgo(89), 9.99);
    await createTx(app, card.id, "Echo Dot (+2 more)");             // already matched
    await createTx(app, card.id, "STARBUCKS*1234");                 // not Amazon
    await createTx(app, card.id, "AMAZON MKTPL*OLD", daysAgo(91));  // outside 90 days
    await createTx(app, other.id, "AMAZON MKTPL*ELSEWHERE");        // other account
    await request(app).post("/api/transactions/transfer").send({
      from_account_id: other.id, to_account_id: card.id, date: daysAgo(2),
      description: "AMAZON.COM*PAYMENT", amount_fx: 50,
    });
    await request(app).patch("/api/settings").send({ amazon_account_id: card.id });

    const body = await candidates(app);
    expect(body.account_id).toBe(card.id);
    expect(body.candidates.map(c => c.id).sort()).toEqual([raw.id, raw2.id].sort());
    expect(body.candidates.find(c => c.id === raw2.id)).toMatchObject({
      account_id: card.id, amount_fx: 9.99, exchange_rate: 1, type: "debit", date: daysAgo(89),
    });
  });

  it("finds bank-imported charges described by the cleaned payee \"Amazon\"", async () => {
    const app = makeApp();
    const card = await createAccount(app, "Amazon Card");
    const other = await createAccount(app, "Checking");
    const payee = await createTx(app, card.id, "Amazon");
    await createTx(app, card.id, "Whole Foods");
    await createTx(app, card.id, "Echo Dot (+2 more)");
    await createTx(app, other.id, "Amazon");
    await request(app).patch("/api/settings").send({ amazon_account_id: card.id });
    expect((await candidates(app)).candidates.map(c => c.id)).toEqual([payee.id]);
  });

  it("without an Amazon account, counts raw descriptors in every account", async () => {
    const app = makeApp();
    const a = await createAccount(app, "Card A");
    const b = await createAccount(app, "Card B");
    await createTx(app, a.id, "AMAZON MKTPL*1");
    await createTx(app, b.id, "AMZN Mktp US*2");
    const body = await candidates(app);
    expect(body.account_id).toBeNull();
    expect(body.candidates).toHaveLength(2);
  });

  it("remembers tried and dismissed charges", async () => {
    const app = makeApp();
    const card = await createAccount(app, "Amazon Card");
    const first = await createTx(app, card.id, "AMAZON MKTPL*1");
    const second = await createTx(app, card.id, "AMAZON MKTPL*2");
    await request(app).patch("/api/settings").send({ amazon_account_id: card.id });

    const tried = await request(app).post("/api/imports/amazon-candidates/tried").send({ ids: [first.id] });
    expect(tried.status).toBe(200);
    expect((await candidates(app)).candidates.map(c => c.id)).toEqual([second.id]);

    await request(app).post("/api/imports/amazon-candidates/tried").send({ ids: [second.id] });
    expect((await candidates(app)).candidates).toEqual([]);
  });

  it("validates the tried payload", async () => {
    const app = makeApp();
    expect((await request(app).post("/api/imports/amazon-candidates/tried").send({ ids: "1" })).status).toBe(400);
    expect((await request(app).post("/api/imports/amazon-candidates/tried").send({ ids: [0] })).status).toBe(400);
  });

  it("a matched description goes through the normal update path and changes nothing else", async () => {
    const app = makeApp();
    const card = await createAccount(app, "Amazon Card");
    const tx = await createTx(app, card.id, "AMAZON MKTPL*2K4LN", daysAgo(5), 22.22);
    await request(app).patch("/api/settings").send({ amazon_account_id: card.id });
    const [c] = (await candidates(app)).candidates as unknown as Array<Record<string, unknown>>;

    const changes: LedgerChange[] = [];
    setChangeSink((change) => changes.push({ ...change }));
    const { id, ...fields } = c;
    const res = await request(app).patch(`/api/transactions/${id}`).send({ ...fields, description: "Echo Dot (+1 more)" });
    expect(res.status).toBe(200);

    const list = (await request(app).get(`/api/transactions?account_id=${card.id}`)).body;
    const after = list.rows.find((t: { id: number }) => t.id === tx.id);
    expect(after).toMatchObject({
      description: "Echo Dot (+1 more)", account_id: card.id, date: daysAgo(5), amount_fx: 22.22, amount_usd: 22.22, type: "debit",
    });
    // The ledger change hook is what Balance Desktop's cloud mode turns into a
    // sync outbox entry, so the new description reaches Balance Cloud.
    expect(changes).toContainEqual({ entity: "transaction", entityUuid: tx.uuid, op: "upsert" });
    expect((await candidates(app)).candidates).toEqual([]);
  });
});
