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
