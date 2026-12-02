import type {
  AmazonFallbackOrder, AmazonOrder, AmazonTransactionLine, AmazonTransactionsRead, ScrapeTarget,
} from "./types";
import { uncoveredTargets } from "./scrapeWindow";

// Fallback for Amazon charges the order list cannot explain: a shipment
// charged on its own, an order paid partly with a gift card, a digital
// subscription (never in the order list), an order charged weeks after it was
// placed. Amazon's Transactions page lists every card charge with its order
// number, so it pins those down. It is opened only when charges remain
// unmatched after the order list, read newest-first only as far back as the
// oldest remaining charge needs, and an order's details page is opened only
// when the order list did not already give its items.
//
// The matching rules below mirror server/src/lib/amazonTransactions.ts, which
// makes the final match; here they only decide how far to read and which
// details pages are worth opening.

export const TRANSACTIONS_URL = "https://www.amazon.com/cpe/yourpayments/transactions";
export const LINE_MATCH_DAYS = 5; // bank and Amazon dates differ by a day or two, either way
export const PAGING_SLACK_DAYS = 7; // read this far past the oldest remaining charge
export const MAX_TRANSACTIONS_PAGES = 10; // page loads, counting each "next page"
export const MAX_DETAILS_PAGES = 15;

// ── Parsing the Transactions page ───────────────────────────────────────────

const MONTHS: Record<string, string> = {
  jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
  jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
};
// "Nov 29, 2026·Ad free for PrimeVideo" (the merchant may be empty or absent).
const DATE_LINE_RE = /^([A-Za-z]{3,9})\.?\s+(\d{1,2}),\s*(\d{4})\s*(?:[·•|]\s*(.*))?$/;
const ORDER_RE = /^Order\s*(?:#|number|no\.?)\s*:?\s*([0-9A-Za-z][0-9A-Za-z-]{4,63})$/i;
const AMOUNT_RE = /^([+\-−–])?\s*\$\s*(\d{1,3}(?:,\d{3})+|\d+)\.(\d{2})$/;
const STATUS_RE = /^(pending|charged|refunded|declined|failed|authorized|completed|processing|canceled|cancelled)$/i;
// A line naming how the entry was paid ("Prime Visa••••0000", "Amazon Gift Card").
const PAYMENT_RE = /gift\s*card|•|\*{2,}|\bvisa\b|mastercard|\bamex\b|american express|discover|debit|credit|card|bank|checking|points/i;
const GIFT_CARD_RE = /gift\s*card/i;

interface Draft {
  date: string;
  merchant: string | null; // null: the date line carried no "·" separator
  before: string[]; // other lines before the amount (payment method, merchant)
  order_id: string | null;
  amount_cents: number | null;
  sign: string | null;
  status: string;
}

function toIsoDate(month: string, day: string, year: string): string | null {
  const m = MONTHS[month.slice(0, 3).toLowerCase()];
  return m ? `${year}-${m}-${day.padStart(2, "0")}` : null;
}

// Lines of the page's rendered text, newest first as Amazon lists them.
// Entries are anchored on their date line; one without an amount is dropped.
// Tolerant of a missing merchant, a missing status and stray lines.
export function parseTransactionsText(text: string): AmazonTransactionLine[] {
  const out: AmazonTransactionLine[] = [];
  let cur: Draft | null = null;
  const flush = () => {
    if (cur && cur.amount_cents !== null) {
      const payment = cur.before.find(l => PAYMENT_RE.test(l)) ?? cur.before[cur.before.length - 1] ?? "";
      const merchant = cur.merchant ?? cur.before.find(l => l !== payment) ?? "";
      const status = cur.status;
      const negative = cur.sign ? cur.sign !== "+" : !/^refunded$/i.test(status);
      out.push({
        date: cur.date,
        merchant,
        order_id: cur.order_id,
        amount_cents: negative ? -cur.amount_cents : cur.amount_cents,
        status,
        gift_card: GIFT_CARD_RE.test(payment),
      });
    }
    cur = null;
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+/g, " ").trim();
    if (!line) continue;
    const d = line.match(DATE_LINE_RE);
    const iso = d ? toIsoDate(d[1], d[2], d[3]) : null;
    if (d && iso) {
      flush();
      cur = {
        date: iso, merchant: d[4] !== undefined ? d[4].trim() : (/[·•|]/.test(line) ? "" : null),
        before: [], order_id: null, amount_cents: null, sign: null, status: "",
      };
      continue;
    }
    if (!cur) continue;
    const order = line.match(ORDER_RE);
    if (order) { cur.order_id ??= order[1]; continue; }
    const amount = line.match(AMOUNT_RE);
    if (amount && cur.amount_cents === null) {
      cur.amount_cents = Number(amount[2].replace(/,/g, "")) * 100 + Number(amount[3]);
      cur.sign = amount[1] ? (amount[1] === "+" ? "+" : "-") : null;
      continue;
    }
    if (STATUS_RE.test(line) && !cur.status) {
      cur.status = line[0].toUpperCase() + line.slice(1).toLowerCase();
      continue;
    }
    if (cur.amount_cents === null) cur.before.push(line);
  }
  flush();
  return out;
}

// Merges a further read of the page into what was read before: "See more"
// re-renders the earlier lines too, "Next page" replaces them. A line counts
// as many times as the read that shows it most often.
export function mergeLines(
  seen: readonly AmazonTransactionLine[], read: readonly AmazonTransactionLine[],
): AmazonTransactionLine[] {
  const key = (l: AmazonTransactionLine) =>
    [l.date, l.order_id ?? "", l.amount_cents, l.status, l.gift_card ? 1 : 0, l.merchant].join("|");
  const counts = new Map<string, number>();
  for (const l of seen) counts.set(key(l), (counts.get(key(l)) ?? 0) + 1);
  const out = [...seen];
  const inRead = new Map<string, number>();
  for (const l of read) {
    const k = key(l);
    const n = (inRead.get(k) ?? 0) + 1;
    inRead.set(k, n);
    if (n > (counts.get(k) ?? 0)) out.push(l);
  }
  return out;
}

// ── Parsing an order's details page ─────────────────────────────────────────

export interface OrderDetails {
  order_id: string | null;
  subtotal_cents: number | null; // "Item(s) Subtotal"
  grand_total_cents: number | null; // "Grand Total"
  shipments: { heading: string; items: { title: string; price_cents: number }[] }[];
}

const DETAILS_ORDER_ID_RE = /Order\s*#\s*([0-9A-Z]{3}-\d{7}-\d{7})/;
const PRICE_IN_LINE_RE = /\$\s*(\d{1,3}(?:,\d{3})+|\d+)\.(\d{2})/;
// Headings Amazon puts above each shipment's items.
const SHIPMENT_RE = /^(arriving|delivered|shipped|out for delivery|not yet shipped|preparing for shipment|now arriving|expected|running late|delayed|refunded|returned|return complete|cancell?ed)\b/i;
const SOLD_BY_RE = /^Sold by:/i;
// The order part of the page is over once recommendations begin.
const END_RE = /^(pick up where you left off|sponsored|customers who|recommended|your browsing history|related to items you)/i;
const NOT_A_TITLE_RE = /^(return or replace items|buy it again|track package|get product support|write a product review|share gift receipt|leave seller feedback|view your item|your package)\b/i;

const priceCents = (line: string): number | null => {
  const m = line.match(PRICE_IN_LINE_RE);
  return m ? Number(m[1].replace(/,/g, "")) * 100 + Number(m[2]) : null;
};

// The amount on a label's line ("Grand Total: $52.93") or the next line.
function labelledAmount(lines: readonly string[], label: RegExp): number | null {
  const i = lines.findIndex(l => label.test(l));
  if (i < 0) return null;
  return priceCents(lines[i]) ?? (lines[i + 1] !== undefined && /^\$/.test(lines[i + 1]) ? priceCents(lines[i + 1]) : null);
}

// An item is a title followed by "Sold by: …" and then its price. Quantity
// shows as a bare number above the title; the price is per unit.
export function parseOrderDetailsText(text: string): OrderDetails {
  const lines = text.split(/\r?\n/).map(l => l.replace(/\s+/g, " ").trim()).filter(Boolean);
  const shipments: OrderDetails["shipments"] = [];
  let pending: { title: string; quantity: number } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (END_RE.test(line)) break;
    if (SHIPMENT_RE.test(line)) {
      shipments.push({ heading: line, items: [] });
      pending = null;
      continue;
    }
    if (SOLD_BY_RE.test(line)) {
      const title = lines[i - 1];
      if (!title || SHIPMENT_RE.test(title) || NOT_A_TITLE_RE.test(title) || priceCents(title) !== null) continue;
      const qty = Number(lines[i - 2]);
      pending = { title, quantity: Number.isInteger(qty) && qty > 1 && qty < 100 ? qty : 1 };
      continue;
    }
    if (pending && /^\$/.test(line)) {
      const cents = priceCents(line);
      if (cents === null) continue;
      if (shipments.length === 0) shipments.push({ heading: "", items: [] });
      shipments[shipments.length - 1].items.push({ title: pending.title, price_cents: cents * pending.quantity });
      pending = null;
    }
  }
  return {
    order_id: text.match(DETAILS_ORDER_ID_RE)?.[1] ?? null,
    subtotal_cents: labelledAmount(lines, /^Item\(s\) Subtotal/i),
    grand_total_cents: labelledAmount(lines, /^Grand Total/i) ?? labelledAmount(lines, /^Order Total/i),
    shipments: shipments.filter(s => s.items.length > 0),
  };
}

// ── Matching charges to lines ───────────────────────────────────────────────

export interface ChargeRef {
  date: string; // YYYY-MM-DD
  amountCents: number; // positive
  credit: boolean;
}

const dayDiff = (a: string, b: string) =>
  Math.abs(Date.parse(a + "T00:00:00Z") - Date.parse(b + "T00:00:00Z")) / 86_400_000;
const shiftIso = (iso: string, days: number) =>
  new Date(Date.parse(iso + "T00:00:00Z") + days * 86_400_000).toISOString().slice(0, 10);

// A line can be a charge's: same amount, paid by card (a gift card balance
// never reaches the bank), a charge for a debit and a refund for a credit,
// within ±5 days.
export function lineFits(line: AmazonTransactionLine, charge: ChargeRef): boolean {
  if (line.gift_card || Math.abs(line.amount_cents) !== charge.amountCents) return false;
  if (charge.credit ? line.amount_cents <= 0 : line.amount_cents >= 0 || /^refunded$/i.test(line.status)) return false;
  return dayDiff(line.date, charge.date) <= LINE_MATCH_DAYS;
}

// Charge index -> line index. Each line serves one charge; the closest dates
// pair first (ties: older charge, then the earlier charge and line).
export function matchChargesToLines(
  charges: readonly ChargeRef[], lines: readonly AmazonTransactionLine[],
): Map<number, number> {
  const pairs: { c: number; l: number; days: number }[] = [];
  charges.forEach((charge, c) => lines.forEach((line, l) => {
    if (lineFits(line, charge)) pairs.push({ c, l, days: dayDiff(line.date, charge.date) });
  }));
  pairs.sort((a, b) => a.days - b.days || charges[a.c].date.localeCompare(charges[b.c].date) || a.c - b.c || a.l - b.l);
  const out = new Map<number, number>();
  const usedLines = new Set<number>();
  for (const p of pairs) {
    if (out.has(p.c) || usedLines.has(p.l)) continue;
    out.set(p.c, p.l);
    usedLines.add(p.l);
  }
  return out;
}

// Stop reading once every charge has its line, or the oldest line read is
// more than a week older than the oldest charge still without one.
export function transactionsPagingDone(
  charges: readonly ChargeRef[], lines: readonly AmazonTransactionLine[],
): boolean {
  const found = matchChargesToLines(charges, lines);
  const remaining = charges.filter((_, i) => !found.has(i));
  if (remaining.length === 0) return true;
  if (lines.length === 0) return false;
  const oldestLine = lines.reduce((m, l) => (l.date < m ? l.date : m), lines[0].date);
  const oldestCharge = remaining.reduce((m, c) => (c.date < m ? c.date : m), remaining[0].date);
  return oldestLine < shiftIso(oldestCharge, -PAGING_SLACK_DAYS);
}

// Amazon's own retail descriptors; anything else ("Ad free for PrimeVideo",
// "Audible", "Kindle Unlimited") is a digital or subscription charge whose
// merchant text says what it was.
const RETAIL_MERCHANT_RE = /^(?:(?:amazon|amzn)(?:\.com)?(?:\s+(?:mktp|mktplace|marketplace|mkt|us|pmts|payments|services|retail|fresh|com))*\.?|whole\s*foods(?:\s+market)?)?$/i;

export function isDigitalLine(line: Pick<AmazonTransactionLine, "order_id" | "merchant">): boolean {
  return /^D01-/i.test(line.order_id ?? "") || !RETAIL_MERCHANT_RE.test(line.merchant.trim());
}

// ── The fallback run ────────────────────────────────────────────────────────

// The scrape window as the fallback drives it. Each call is one page load or
// one click, paced by the implementation.
export interface TransactionsPage {
  // Loads the Transactions page; its rendered text once the list shows, or
  // null if it never does.
  open(): Promise<string | null>;
  // Clicks the page's next-page / see-more control; the text after the list
  // changed, or null when there is no such control.
  next(): Promise<string | null>;
  // Loads one order's details page; its rendered text, or null.
  orderDetails(orderId: string): Promise<string | null>;
}

export interface FallbackLimits {
  maxPages: number;
  maxDetails: number;
}

const toCharge = (t: ScrapeTarget): ChargeRef => ({
  date: t.date, amountCents: Math.round(t.amount_usd * 100), credit: !!t.credit,
});

const isCardCharge = (l: AmazonTransactionLine) => !l.gift_card && l.amount_cents < 0 && !/^refunded$/i.test(l.status);

// Runs the fallback for the Amazon charges the order list leaves unmatched.
// `read` is null when there are none: the page is never opened. `unfound`
// are the charges no Transactions line explains (or all of them when the
// page could not be read).
export async function readTransactionsFallback(
  page: TransactionsPage,
  targets: readonly ScrapeTarget[],
  orders: readonly AmazonOrder[],
  limits: FallbackLimits = { maxPages: MAX_TRANSACTIONS_PAGES, maxDetails: MAX_DETAILS_PAGES },
): Promise<{ read: AmazonTransactionsRead | null; unfound: ScrapeTarget[] }> {
  const remaining = uncoveredTargets(targets.filter(t => !t.whole_foods), orders);
  if (remaining.length === 0) return { read: null, unfound: [] };
  const charges = remaining.map(toCharge);

  let loads = 0;
  const first = await page.open();
  loads += 1;
  if (first === null) {
    return { read: { readable: false, lines: [], orders: [], page_loads: loads }, unfound: remaining };
  }
  let lines = parseTransactionsText(first);
  while (!transactionsPagingDone(charges, lines) && loads < limits.maxPages) {
    const more = await page.next();
    if (more === null) break;
    loads += 1;
    const merged = mergeLines(lines, parseTransactionsText(more));
    if (merged.length === lines.length) break; // the click brought nothing new
    lines = merged;
  }

  const found = matchChargesToLines(charges, lines);
  const known = new Map(orders.filter(o => o.amazon_order_id).map(o => [o.amazon_order_id as string, o]));
  const out = new Map<string, AmazonFallbackOrder>();
  for (const l of lines) {
    const o = l.order_id ? known.get(l.order_id) : undefined;
    if (o && !out.has(o.amazon_order_id as string)) {
      out.set(o.amazon_order_id as string, {
        order_id: o.amazon_order_id as string, items: o.items, ...(o.whole_foods ? { whole_foods: true } : {}),
      });
    }
  }

  // Details pages: an order the list did not read, or one charged in several
  // parts whose shipments tell which items each part paid for.
  const wanted: string[] = [];
  for (const li of found.values()) {
    const line = lines[li];
    const id = line.order_id;
    if (!id || isDigitalLine(line) || wanted.includes(id)) continue;
    const o = known.get(id);
    const charged = lines.filter(x => x.order_id === id && isCardCharge(x)).length;
    if (!o || (Math.round(o.amount_usd * 100) !== Math.abs(line.amount_cents) && charged > 1)) wanted.push(id);
  }
  for (const id of wanted.slice(0, limits.maxDetails)) {
    const text = await page.orderDetails(id);
    loads += 1;
    if (text === null) continue;
    const details = parseOrderDetailsText(text);
    if (details.order_id && details.order_id !== id) continue; // landed on another order
    const items = details.shipments.flatMap(s => s.items);
    if (items.length === 0) continue;
    const o = known.get(id);
    out.set(id, {
      order_id: id,
      items: items.map(i => i.title),
      ...(o?.whole_foods ? { whole_foods: true } : {}),
      shipments: details.shipments.map(s => ({ items: s.items })),
      ...(details.subtotal_cents !== null ? { subtotal_cents: details.subtotal_cents } : {}),
      ...(details.grand_total_cents !== null ? { grand_total_cents: details.grand_total_cents } : {}),
    });
  }

  return {
    read: { readable: true, lines, orders: [...out.values()], page_loads: loads },
    unfound: remaining.filter((_, i) => !found.has(i)),
  };
}

// ── In-page readers ─────────────────────────────────────────────────────────
// Injected via executeJavaScript as `(${fn.toString()})()`, so like
// extract.ts they MUST stay self-contained: no imports, no outer bindings.

// The page's rendered text.
export const readPageTextInPage = (): string =>
  document.body ? ((document.body as HTMLElement).innerText ?? document.body.textContent ?? "") : "";

// Clicks the Transactions page's next-page / see-more control, found by its
// text since the markup is not stable. False when there is none (or it is
// disabled).
export const clickNextInPage = (): boolean => {
  // In order of preference; the last match of a pattern is taken, since the
  // list's own control sits below it.
  const PATTERNS = [/^next page\s*[›>»]?$/i, /^next\s*[›>»]?$/i, /^(see|show|load|view) more$/i];
  const textOf = (el: Element): string =>
    ((el as HTMLElement).innerText || el.textContent || (el as HTMLInputElement).value || "").trim();
  const candidates = Array.from(document.querySelectorAll("a, button, [role='button'], input[type='submit'], span"));
  let hit: Element | undefined;
  for (const re of PATTERNS) {
    hit = candidates.filter(el => re.test(textOf(el))).pop();
    if (hit) break;
  }
  if (!hit) return false;
  const control = (hit.closest("a, button, [role='button']") as HTMLElement | null) ??
    (hit.closest(".a-button")?.querySelector("input") as HTMLElement | null) ?? (hit as HTMLElement);
  if (control.getAttribute("aria-disabled") === "true" || (control as HTMLButtonElement).disabled ||
      control.closest(".a-disabled, .a-button-disabled")) return false;
  control.click();
  return true;
};

export function pageTextScript(): string {
  return `(${readPageTextInPage.toString()})()`;
}

export function clickNextScript(): string {
  return `(${clickNextInPage.toString()})()`;
}

// "signin" when Amazon asks to sign in (again), "ready" once the list shows a
// line with an amount, else null (still loading).
export function transactionsReadyScript(): string {
  return `(() => {
    if (location.pathname.startsWith("/ap/")) return "signin";
    const t = document.body ? (document.body.innerText || "") : "";
    return /[A-Z][a-z]{2,8}\\.? \\d{1,2}, \\d{4}/.test(t) && /[+\\-\\u2212]?\\$\\d[\\d,]*\\.\\d{2}/.test(t) ? "ready" : null;
  })()`;
}

// Ready once the order's summary or items show (or it turned out to be a
// Whole Foods order page).
export function orderDetailsReadyScript(): string {
  return `(() => {
    if (location.pathname.startsWith("/ap/")) return "signin";
    const t = document.body ? (document.body.innerText || "") : "";
    return /Grand Total|Sold by:|Items in your order/i.test(t) ? "ready" : null;
  })()`;
}

const ORDER_ID_RE = /^[0-9A-Za-z-]{1,64}$/;

export function orderDetailsUrl(orderId: string): string | null {
  return ORDER_ID_RE.test(orderId)
    ? `https://www.amazon.com/gp/your-account/order-details?orderID=${encodeURIComponent(orderId)}`
    : null;
}
