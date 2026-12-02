// Amazon's Transactions page (Your Payments > Transactions) as a fallback for
// charges the order list cannot explain: a shipment charged on its own, an
// order paid partly with a gift card, a digital subscription that never shows
// in the order list, an order charged weeks after it was placed. The desktop
// scraper reads the page only when such charges remain and posts its lines,
// plus the items of the orders they point to, with the order list. Pure
// functions only; routes/imports.ts does the I/O.
//
// desktop/src/amazonTransactions.ts mirrors the matching rules to decide how
// far to read the page and which order details pages to open.

export interface TransactionLine {
  date: string;          // YYYY-MM-DD, as Amazon dates the line
  merchant: string;      // "AMZN Mktp US", "Ad free for PrimeVideo", or ""
  order_id: string | null;
  amount_cents: number;  // negative: a charge; positive: a refund
  status: string;        // "Charged", "Pending", "Refunded", ...
  gift_card: boolean;    // paid from the gift card balance, never a bank charge
}

export interface FallbackOrder {
  order_id: string;
  items: string[];
  whole_foods?: boolean;
  // From the order's details page: items grouped by shipment, and the totals
  // that turn a shipment's item prices into the amount charged for it.
  shipments?: { items: { title: string; price_cents: number }[] }[];
  subtotal_cents?: number;
  grand_total_cents?: number;
}

export interface ChargeRef {
  date: string;          // YYYY-MM-DD
  amountCents: number;   // positive
  credit: boolean;       // a refund on the bank side
}

// Bank and Amazon dates differ by a day or two, in either direction.
export const LINE_MATCH_DAYS = 5;

function dayDiff(a: string, b: string): number {
  return Math.abs(Date.parse(a + "T00:00:00Z") - Date.parse(b + "T00:00:00Z")) / 86_400_000;
}

// A line can be a charge's: same amount, paid by card (a gift card balance
// never reaches the bank), a charge for a debit and a refund for a credit,
// within ±5 days. Pending lines and pending bank rows count.
export function lineFits(line: TransactionLine, charge: ChargeRef): boolean {
  if (line.gift_card || Math.abs(line.amount_cents) !== charge.amountCents) return false;
  if (charge.credit ? line.amount_cents <= 0 : line.amount_cents >= 0 || /^refunded$/i.test(line.status)) return false;
  return dayDiff(line.date, charge.date) <= LINE_MATCH_DAYS;
}

// Charge index -> line index. Each line serves one charge; the closest dates
// pair first (ties: older charge, then the earlier charge and line).
export function matchChargesToLines(
  charges: readonly ChargeRef[], lines: readonly TransactionLine[],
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

// Amazon's own retail descriptors; anything else ("Ad free for PrimeVideo",
// "Audible", "Kindle Unlimited") is a digital or subscription charge whose
// merchant text says what it was.
const RETAIL_MERCHANT_RE = /^(?:(?:amazon|amzn)(?:\.com)?(?:\s+(?:mktp|mktplace|marketplace|mkt|us|pmts|payments|services|retail|fresh|com))*\.?|whole\s*foods(?:\s+market)?)?$/i;

export function isDigitalLine(line: Pick<TransactionLine, "order_id" | "merchant">): boolean {
  return /^D01-/i.test(line.order_id ?? "") || !RETAIL_MERCHANT_RE.test(line.merchant.trim());
}

// "Ad free for PrimeVideo" -> "Prime Video ad-free"; other merchants as shown.
export function digitalSummary(merchant: string): string {
  const m = merchant.replace(/\s+/g, " ").trim();
  if (/prime\s*video/i.test(m) && /ad[\s-]*free/i.test(m)) return "Prime Video ad-free";
  return m || "Amazon digital purchase";
}

const MAX_SHIPMENTS_FOR_ATTRIBUTION = 10;

// The items a charge paid for. An order charged in parts is charged per
// shipment: the shipments whose item prices, scaled by Grand Total / Item(s)
// Subtotal (tax and shipping), round to the charge (±1¢). Only an unambiguous
// choice counts; otherwise, or without shipment details, all of the order's
// items.
export function itemsForCharge(order: FallbackOrder, chargeCents: number): string[] {
  const { shipments, subtotal_cents: subtotal, grand_total_cents: grand } = order;
  if (!shipments || shipments.length < 2 || shipments.length > MAX_SHIPMENTS_FOR_ATTRIBUTION ||
      !subtotal || !grand || chargeCents === grand) return order.items;
  const sums = shipments.map(s => s.items.reduce((a, i) => a + i.price_cents, 0));
  const fits: number[] = [];
  for (let mask = 1; mask < (1 << shipments.length) - 1; mask++) {
    let sum = 0;
    sums.forEach((s, i) => { if (mask & (1 << i)) sum += s; });
    if (Math.abs(Math.round(sum * grand / subtotal) - chargeCents) <= 1) fits.push(mask);
  }
  if (fits.length !== 1) return order.items;
  return shipments.flatMap((s, i) => (fits[0] & (1 << i) ? s.items.map(it => it.title) : []));
}

export interface LineMatch {
  line: TransactionLine;
  items: string[];
  // Set when the summary is not built from the items: a digital charge's
  // merchant text, or an order whose items are unknown.
  summary?: string;
}

// What a matched line says about its charge, or null when it says nothing
// (a retail line without an order number).
export function describeLine(
  line: TransactionLine, chargeCents: number, orders: ReadonlyMap<string, FallbackOrder>,
): LineMatch | null {
  if (isDigitalLine(line)) return { line, items: [], summary: digitalSummary(line.merchant) };
  if (!line.order_id) return null;
  const order = orders.get(line.order_id);
  const items = order ? itemsForCharge(order, chargeCents) : [];
  if (items.length > 0) return { line, items };
  return { line, items: [], summary: order?.whole_foods ? "Whole Foods Market order" : `Amazon order ${line.order_id}` };
}
