// Client side of Whole Foods order splits (server: routes/wholeFoods.ts).
// The server parses and keeps the scraped orders, matches them to charges
// and computes the parts; the client only shows the proposal and saves what
// the user confirmed through PATCH /api/transactions/:id: an order in one
// category as a plain categorized charge named after its items, one split
// by item category with { splits }.

import type { Prediction } from "@/lib/categorization";

export interface WholeFoodsItem {
  title: string;
  priceCents: number;
  quantity: number;
  unit: string;
  promoCents: number;
}

export interface WholeFoodsOrder {
  order_id: string;
  order_date: string;
  total_cents: number;
  items: WholeFoodsItem[];
  bag_count: number;
}

export interface WholeFoodsCharge {
  id: number;
  account_id: number;
  category_id: number | null;
  date: string;
  description: string;
  amount_fx: number; // dollars
  exchange_rate: number;
  type: "debit" | "credit";
  exclude_from_reports: boolean;
}

export interface WholeFoodsMatch {
  order: WholeFoodsOrder;
  transaction: WholeFoodsCharge;
}

export interface ProposalPart {
  categoryId: number | null;
  amountCents: number;
  subtotalCents: number;
  itemCount: number;
}

export interface Proposal {
  parts: ProposalPart[];
  itemsCents: number;
  bagFeeCents: number;
  taxCents: number;
  taxSpread: "taxed" | "all" | "none";
  unknown_tax_category_ids: number[];
}

async function postJson<T>(url: string, body: unknown, method = "POST"): Promise<T> {
  const res = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) {
    const err = await res.json().catch(() => ({})) as { error?: string };
    throw new Error(err.error ?? res.statusText);
  }
  return res.json() as Promise<T>;
}

export interface ScrapedWholeFoodsOrder {
  amazon_order_id: string;
  order_date: string;
  amount_usd: number;
  text: string;
}

// `chargeIds`: Amazon-labelled charges no Amazon order explains, tried as
// Whole Foods charges too.
export function matchWholeFoods(orders: ScrapedWholeFoodsOrder[], chargeIds: number[] = []) {
  return postJson<{ matches: WholeFoodsMatch[]; unmatched_orders: number; incomplete_orders: number }>(
    "/api/imports/wholefoods/match", chargeIds.length > 0 ? { orders, charge_ids: chargeIds } : { orders });
}

export function proposeSplit(order: WholeFoodsOrder, categoryIds: (number | null)[]) {
  return postJson<Proposal>("/api/imports/wholefoods/propose", {
    items: order.items.map((it, i) => ({ title: it.title, price_cents: it.priceCents, category_id: categoryIds[i] ?? null })),
    bag_count: order.bag_count,
    total_cents: order.total_cents,
  });
}

export function saveTaxedCategories(taxed: Record<number, boolean>) {
  return postJson<{ taxed: Record<string, boolean> }>("/api/imports/wholefoods/tax", { taxed }, "PUT");
}

// Forgets the orders whose charge the user saved (split or not), so a later
// scrape of the same order is not offered again.
export function forgetOrders(orderIds: string[]) {
  return postJson<{ ok: boolean }>("/api/imports/wholefoods/done", { order_ids: orderIds });
}

// The PATCH body that saves a confirmed proposal: two or more parts become
// a split; a single part is just the category. Either way the row is
// reviewed. Amount, date, account and type stay as the bank sent them.
export function splitPatchBody(tx: WholeFoodsCharge, parts: ProposalPart[]) {
  const base = {
    account_id: tx.account_id, date: tx.date, description: tx.description, amount_fx: tx.amount_fx,
    exchange_rate: tx.exchange_rate, type: tx.type, exclude_from_reports: tx.exclude_from_reports, needs_review: false,
  };
  if (parts.length === 1) return { ...base, category_id: parts[0].categoryId };
  return {
    ...base,
    category_id: null,
    splits: parts.map(p => ({ category_id: p.categoryId, amount: p.amountCents / 100 })),
  };
}

// Longest item title kept in a description; the rest becomes "…".
const MAX_DESCRIPTION_TITLE = 80;

// The description of an order saved in one category, named after its items
// in receipt order: "Whole Foods: Bananas, Sourdough Loaf and 11 more".
export function wholeFoodsDescription(items: Pick<WholeFoodsItem, "title">[]): string {
  const short = (s: string) => {
    const t = s.trim();
    return t.length > MAX_DESCRIPTION_TITLE ? t.slice(0, MAX_DESCRIPTION_TITLE).trimEnd() + "…" : t;
  };
  const titles = items.map(it => short(it.title)).filter(Boolean);
  if (titles.length === 0) return "Whole Foods Market";
  if (titles.length === 1) return `Whole Foods: ${titles[0]}`;
  if (titles.length === 2) return `Whole Foods: ${titles[0]} and ${titles[1]}`;
  return `Whole Foods: ${titles[0]}, ${titles[1]} and ${titles.length - 2} more`;
}

// The PATCH body that saves an order in one category: no split, just the
// category and the item description, reviewed. Amount, date, account and
// type stay as the bank sent them.
export function oneCategoryPatchBody(tx: WholeFoodsCharge, categoryId: number, items: Pick<WholeFoodsItem, "title">[]) {
  return {
    account_id: tx.account_id, category_id: categoryId, date: tx.date, description: wholeFoodsDescription(items),
    amount_fx: tx.amount_fx, exchange_rate: tx.exchange_rate, type: tx.type, exclude_from_reports: tx.exclude_from_reports,
    needs_review: false,
  };
}

// The order's one category from its items' predictions, weighted by price:
// `agreed` is the category confident predictions give more than half the
// items' amount, else null. `suggestions`: up to three categories, ranked by
// the amount confident predictions and the alternatives give them. `fits`
// keeps only categories valid for the charge.
export function guessOrderCategory(
  items: Pick<WholeFoodsItem, "priceCents">[], predictions: (Prediction | null | undefined)[], fits: (id: number) => boolean,
): { agreed: number | null; suggestions: number[] } {
  const prices = items.map(it => Math.max(it.priceCents, 0));
  const total = prices.reduce((a, b) => a + b, 0);
  // An order of free items counts each item once.
  const weight = (i: number) => (total > 0 ? prices[i] : 1);
  const whole = total > 0 ? total : items.length;
  const confident = new Map<number, number>();
  const ranked = new Map<number, number>();
  const add = (m: Map<number, number>, id: number, w: number) => m.set(id, (m.get(id) ?? 0) + w);
  items.forEach((_, i) => {
    const p = predictions[i];
    if (!p) return;
    if (p.category_id != null && fits(p.category_id)) {
      add(confident, p.category_id, weight(i));
      add(ranked, p.category_id, weight(i));
    }
    for (const a of p.alternatives ?? []) if (fits(a.category_id)) add(ranked, a.category_id, weight(i) * (a.p ?? 0));
  });
  const top = [...confident].sort((a, b) => b[1] - a[1])[0];
  const agreed = top && top[1] * 2 > whole ? top[0] : null;
  const suggestions = [...ranked].filter(([, w]) => w > 0).sort((a, b) => b[1] - a[1]).map(([id]) => id).slice(0, 3);
  return { agreed, suggestions };
}
