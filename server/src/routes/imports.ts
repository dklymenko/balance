import { Router } from "express";
import { and, desc, eq, gte, ne } from "drizzle-orm";
import type { DrizzleDB } from "../db/types.js";
import { amazonOrders, transactions } from "../db/schema.js";
import type { ScrapeFn, AmazonOrder } from "../lib/amazonScraper.js";
import type { LocalSettings } from "../lib/localSettings.js";
import { toCents as dollarsToCents, fromCents } from "../lib/finance.js";
import { getAmazonAccountId, getSetting, setSetting } from "./settings.js";
import { matchStored, readStoredOrders, wholeFoodsCharges } from "./wholeFoods.js";
import { confirmedAmazonMatches } from "../lib/amazonMatchState.js";
import {
  describeLine, matchChargesToLines, type FallbackOrder, type TransactionLine,
} from "../lib/amazonTransactions.js";

interface PreviewRow {
  date: string;       // YYYY-MM-DD
  amount: string;     // absolute value as string
  description: string;
  type: "debit" | "credit";
  _id?: string;       // optional client-supplied row id, echoed back on match
}

// A matched candidate. The full item list is returned for in-process display
// only; the client persists `summary` (compact) to keep the DB small.
interface Match {
  _id: string | null;
  index: number;      // position in the input rows array
  summary: string;    // e.g. "Echo Dot (5th Gen) (+3 more)"
  items: string[];    // full item titles, not saved to the DB
  // "transactions": found through Amazon's Transactions page, not by an
  // order total.
  source: "orders" | "transactions";
  order_id: string | null;
}

const AMAZON_RE = /amazon|amzn/i;
// A raw card descriptor as the bank reports it ("AMAZON MKTPL*2K4LN",
// "AMZN Mktp US*…", "Amazon.com*AB12"), as opposed to a description the user
// or a previous match already replaced with item names.
const RAW_DESCRIPTOR_RE = /\*|MKTP|AMZN\.COM|AMAZON\.COM/i;
// Shape of summarizeItems() output with more than one item.
const ITEM_SUMMARY_RE = /\(\+\d+ more\)$/;
// A Whole Foods order saved in one category, named after its items (an item
// title may mention Amazon).
const WHOLE_FOODS_SUMMARY_RE = /^Whole Foods: /;
// Older releases saved this exact fallback when the Transactions page supplied
// an order number but no item details. It is already a confirmed description,
// not a raw bank payee. The old tried entries alone cannot distinguish skips.
const ORDER_SUMMARY_RE = /^Amazon order [0-9A-Z]{3}-\d{7}-\d{7}$/i;

export function isRawAmazonDescriptor(description: string): boolean {
  const d = description.trim();
  return AMAZON_RE.test(d) && RAW_DESCRIPTOR_RE.test(d) && !ITEM_SUMMARY_RE.test(d) && !WHOLE_FOODS_SUMMARY_RE.test(d) && !ORDER_SUMMARY_RE.test(d);
}

// A charge in the designated Amazon account still named after Amazon.
// Bank-imported rows carry SimpleFIN's cleaned payee ("Amazon"), not the
// raw card descriptor, so any Amazon mention counts there unless a match
// already replaced it with an item summary.
export function isAmazonCharge(description: string): boolean {
  const d = description.trim();
  return AMAZON_RE.test(d) && !ITEM_SUMMARY_RE.test(d) && !WHOLE_FOODS_SUMMARY_RE.test(d) && !ORDER_SUMMARY_RE.test(d);
}

// The cleaned payee SimpleFIN reports for an Amazon charge ("Amazon",
// "Amazon Prime", "Amazon.com", "AMZN Digital"): offered even before an
// Amazon account is designated, on any account.
const PLAIN_AMAZON_PAYEE_RE = /^(?:amazon(?:\.com)?|amzn)(?:\s+(?:prime|digital|marketplace|mktplace|mktp|retail|us))?$/i;

export function isPlainAmazonPayee(description: string): boolean {
  return PLAIN_AMAZON_PAYEE_RE.test(description.trim());
}

// Bank-imported charges are offered for matching while they are recent
// enough for Amazon's order history to still cover them.
const CANDIDATE_WINDOW_DAYS = 90;
const MAX_CANDIDATES = 1_000;
// Only skipped charges are remembered here for a week. Confirmations are
// recorded separately, without expiry, by the transaction update. A run
// that found no order leaves the charge eligible (the order can appear later).
// Pre-fix tried entries did not distinguish skips from confirmations, so keep
// treating those as temporary rather than risking hiding a skipped charge.
// Stored in the local, unsynced settings table as [{ uuid, at: YYYY-MM-DD }];
// entries from before the expiry (plain uuid strings) are dropped.
const TRIED_KEY = "amazon_match_tried";
const TRIED_DAYS = 7;
// Amazon order-placement and credit-card-charge dates can drift significantly
// (split shipments, deferred billing, slow shipping, Subscribe & Save), so
// be generous on both window sizes.
const MATCH_WINDOW_DAYS = 60;
const SCRAPE_BACKDATE_DAYS = 90;

// Preview rows carry amounts as strings; coerce, then reuse the shared cents
// conversion so matching and ledger writes use the same rounding rule.
const toCents = (n: number | string): number => dollarsToCents(Number(n));

function daysBetween(a: string, b: string): number {
  return Math.abs(new Date(a).getTime() - new Date(b).getTime()) / (24 * 60 * 60 * 1000);
}

function localTodayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function shiftDays(iso: string, days: number): string {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Bounds for orders supplied in the request body by the desktop app. The
// scraper itself never exceeds 300 orders (30 pages × 10) or 8 items/order,
// so these caps only bite on hand-crafted payloads.
const MAX_BODY_ORDERS = 500;
const MAX_ITEMS_PER_ORDER = 20;
const MAX_ITEM_CHARS = 300;
const MAX_ORDER_ID_CHARS = 64;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isRealDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
}

function parseRows(raw: unknown): PreviewRow[] | null {
  if (!Array.isArray(raw) || raw.length > 1_000) return null;
  const rows: PreviewRow[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) return null;
    const row = entry as Record<string, unknown>;
    if (typeof row.date !== "string" || !isRealDate(row.date)) return null;
    if (typeof row.amount !== "string" || !/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(row.amount.trim())) return null;
    const amount = Number(row.amount);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1e12) return null;
    if (typeof row.description !== "string" || row.description.length > 10_000) return null;
    if (row.type !== "debit" && row.type !== "credit") return null;
    if (row._id !== undefined && (typeof row._id !== "string" || row._id.length > 64)) return null;
    rows.push({
      date: row.date,
      amount: String(amount),
      description: row.description,
      type: row.type,
      ...(typeof row._id === "string" ? { _id: row._id } : {}),
    });
  }
  return rows;
}

// Validates and sanitizes orders supplied by the desktop bridge. They remain
// untrusted HTTP input at this boundary. Returns null when the shape is wrong;
// strings are clamped rather than rejected so a verbose title can't fail a run.
function parseBodyOrders(raw: unknown): AmazonOrder[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_BODY_ORDERS) return null;
  const out: AmazonOrder[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) return null;
    const { amazon_order_id, order_date, amount_usd, items } = entry as Record<string, unknown>;
    if (typeof order_date !== "string" || !isRealDate(order_date)) return null;
    if (typeof amount_usd !== "number" || !Number.isFinite(amount_usd) || amount_usd < 0 || amount_usd > 1e12) return null;
    if (!Array.isArray(items) || items.some(i => typeof i !== "string")) return null;
    if (amazon_order_id != null && typeof amazon_order_id !== "string") return null;
    // Amazon can list promotional or fully discounted orders with a $0 total.
    // They can never match a positive bank charge, so ignore them instead of
    // rejecting the complete desktop scrape.
    if (amount_usd === 0) continue;
    out.push({
      amazon_order_id: typeof amazon_order_id === "string" ? amazon_order_id.slice(0, MAX_ORDER_ID_CHARS) : null,
      order_date,
      amount_usd,
      items: (items as string[]).slice(0, MAX_ITEMS_PER_ORDER).map(i => i.slice(0, MAX_ITEM_CHARS)),
    });
  }
  return out;
}

// What the desktop read from Amazon's Transactions page (only when the order
// list left charges unmatched). Untrusted HTTP input like `orders`.
interface TransactionsBody {
  readable: boolean;
  lines: TransactionLine[];
  orders: FallbackOrder[];
}

const MAX_BODY_LINES = 2_000;
const MAX_SHIPMENTS = 20;
const MAX_CENTS = 1e14;

const isCents = (v: unknown, signed = false): v is number =>
  Number.isSafeInteger(v) && Math.abs(v as number) <= MAX_CENTS && (signed || (v as number) >= 0);

function parseTransactionsBody(raw: unknown): TransactionsBody | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { readable, lines: rawLines, orders: rawOrders } = raw as Record<string, unknown>;
  if (typeof readable !== "boolean" || !Array.isArray(rawLines) || rawLines.length > MAX_BODY_LINES ||
      !Array.isArray(rawOrders) || rawOrders.length > MAX_BODY_ORDERS) return null;
  const lines: TransactionLine[] = [];
  for (const entry of rawLines) {
    if (typeof entry !== "object" || entry === null) return null;
    const { date, merchant, order_id, amount_cents, status, gift_card } = entry as Record<string, unknown>;
    if (typeof date !== "string" || !isRealDate(date) || typeof merchant !== "string" ||
        (order_id !== null && typeof order_id !== "string") || !isCents(amount_cents, true) ||
        typeof status !== "string" || typeof gift_card !== "boolean") return null;
    lines.push({
      date, merchant: merchant.slice(0, MAX_ITEM_CHARS),
      order_id: typeof order_id === "string" ? order_id.slice(0, MAX_ORDER_ID_CHARS) : null,
      amount_cents, status: status.slice(0, 32), gift_card,
    });
  }
  const orders: FallbackOrder[] = [];
  for (const entry of rawOrders) {
    if (typeof entry !== "object" || entry === null) return null;
    const { order_id, items, whole_foods, shipments, subtotal_cents, grand_total_cents } = entry as Record<string, unknown>;
    if (typeof order_id !== "string" || !Array.isArray(items) || items.some(i => typeof i !== "string") ||
        (whole_foods !== undefined && typeof whole_foods !== "boolean") ||
        (subtotal_cents !== undefined && !isCents(subtotal_cents)) ||
        (grand_total_cents !== undefined && !isCents(grand_total_cents))) return null;
    let parsedShipments: FallbackOrder["shipments"];
    if (shipments !== undefined) {
      if (!Array.isArray(shipments) || shipments.length > MAX_SHIPMENTS) return null;
      parsedShipments = [];
      for (const s of shipments) {
        const list = (s as { items?: unknown } | null)?.items;
        if (!Array.isArray(list) || list.length > MAX_ITEMS_PER_ORDER * 5) return null;
        const shipmentItems: { title: string; price_cents: number }[] = [];
        for (const it of list) {
          const { title, price_cents } = (it ?? {}) as Record<string, unknown>;
          if (typeof title !== "string" || !isCents(price_cents)) return null;
          shipmentItems.push({ title: title.slice(0, MAX_ITEM_CHARS), price_cents });
        }
        parsedShipments.push({ items: shipmentItems });
      }
    }
    orders.push({
      order_id: order_id.slice(0, MAX_ORDER_ID_CHARS),
      items: (items as string[]).slice(0, MAX_ITEMS_PER_ORDER * 5).map(i => i.slice(0, MAX_ITEM_CHARS)),
      ...(whole_foods ? { whole_foods: true } : {}),
      ...(parsedShipments ? { shipments: parsedShipments } : {}),
      ...(typeof subtotal_cents === "number" ? { subtotal_cents } : {}),
      ...(typeof grand_total_cents === "number" ? { grand_total_cents } : {}),
    });
  }
  return { readable, lines, orders };
}

// Max length of the leading item title kept in the saved summary. Amazon titles
// run 100–200 chars, so the title is truncated; the full item list stays
// available for the in-process expander and is never persisted.
const MAX_SUMMARY_TITLE = 80;

function truncateTitle(s: string): string {
  return s.length > MAX_SUMMARY_TITLE ? s.slice(0, MAX_SUMMARY_TITLE).trimEnd() + "…" : s;
}

// "Echo Dot" → "Echo Dot"; ["Echo Dot","Cable","AA"] → "Echo Dot (+2 more)";
// a first title over 80 characters is truncated, with "…".
// Operates on the structured item list so a comma inside one title never
// inflates the count.
export function summarizeItems(items: string[]): string {
  if (items.length === 0) return "";
  const [first, ...rest] = items;
  const head = truncateTitle(first);
  return rest.length ? `${head} (+${rest.length} more)` : head;
}

export function createImportsRouter(db: DrizzleDB, scrape: ScrapeFn | null, readSettings: () => LocalSettings) {
  const router = Router();

  // POST /api/imports/amazon-match
  // Body: { rows: PreviewRow[], orders?: AmazonOrder[], transactions?: TransactionsBody }
  // `orders` is the desktop-app path: the Balance Desktop shell scrapes the
  // user's own Amazon order history locally and submits the result here, so
  // the server never touches an Amazon session. Tests can inject a synthetic
  // scrape function; production requires the desktop-supplied `orders` body.
  // `transactions`: lines of Amazon's Transactions page and the items of the
  // orders they point to; a charge no order total matches is then matched to
  // a line of its amount within 5 days (see lib/amazonTransactions.ts).
  // Returns: { matches, matched_count, unmatched_amazon_count, scrape_window, scraped_orders, default_account_id,
  //            transactions_checked }
  router.post("/amazon-match", async (req, res) => {
    try {
      const { rows: rawRows, orders: rawOrders, transactions: rawTransactions } =
        req.body as { rows?: unknown; orders?: unknown; transactions?: unknown };
      const rows = parseRows(rawRows);
      if (!rows) return res.status(400).json({ error: "rows must contain at most 1,000 valid transaction previews" });

      let bodyOrders: AmazonOrder[] | null = null;
      if (rawOrders !== undefined) {
        bodyOrders = parseBodyOrders(rawOrders);
        if (!bodyOrders) {
          return res.status(400).json({
            error: "orders must be an array (max 500) of { amazon_order_id, order_date: YYYY-MM-DD, amount_usd: number, items: string[] }",
          });
        }
      }

      let fallback: TransactionsBody | null = null;
      if (rawTransactions !== undefined && rawTransactions !== null) {
        fallback = parseTransactionsBody(rawTransactions);
        if (!fallback) {
          return res.status(400).json({
            error: "transactions must be { readable, lines (max 2,000), orders (max 500) } as the desktop app reads them",
          });
        }
      }

      const candidateIdxs: number[] = [];
      rows.forEach((r, i) => { if (AMAZON_RE.test(r.description ?? "")) candidateIdxs.push(i); });

      // Always wipe this household's temp rows -- even if no candidates -- to keep
      // the "fresh state per run" contract simple to reason about.
      await db.delete(amazonOrders);

      const amazonDefaultAccountId = await getAmazonAccountId(db, readSettings);

      if (candidateIdxs.length === 0) {
        return res.json({
          matches: [] as Match[],
          matched_count: 0,
          unmatched_amazon_count: 0,
          scrape_window: null,
          scraped_orders: 0,
          default_account_id: amazonDefaultAccountId,
          transactions_checked: false,
        });
      }

      const candidateDates = candidateIdxs.map(i => rows[i].date).sort();
      const fromIso = candidateDates[candidateDates.length - 1];
      const toIso = shiftDays(candidateDates[0], -SCRAPE_BACKDATE_DAYS);
      const fromDate = new Date(fromIso + "T00:00:00Z");
      const toDate = new Date(toIso + "T00:00:00Z");

      if (bodyOrders === null && scrape === null) {
        return res.status(400).json({
          error: "Amazon orders must be supplied by the Balance Desktop app.",
        });
      }
      const scraped = bodyOrders ?? await scrape!(fromDate, toDate);

      // Match: deterministic greedy by (date asc, amount asc, original-index asc).
      type Avail = AmazonOrder & { used: boolean };
      const pool: Avail[] = scraped
        .slice()
        .sort((a, b) => a.order_date.localeCompare(b.order_date) || a.amount_usd - b.amount_usd)
        .map(o => ({ ...o, used: false }));

      const candidatesSorted = candidateIdxs
        .map(i => ({ i, row: rows[i] }))
        .sort((a, b) =>
          a.row.date.localeCompare(b.row.date) ||
          toCents(a.row.amount) - toCents(b.row.amount) ||
          a.i - b.i
        );

      const matches: Match[] = [];
      for (const { i, row } of candidatesSorted) {
        const cents = toCents(row.amount);
        const hit = pool.find(o =>
          !o.used &&
          toCents(o.amount_usd) === cents &&
          daysBetween(o.order_date, row.date) <= MATCH_WINDOW_DAYS
        );
        if (hit) {
          hit.used = true;
          matches.push({
            _id: row._id ?? null, index: i, summary: summarizeItems(hit.items), items: hit.items,
            source: "orders", order_id: hit.amazon_order_id,
          });
        }
      }

      // Charges no order total explains: a line of the Transactions page.
      if (fallback?.readable) {
        const matched = new Set(matches.map(m => m.index));
        const open = candidatesSorted.filter(({ i }) => !matched.has(i));
        const charges = open.map(({ row }) => ({ date: row.date, amountCents: toCents(row.amount), credit: row.type === "credit" }));
        const orderItems = new Map(fallback.orders.map(o => [o.order_id, o]));
        for (const [c, l] of matchChargesToLines(charges, fallback.lines)) {
          const { i, row } = open[c];
          const found = describeLine(fallback.lines[l], charges[c].amountCents, orderItems);
          if (!found) continue;
          matches.push({
            _id: row._id ?? null, index: i, summary: found.summary ?? summarizeItems(found.items), items: found.items,
            source: "transactions", order_id: found.line.order_id,
          });
        }
      }
      matches.sort((a, b) => a.index - b.index);

      const matchedCount = matches.length;
      const unmatchedCandidates = candidateIdxs.length - matchedCount;

      res.json({
        matches,
        matched_count: matchedCount,
        unmatched_amazon_count: unmatchedCandidates,
        scrape_window: { from: fromIso, to: toIso },
        scraped_orders: scraped.length,
        default_account_id: amazonDefaultAccountId,
        transactions_checked: !!fallback?.readable,
      });
    } catch (err) {
      console.error("[amazon-match]", err);
      res.status(500).json({ error: "Failed to match Amazon orders" });
    }
  });

  // uuid -> the day it was skipped, for entries under a week old.
  async function readTried(): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    try {
      const parsed = JSON.parse(await getSetting(db, TRIED_KEY) ?? "[]") as unknown;
      const since = shiftDays(localTodayIso(), -TRIED_DAYS);
      for (const e of Array.isArray(parsed) ? parsed : []) {
        const { uuid, at } = (e ?? {}) as { uuid?: unknown; at?: unknown };
        if (typeof uuid === "string" && typeof at === "string" && at > since) out.set(uuid, at);
      }
    } catch {
      // Unreadable: nothing is remembered.
    }
    return out;
  }

  // GET /api/imports/amazon-candidates
  // Recent charges in the designated Amazon account whose description still
  // names Amazon (typically rows imported from the bank through Balance
  // Cloud, described by the cleaned payee "Amazon"). Read-only: this never
  // scrapes. Without a designated account it counts raw card descriptors
  // across all accounts so the client can suggest choosing one.
  // `wholefoods`: Whole Foods charges on any account that an order could
  // split: unsplit (pending or posted) and still awaiting review (and not yet tried), or
  // matching a Whole Foods order kept from an earlier run.
  // Pending charges count: matching needs an order of exactly their amount.
  // `?all=1` (the explicit "Match Amazon orders" action) ignores the
  // temporary skipped list, never permanent confirmations.
  router.get("/amazon-candidates", async (req, res) => {
    try {
      const accountId = await getAmazonAccountId(db, readSettings);
      const cutoff = shiftDays(localTodayIso(), -CANDIDATE_WINDOW_DAYS);
      const tried = req.query.all === "1" ? new Map<string, string>() : await readTried();
      const confirmed = await confirmedAmazonMatches(db);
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
        exclude_from_reports: transactions.exclude_from_reports,
      }).from(transactions)
        .where(and(
          gte(transactions.date, cutoff),
          ne(transactions.type, "transfer"),
          ...(accountId !== null ? [eq(transactions.account_id, accountId)] : []),
        ))
        .orderBy(desc(transactions.date), desc(transactions.id));
      const candidates = rows
        .filter(r => !confirmed.has(r.uuid) && !tried.has(r.uuid) &&
          (accountId !== null ? isAmazonCharge(r.description)
            : isRawAmazonDescriptor(r.description) || isPlainAmazonPayee(r.description)))
        .slice(0, MAX_CANDIDATES)
        .map(({ uuid: _uuid, ...r }) => ({ ...r, amount_fx: fromCents(r.amount_fx) }));
      const wfCharges = await wholeFoodsCharges(db);
      const ready = new Set(matchStored(await readStoredOrders(db), wfCharges).map(p => p.charge.id));
      const wholefoods = wfCharges
        .filter(c => ready.has(c.id) || (c.needs_review && !tried.has(c.uuid) && c.date >= cutoff))
        .slice(0, MAX_CANDIDATES)
        .map(c => ({
          id: c.id, account_id: c.account_id, category_id: c.category_id, date: c.date, description: c.description,
          amount_fx: fromCents(c.amount_fx), exchange_rate: c.exchange_rate, type: c.type as "debit",
          exclude_from_reports: c.exclude_from_reports,
        }));
      res.json({ account_id: accountId, candidates, wholefoods });
    } catch (err) {
      console.error("[amazon-candidates]", err);
      res.status(500).json({ error: "Failed to find Amazon charges" });
    }
  });

  // POST /api/imports/amazon-candidates/tried  Body: { ids: number[] }
  // Marks charges the user deliberately skipped in the review, for a week.
  router.post("/amazon-candidates/tried", async (req, res) => {
    try {
      const { ids } = req.body as { ids?: unknown };
      if (!Array.isArray(ids) || ids.length > MAX_CANDIDATES ||
          ids.some(id => !Number.isSafeInteger(id) || (id as number) <= 0)) {
        return res.status(400).json({ error: `ids must be an array of at most ${MAX_CANDIDATES} transaction ids` });
      }
      const wanted = new Set(ids as number[]);
      const recent = await db.select({ id: transactions.id, uuid: transactions.uuid }).from(transactions)
        .where(gte(transactions.date, shiftDays(localTodayIso(), -CANDIDATE_WINDOW_DAYS)));
      const tried = await readTried();
      const today = localTodayIso();
      // Rebuilt from recent rows only, so entries for old or deleted
      // transactions drop out and the list stays small.
      const next = recent.flatMap(r => wanted.has(r.id) ? [{ uuid: r.uuid, at: today }]
        : tried.has(r.uuid) ? [{ uuid: r.uuid, at: tried.get(r.uuid)! }] : []);
      await setSetting(db, TRIED_KEY, JSON.stringify(next));
      res.json({ ok: true, tried: next.length });
    } catch (err) {
      console.error("[amazon-candidates/tried]", err);
      res.status(500).json({ error: "Failed to save Amazon match state" });
    }
  });

  return router;
}
