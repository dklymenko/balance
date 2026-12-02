// Contract mirror of client/src/lib/desktopBridge.ts. The same shape is
// accepted by POST /api/imports/amazon-match as the `orders` body param.

export interface AmazonOrder {
  amazon_order_id: string | null;
  order_date: string; // YYYY-MM-DD
  amount_usd: number;
  items: string[];
  // The list card says "Whole Foods Market" (an in-store or pickup order).
  whole_foods?: boolean;
  // Rendered text of that order's details page, all items expanded.
  wholefoods_text?: string;
  // Whole Foods card without a total: amount_usd is 0 until the scraper reads
  // the order's invoice (orders still without a total are dropped).
  needs_total?: boolean;
}

export interface ScrapeWindow {
  oldestIso: string; // YYYY-MM-DD, inclusive lower bound
  newestIso: string; // YYYY-MM-DD, inclusive upper bound
  // The charges being matched. When given, the scraper stops paging once
  // every one has an order of the same amount near its date.
  targets?: ScrapeTarget[];
}

export interface ScrapeTarget {
  date: string; // YYYY-MM-DD
  amount_usd: number;
  whole_foods: boolean; // a Whole Foods charge (matched to Whole Foods orders)
  // A credit (refund) on the bank side: on Amazon's Transactions page it can
  // only be a refunded line.
  credit?: boolean;
}

// One line of Amazon's Transactions page (Your Payments > Transactions).
export interface AmazonTransactionLine {
  date: string; // YYYY-MM-DD, as Amazon dates the line
  merchant: string; // "AMZN Mktp US", "Ad free for PrimeVideo", or "" when the page shows none
  order_id: string | null;
  amount_cents: number; // negative: a charge; positive: a refund
  status: string; // "Charged", "Pending", "Refunded", ...
  gift_card: boolean; // paid from the Amazon Gift Card balance, never a bank charge
}

// Items of an order a Transactions line points to: from the order list when
// the scrape read it, else from the order's details page.
export interface AmazonFallbackOrder {
  order_id: string;
  items: string[];
  whole_foods?: boolean;
  // Details page only: the items grouped by shipment, and the totals that
  // turn a shipment's item prices into the amount charged for it.
  shipments?: { items: { title: string; price_cents: number }[] }[];
  subtotal_cents?: number;
  grand_total_cents?: number;
}

// What the Transactions page fallback read. `readable` is false when the
// page never showed its list (sign-in abandoned, layout changed).
export interface AmazonTransactionsRead {
  readable: boolean;
  lines: AmazonTransactionLine[];
  orders: AmazonFallbackOrder[];
  page_loads: number; // Transactions page loads plus order details loads
}

export interface AmazonScrapeResult {
  orders: AmazonOrder[];
  // null: every Amazon charge had its order, so the page was never opened.
  transactions: AmazonTransactionsRead | null;
}

export interface AmazonSelectors {
  ordersContainer: string;
  orderCard: string;
}

// window.balanceDesktop.appLock -- drives the shell's app lock from the web
// Settings page. All password entry happens in a native window; these calls
// only open it / report state.
export interface AppLockStatus {
  enabled: boolean;
  touchId: boolean;
}
