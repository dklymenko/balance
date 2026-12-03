// Whole Foods orders bought through Amazon: parse the order-details page
// text the desktop scraper reads, propose a split of the matching bank charge
// by category, and find that charge. Pure functions only; the routes in
// routes/imports.ts do the I/O.

export interface WholeFoodsItem {
  title: string;
  priceCents: number;   // price after promotions, as the receipt lists it
  quantity: number;     // count, or weight for items sold by weight
  unit: string;         // "each", "lb", "oz", ...
  promoCents: number;   // promotions already taken off priceCents
}

export interface ParsedWholeFoodsOrder {
  orderId?: string;
  date: string | null;  // YYYY-MM-DD from "Purchased on …"
  items: WholeFoodsItem[];
  bagCount: number;     // the "Bag Fee" line's quantity (listed at $0.00, charged per bag)
  // False when the page still shows "View all items" (only the first items
  // are listed), so the scraper knows it has to expand the list.
  complete: boolean;
}

const MONTHS: Record<string, string> = {
  january: "01", february: "02", march: "03", april: "04", may: "05", june: "06",
  july: "07", august: "08", september: "09", october: "10", november: "11", december: "12",
};

// "B000P6X5A6-0" or "_ASINLESS_175293089541001:-17"
const ITEM_ID_RE = /^(?:[A-Z0-9]{10}|_ASINLESS_\S*?:?)-(\d+)$/;
const PRICE_RE = /^-?\$([\d,]+\.\d{2})$/;
const QTY_RE = /^Qty:\s*([\d.,]+)\s*([a-z]+)?\s*@\s*\$[\d.,]+\s*(?:each|\/\s*([a-z]+))?/i;
const TARE_RE = /^Tare Weight:/i;
const PROMO_RE = /^\$([\d,]+\.\d{2})\s+promotions? applied$/i;
const DATE_RE = /Purchased on\s+(?:[A-Za-z]+,\s+)?([A-Za-z]+)\s+(\d{1,2}),\s+(\d{4})/;
const ORDER_ID_RE = /\b(\d{3}-\d{7}-\d{7})\b/;
const BAG_FEE_RE = /^bag fee$/i;

const toCents = (s: string) => Math.round(Number(s.replace(/,/g, "")) * 100);

export function parseWholeFoodsOrder(text: string): ParsedWholeFoodsOrder {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  // The page used to put a product-ID line ("B07FXQ6MH1-0") before each
  // item; the current page doesn't, and an item is just its title, price
  // and "Qty:" lines. Without IDs, a title line after a priced item (or
  // before any) starts the next item; header lines never get a price and
  // are dropped.
  const hasIds = lines.some(l => ITEM_ID_RE.test(l));
  const dm = text.match(DATE_RE);
  const month = dm ? MONTHS[dm[1].toLowerCase()] : undefined;
  const date = dm && month ? `${dm[3]}-${month}-${dm[2].padStart(2, "0")}` : null;
  const orderId = text.match(ORDER_ID_RE)?.[1];

  const items: WholeFoodsItem[] = [];
  let bagCount = 0;
  let expandable = false;
  let collapsible = false;
  let current: (Partial<WholeFoodsItem> & { title?: string }) | null = null;
  const indices: number[] = [];

  const flush = () => {
    if (current?.title && current.priceCents != null) {
      const item: WholeFoodsItem = {
        title: current.title,
        priceCents: current.priceCents,
        quantity: current.quantity ?? 1,
        unit: current.unit ?? "each",
        promoCents: current.promoCents ?? 0,
      };
      // Bag Fee is listed at $0.00 but each bag is charged; a priced bag
      // line is already in the item total, so it stays an ordinary item.
      if (BAG_FEE_RE.test(item.title) && item.priceCents === 0) bagCount += Math.round(item.quantity);
      else items.push(item);
    }
    current = null;
  };

  for (const line of lines) {
    if (/^view all items$/i.test(line)) { expandable = true; flush(); continue; }
    if (/^collapse$/i.test(line)) { collapsible = true; flush(); continue; }
    const id = line.match(ITEM_ID_RE);
    if (id) {
      flush();
      indices.push(Number(id[1]));
      current = {};
      continue;
    }
    const price = line.match(PRICE_RE);
    const qtyLine = QTY_RE.test(line) || TARE_RE.test(line) || PROMO_RE.test(line);
    if (!hasIds && !price && !qtyLine) {
      // A text line before this item's price replaces the title: header
      // lines ("Items in your order") come right before the first item.
      if (current && current.priceCents == null) current.title = line;
      else { flush(); current = { title: line }; }
      continue;
    }
    if (!current) continue;
    if (price && current.title && current.priceCents == null) { current.priceCents = toCents(price[1]); continue; }
    const qty = line.match(QTY_RE);
    if (qty) {
      current.quantity = Number(qty[1].replace(/,/g, ""));
      current.unit = qty[2] ? qty[2].toLowerCase() : (qty[3]?.toLowerCase() ?? "each");
      continue;
    }
    if (TARE_RE.test(line)) continue;
    const promo = line.match(PROMO_RE);
    if (promo) { current.promoCents = (current.promoCents ?? 0) + toCents(promo[1]); continue; }
    if (!current.title) current.title = line;
  }
  flush();

  const contiguous = indices.every((n, i) => n === i);
  return {
    ...(orderId ? { orderId } : {}),
    date,
    items,
    bagCount,
    complete: hasIds
      ? !expandable && contiguous && (collapsible || indices.length > 0)
      : !expandable && items.length + bagCount > 0,
  };
}

// ── Allocation ───────────────────────────────────────────────────────────────

export interface SplitProposalPart {
  categoryId: number | null;  // null: the "Uncategorized" part the user must assign
  amountCents: number;
  subtotalCents: number;      // receipt prices of the part's items
  itemCount: number;
}

export interface SplitProposal {
  parts: SplitProposalPart[];
  itemsCents: number;
  bagFeeCents: number;
  taxCents: number;           // everything left after items and bag fee
  // "taxed": tax went to taxed categories only; "all": spread across every
  // part (no taxed part, or an implausible rate); "none": nothing to spread.
  taxSpread: "taxed" | "all" | "none";
}

export interface ProposeInput {
  items: readonly Pick<WholeFoodsItem, "title" | "priceCents">[];
  totalCents: number;
  bagCount?: number;
  bagFeeCents?: number;
  categorize: (itemTitle: string, index: number) => number | null;
  taxedCategoryIds: ReadonlySet<number> | readonly number[];
}

export const MAX_PLAUSIBLE_TAX_RATE = 0.2;

// Largest-remainder rounding of real-valued shares to integers summing to total.
function roundToTotal(raw: number[], total: number): number[] {
  const floors = raw.map(Math.floor);
  let left = total - floors.reduce((a, b) => a + b, 0);
  const order = raw.map((v, i) => ({ i, frac: v - Math.floor(v) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (let k = 0; left > 0 && order.length > 0; k = (k + 1) % order.length, left--) floors[order[k].i] += 1;
  return floors;
}

// Shares of `amount` proportional to `weights` (equal when they sum to 0).
function shares(amount: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  return weights.map(w => (sum > 0 ? (amount * w) / sum : amount / weights.length));
}

export function proposeWholeFoodsSplit(input: ProposeInput): SplitProposal {
  const { items, totalCents, bagCount = 0, bagFeeCents = 10, categorize } = input;
  const taxed = new Set(input.taxedCategoryIds);

  const groups = new Map<number | null, { subtotal: number; count: number }>();
  items.forEach((item, i) => {
    const key = categorize(item.title, i);
    const g = groups.get(key) ?? { subtotal: 0, count: 0 };
    g.subtotal += item.priceCents;
    g.count += 1;
    groups.set(key, g);
  });
  // Uncategorized last, the rest by size so the biggest part leads.
  const keys = [...groups.keys()].sort((a, b) =>
    (a === null ? 1 : 0) - (b === null ? 1 : 0) || groups.get(b)!.subtotal - groups.get(a)!.subtotal);
  const subtotals = keys.map(k => groups.get(k)!.subtotal);
  const itemsCents = subtotals.reduce((a, b) => a + b, 0);

  const bag = bagCount * bagFeeCents;
  const tax = totalCents - itemsCents - bag;
  const isTaxed = keys.map(k => k !== null && taxed.has(k));
  const taxedSubtotal = subtotals.reduce((a, s, i) => a + (isTaxed[i] ? s : 0), 0);
  let taxSpread: SplitProposal["taxSpread"] = tax === 0 ? "none" : "all";
  if (tax > 0 && taxedSubtotal > 0 && tax / taxedSubtotal <= MAX_PLAUSIBLE_TAX_RATE) taxSpread = "taxed";

  const bagShares = keys.length ? shares(bag, subtotals) : [];
  const taxShares = taxSpread === "taxed"
    ? shares(tax, subtotals.map((s, i) => (isTaxed[i] ? s : 0)))
    : keys.length ? shares(tax, subtotals) : [];
  const amounts = roundToTotal(subtotals.map((s, i) => s + bagShares[i] + taxShares[i]), totalCents);

  const parts = keys
    .map((k, i) => ({ categoryId: k, amountCents: amounts[i], subtotalCents: subtotals[i], itemCount: groups.get(k)!.count }))
    .filter(p => p.amountCents !== 0);
  return { parts, itemsCents, bagFeeCents: bag, taxCents: tax, taxSpread };
}

// ── Matching ─────────────────────────────────────────────────────────────────

export const WHOLE_FOODS_RE = /whole\s*foods|wholefds|\bwfm\b/i;
export const WHOLE_FOODS_MATCH_DAYS = 3;

export interface WholeFoodsOrderRef {
  orderId: string;
  date: string;          // YYYY-MM-DD
  totalCents: number;
}

export interface ChargeRef {
  id: number;
  date: string;
  description: string;
  amountCents: number;   // positive
  type: string;
  pending: boolean;
  split: boolean;
  // A charge the bank labels Amazon that no Amazon order or Transactions
  // line explains: it may be a Whole Foods purchase, so it is tried here too.
  crossLabelled?: boolean;
}

// A pending charge counts too: matching needs the exact order total, and an
// in-store Whole Foods amount does not change when the charge posts.
export function isWholeFoodsCharge(c: Pick<ChargeRef, "description" | "type" | "split" | "crossLabelled">): boolean {
  return c.type === "debit" && !c.split && (!!c.crossLabelled || WHOLE_FOODS_RE.test(c.description));
}

function dayDiff(a: string, b: string): number {
  return Math.abs(Date.parse(a + "T00:00:00Z") - Date.parse(b + "T00:00:00Z")) / 86_400_000;
}

// One charge per order and one order per charge: equal amount, dates within
// ±3 days, the closest date first (ties: older order, lower charge id).
export function matchWholeFoodsOrders<O extends WholeFoodsOrderRef, C extends ChargeRef>(
  orders: readonly O[], charges: readonly C[],
): { order: O; charge: C }[] {
  const pairs: { order: O; charge: C; days: number }[] = [];
  for (const order of orders) {
    for (const charge of charges) {
      if (!isWholeFoodsCharge(charge) || charge.amountCents !== order.totalCents) continue;
      const days = dayDiff(order.date, charge.date);
      if (days <= WHOLE_FOODS_MATCH_DAYS) pairs.push({ order, charge, days });
    }
  }
  pairs.sort((a, b) => a.days - b.days || a.order.date.localeCompare(b.order.date) ||
    a.order.orderId.localeCompare(b.order.orderId) || a.charge.id - b.charge.id);
  const usedOrders = new Set<string>();
  const usedCharges = new Set<number>();
  const out: { order: O; charge: C }[] = [];
  for (const p of pairs) {
    if (usedOrders.has(p.order.orderId) || usedCharges.has(p.charge.id)) continue;
    usedOrders.add(p.order.orderId);
    usedCharges.add(p.charge.id);
    out.push({ order: p.order, charge: p.charge });
  }
  return out;
}
