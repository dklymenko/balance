import { Router } from "express";
import { and, desc, eq, gte, inArray } from "drizzle-orm";
import type { DrizzleDB } from "../db/types.js";
import { categories, transactions, transactionSplits } from "../db/schema.js";
import { fromCents, toCents } from "../lib/finance.js";
import {
  matchWholeFoodsOrders, parseWholeFoodsOrder, proposeWholeFoodsSplit, WHOLE_FOODS_RE, type WholeFoodsItem,
} from "../lib/wholeFoods.js";
import { getSetting, setSetting } from "./settings.js";
import { confirmedAmazonMatches } from "../lib/amazonMatchState.js";

// Whole Foods order splits on Balance Desktop. The desktop shell reads each
// Whole Foods order's details page in its Amazon window (only after the
// user's "Match now") and posts the page text here; the parsed orders stay on
// this machine in the local, unsynced settings table until they match a bank
// charge. Nothing is written to the ledger here: the client saves what the
// user confirmed through PATCH /api/transactions/:id, an order in one
// category as a plain categorized charge, a split with { splits }.

const ORDERS_KEY = "wholefoods_orders";
// Orders whose charge the user saved: [{ orderId, date }]. A later scrape of
// the same order is ignored, so it is never stored or matched again (a
// charge saved in one category is still unsplit and would match it).
const DONE_KEY = "wholefoods_done_orders";
const MAX_DONE_ORDERS = 2000;
// Per-category "Sales tax at grocery stores": { [categoryId]: boolean }.
const TAX_KEY = "wholefoods_taxed_categories";
export const BAG_FEE_CENTS = 10;
const KEEP_ORDER_DAYS = 120;
const MAX_STORED_ORDERS = 300;
const MAX_BODY_ORDERS = 100;
const MAX_TEXT_CHARS = 200_000;
const MAX_ITEMS = 200;
const ORDER_ID_RE = /^[0-9A-Za-z-]{1,64}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface StoredOrder {
  orderId: string;
  date: string;        // order date from the order list
  totalCents: number;  // order total from the order list
  items: WholeFoodsItem[];
  bagCount: number;
  complete: boolean;
}

export interface WholeFoodsCharge {
  id: number;
  uuid: string;
  account_id: number;
  category_id: number | null;
  date: string;
  description: string;
  amount_fx: number; // cents
  exchange_rate: number;
  type: string;
  pending: boolean;
  needs_review: boolean;
  exclude_from_reports: boolean;
  split: boolean;
  crossLabelled?: boolean;
}

function shiftDays(iso: string, days: number): string {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function todayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

async function readJson<T>(db: DrizzleDB, key: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await getSetting(db, key) ?? "null") as T ?? fallback;
  } catch {
    return fallback;
  }
}

export async function readStoredOrders(db: DrizzleDB): Promise<StoredOrder[]> {
  const raw = await readJson<unknown>(db, ORDERS_KEY, []);
  return Array.isArray(raw) ? raw as StoredOrder[] : [];
}

async function writeStoredOrders(db: DrizzleDB, orders: StoredOrder[]): Promise<void> {
  const cutoff = shiftDays(todayIso(), -KEEP_ORDER_DAYS);
  const kept = orders.filter(o => o.date >= cutoff)
    .sort((a, b) => b.date.localeCompare(a.date)).slice(0, MAX_STORED_ORDERS);
  await setSetting(db, ORDERS_KEY, JSON.stringify(kept));
}

interface DoneOrder { orderId: string; date: string }

async function readDoneOrders(db: DrizzleDB): Promise<DoneOrder[]> {
  const raw = await readJson<unknown>(db, DONE_KEY, []);
  return Array.isArray(raw)
    ? raw.filter((d): d is DoneOrder => typeof d?.orderId === "string" && typeof d?.date === "string")
    : [];
}

// Kept as long as the orders themselves: an older order is never matched.
async function writeDoneOrders(db: DrizzleDB, done: DoneOrder[]): Promise<void> {
  const cutoff = shiftDays(todayIso(), -KEEP_ORDER_DAYS);
  const kept = done.filter(d => d.date >= cutoff)
    .sort((a, b) => b.date.localeCompare(a.date)).slice(0, MAX_DONE_ORDERS);
  await setSetting(db, DONE_KEY, JSON.stringify(kept));
}

export async function readTaxedSettings(db: DrizzleDB): Promise<Record<string, boolean>> {
  const raw = await readJson<unknown>(db, TAX_KEY, {});
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, boolean> : {};
}

// Recent unsplit debit charges (pending or posted) whose description names
// Whole Foods, on any account, plus those of `crossLabelledIds` (charges the
// bank labels Amazon that no Amazon order explains). Newest first. A pending
// one matches only an order of exactly its amount, like any other.
export async function wholeFoodsCharges(db: DrizzleDB, crossLabelledIds: readonly number[] = []): Promise<WholeFoodsCharge[]> {
  const rows = await db.select({
    id: transactions.id,
    uuid: transactions.uuid,
    account_id: transactions.account_id,
    category_id: transactions.category_id,
    date: transactions.date,
    description: transactions.description,
    amount_fx: transactions.amount_fx,
    exchange_rate: transactions.exchange_rate,
    type: transactions.type,
    pending: transactions.pending,
    needs_review: transactions.needs_review,
    exclude_from_reports: transactions.exclude_from_reports,
  }).from(transactions)
    .where(and(
      gte(transactions.date, shiftDays(todayIso(), -KEEP_ORDER_DAYS)),
      eq(transactions.type, "debit"),
    ))
    .orderBy(desc(transactions.date), desc(transactions.id));
  const cross = new Set(crossLabelledIds);
  const confirmed = await confirmedAmazonMatches(db);
  const named = rows.filter(r => !confirmed.has(r.uuid) && (WHOLE_FOODS_RE.test(r.description) || cross.has(r.id)));
  if (named.length === 0) return [];
  const split = new Set((await db.select({ id: transactionSplits.transaction_id }).from(transactionSplits)
    .where(inArray(transactionSplits.transaction_id, named.map(r => r.id)))).map(r => r.id));
  return named.filter(r => !split.has(r.id)).map(r => ({
    ...r, split: false, ...(!WHOLE_FOODS_RE.test(r.description) ? { crossLabelled: true } : {}),
  }));
}

export function matchStored(orders: StoredOrder[], charges: WholeFoodsCharge[]) {
  return matchWholeFoodsOrders(
    orders.filter(o => o.complete),
    charges.map(c => ({ ...c, amountCents: c.amount_fx })),
  );
}

function chargeView(c: WholeFoodsCharge) {
  return {
    id: c.id, account_id: c.account_id, category_id: c.category_id, date: c.date, description: c.description,
    amount_fx: fromCents(c.amount_fx), exchange_rate: c.exchange_rate, type: c.type,
    exclude_from_reports: c.exclude_from_reports, needs_review: c.needs_review,
  };
}

function isRealDate(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_DATE_RE.test(value)) return false;
  const d = new Date(value + "T00:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function parseBodyOrders(raw: unknown): StoredOrder[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_BODY_ORDERS) return null;
  const out: StoredOrder[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) return null;
    const { amazon_order_id, order_date, amount_usd, text } = entry as Record<string, unknown>;
    if (typeof amazon_order_id !== "string" || !ORDER_ID_RE.test(amazon_order_id)) return null;
    if (!isRealDate(order_date)) return null;
    if (typeof amount_usd !== "number" || !Number.isFinite(amount_usd) || amount_usd < 0 || amount_usd > 1e9) return null;
    if (typeof text !== "string") return null;
    const parsed = parseWholeFoodsOrder(text.slice(0, MAX_TEXT_CHARS));
    out.push({
      orderId: amazon_order_id,
      date: order_date,
      totalCents: toCents(amount_usd),
      items: parsed.items.slice(0, MAX_ITEMS).map(i => ({ ...i, title: i.title.slice(0, 300) })),
      bagCount: Math.min(parsed.bagCount, 100),
      complete: parsed.complete && parsed.items.length > 0,
    });
  }
  return out;
}

export function createWholeFoodsRouter(db: DrizzleDB) {
  const router = Router();

  // POST /api/imports/wholefoods/match
  // Body: { orders: [{ amazon_order_id, order_date, amount_usd, text }], charge_ids? }, the
  // desktop scraper's Whole Foods orders with their details-page text.
  // Stores them with the orders kept from earlier runs, then pairs each with
  // an unsplit Whole Foods charge (pending or posted) of the same amount within 3 days.
  // `charge_ids`: Amazon-labelled charges the Amazon match left unexplained,
  // tried as Whole Foods charges too (an in-store purchase the bank labels
  // Amazon).
  // -> { matches: [{ order, transaction }], unmatched_orders, incomplete_orders }
  router.post("/match", async (req, res) => {
    try {
      const body = req.body as { orders?: unknown; charge_ids?: unknown };
      const incoming = parseBodyOrders(body?.orders);
      if (!incoming) {
        return res.status(400).json({ error: `orders must be an array (max ${MAX_BODY_ORDERS}) of { amazon_order_id, order_date: YYYY-MM-DD, amount_usd, text }` });
      }
      const chargeIds = body?.charge_ids ?? [];
      if (!Array.isArray(chargeIds) || chargeIds.length > MAX_STORED_ORDERS * 10 ||
          chargeIds.some(id => !Number.isSafeInteger(id) || (id as number) <= 0)) {
        return res.status(400).json({ error: "charge_ids must be an array of transaction ids" });
      }
      const byId = new Map((await readStoredOrders(db)).map(o => [o.orderId, o]));
      // Orders whose charge was already saved are ignored.
      const done = new Set((await readDoneOrders(db)).map(d => d.orderId));
      const fresh = incoming.filter(o => !done.has(o.orderId));
      for (const o of fresh) {
        // A complete read never gives way to a collapsed one.
        const old = byId.get(o.orderId);
        if (!old || o.complete || !old.complete) byId.set(o.orderId, o);
      }
      const orders = [...byId.values()];
      await writeStoredOrders(db, orders);
      const pairs = matchStored(orders, await wholeFoodsCharges(db, chargeIds as number[]));
      res.json({
        matches: pairs.map(({ order, charge }) => ({
          order: { order_id: order.orderId, order_date: order.date, total_cents: order.totalCents, items: order.items, bag_count: order.bagCount },
          transaction: chargeView(charge),
        })),
        unmatched_orders: orders.filter(o => o.complete).length - pairs.length,
        incomplete_orders: fresh.filter(o => !o.complete).length,
      });
    } catch (err) {
      console.error("[wholefoods/match]", err);
      res.status(500).json({ error: "Failed to match Whole Foods orders" });
    }
  });

  // POST /api/imports/wholefoods/propose
  // Body: { items: [{ title, price_cents, category_id }], bag_count, total_cents }
  // -> the split proposal plus `unknown_tax_category_ids`: categories in it
  // the user hasn't said yet whether the store taxes (they count as untaxed).
  router.post("/propose", async (req, res) => {
    try {
      const { items, bag_count, total_cents } = req.body as Record<string, unknown>;
      if (!Array.isArray(items) || items.length > MAX_ITEMS || !Number.isSafeInteger(total_cents) || (total_cents as number) <= 0 ||
          !Number.isSafeInteger(bag_count) || (bag_count as number) < 0 || (bag_count as number) > 100) {
        return res.status(400).json({ error: "items (max 200), bag_count and total_cents (positive cents) are required" });
      }
      const list: { title: string; priceCents: number; categoryId: number | null }[] = [];
      for (const raw of items) {
        const it = raw as Record<string, unknown>;
        if (typeof it?.title !== "string" || !Number.isSafeInteger(it.price_cents) || (it.price_cents as number) < 0 ||
            (it.category_id !== null && !(Number.isSafeInteger(it.category_id) && (it.category_id as number) > 0))) {
          return res.status(400).json({ error: "each item needs title, price_cents and category_id (or null)" });
        }
        list.push({ title: it.title, priceCents: it.price_cents as number, categoryId: it.category_id as number | null });
      }
      const settings = await readTaxedSettings(db);
      const taxed = Object.entries(settings).filter(([, v]) => v === true).map(([k]) => Number(k));
      const proposal = proposeWholeFoodsSplit({
        items: list, totalCents: total_cents as number, bagCount: bag_count as number, bagFeeCents: BAG_FEE_CENTS,
        categorize: (_title, i) => list[i].categoryId, taxedCategoryIds: taxed,
      });
      const unknown = [...new Set(proposal.parts.flatMap(p => (p.categoryId !== null && !(String(p.categoryId) in settings) ? [p.categoryId] : [])))];
      res.json({ ...proposal, unknown_tax_category_ids: unknown });
    } catch (err) {
      console.error("[wholefoods/propose]", err);
      res.status(500).json({ error: "Failed to propose a split" });
    }
  });

  // GET /api/imports/wholefoods/tax -> { taxed: { [categoryId]: boolean } }
  router.get("/tax", async (_req, res) => {
    try {
      res.json({ taxed: await readTaxedSettings(db) });
    } catch (err) {
      console.error("[wholefoods/tax]", err);
      res.status(500).json({ error: "Failed to read the sales tax settings" });
    }
  });

  // PUT /api/imports/wholefoods/tax  Body: { taxed: { [categoryId]: boolean } }
  // Merged into the stored answers; local to this machine, never synced.
  router.put("/tax", async (req, res) => {
    try {
      const { taxed } = req.body as { taxed?: unknown };
      if (!taxed || typeof taxed !== "object" || Array.isArray(taxed)) return res.status(400).json({ error: "taxed must be an object" });
      const entries = Object.entries(taxed as Record<string, unknown>);
      if (entries.length > 500 || entries.some(([k, v]) => !/^[1-9]\d{0,15}$/.test(k) || typeof v !== "boolean")) {
        return res.status(400).json({ error: "taxed maps category ids to true or false" });
      }
      const ids = entries.map(([k]) => Number(k));
      const known = ids.length
        ? new Set((await db.select({ id: categories.id }).from(categories).where(inArray(categories.id, ids))).map(c => c.id))
        : new Set<number>();
      if (ids.some(id => !known.has(id))) return res.status(400).json({ error: "category not found" });
      const next = { ...(await readTaxedSettings(db)), ...(taxed as Record<string, boolean>) };
      await setSetting(db, TAX_KEY, JSON.stringify(next));
      res.json({ taxed: next });
    } catch (err) {
      console.error("[wholefoods/tax]", err);
      res.status(500).json({ error: "Failed to save the sales tax settings" });
    }
  });

  // POST /api/imports/wholefoods/done  Body: { order_ids: string[] }
  // Forgets orders whose charge the user saved, split or in one category,
  // and remembers their ids so a later scrape doesn't bring them back.
  router.post("/done", async (req, res) => {
    try {
      const { order_ids } = req.body as { order_ids?: unknown };
      if (!Array.isArray(order_ids) || order_ids.length > MAX_STORED_ORDERS || order_ids.some(id => typeof id !== "string" || !ORDER_ID_RE.test(id))) {
        return res.status(400).json({ error: "order_ids must be an array of order ids" });
      }
      const done = new Set(order_ids as string[]);
      const stored = await readStoredOrders(db);
      const dates = new Map(stored.map(o => [o.orderId, o.date]));
      const remembered = (await readDoneOrders(db)).filter(d => !done.has(d.orderId));
      await writeDoneOrders(db, [...remembered, ...[...done].map(orderId => ({ orderId, date: dates.get(orderId) ?? todayIso() }))]);
      await writeStoredOrders(db, stored.filter(o => !done.has(o.orderId)));
      res.json({ ok: true });
    } catch (err) {
      console.error("[wholefoods/done]", err);
      res.status(500).json({ error: "Failed to update Whole Foods orders" });
    }
  });

  return router;
}
