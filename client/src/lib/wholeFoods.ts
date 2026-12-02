// Client side of Whole Foods order splits (server: routes/wholeFoods.ts).
// The server parses and keeps the scraped orders, matches them to charges
// and computes the parts; the client only shows the proposal and saves the
// split the user confirmed through PATCH /api/transactions/:id { splits }.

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
