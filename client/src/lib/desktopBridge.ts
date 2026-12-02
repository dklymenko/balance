// Contract between the web client and desktop shell. The preload script
// exposes window.balanceDesktop through Electron's context bridge.

// Matches the server's AmazonOrder (lib/amazonScraper.ts) and the `orders`
// body param of POST /api/imports/amazon-match.
export interface DesktopAmazonOrder {
  amazon_order_id: string | null;
  order_date: string; // YYYY-MM-DD
  amount_usd: number;
  items: string[];
  // Desktop: the card says Whole Foods Market, and the text of its details
  // page (every item expanded) for the Whole Foods split.
  whole_foods?: boolean;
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
  credit?: boolean; // a refund on the bank side
}

// One line of Amazon's Transactions page (Your Payments > Transactions).
export interface DesktopTransactionLine {
  date: string; // YYYY-MM-DD
  merchant: string;
  order_id: string | null;
  amount_cents: number; // negative: a charge; positive: a refund
  status: string;
  gift_card: boolean;
}

// Items of an order a Transactions line points to (order list or details page).
export interface DesktopFallbackOrder {
  order_id: string;
  items: string[];
  whole_foods?: boolean;
  shipments?: { items: { title: string; price_cents: number }[] }[];
  subtotal_cents?: number;
  grand_total_cents?: number;
}

// What the Transactions page fallback read; posted as-is to
// /api/imports/amazon-match as `transactions`.
export interface DesktopTransactionsRead {
  readable: boolean; // false: the page never showed its list
  lines: DesktopTransactionLine[];
  orders: DesktopFallbackOrder[];
  page_loads: number;
}

export interface DesktopScrapeResult {
  orders: DesktopAmazonOrder[];
  // null: the order list matched every Amazon charge; the page was not opened.
  transactions: DesktopTransactionsRead | null;
}

// Shell app-lock state/controls. All password entry happens in a native
// window owned by the desktop shell; the web page only opens it.
export interface AppLockStatus {
  enabled: boolean;
  touchId: boolean;
}

export interface DesktopAppLock {
  status(): Promise<AppLockStatus>;
  setup(): Promise<AppLockStatus>;
  change(): Promise<AppLockStatus>;
  disable(): Promise<AppLockStatus>;
  lockNow(): Promise<AppLockStatus>;
}

// At-rest encryption state. Opt-in: a new profile is unencrypted until the
// user turns this on, which is what raises the macOS Keychain prompt.
// Reading this never touches the Keychain: whether macOS secure storage works
// is only discovered when the user opts in, and comes back as EncryptionResult
// .error. Probing up front would raise the permission prompt at startup, which
// is what opt-in exists to prevent.
export interface EncryptionStatus {
  encrypted: boolean;
  declined: boolean;
}

export interface EncryptionResult {
  ok: boolean;
  error?: string;
  status: EncryptionStatus;
}

export interface DesktopEncryption {
  status(): Promise<EncryptionStatus>;
  enable(): Promise<EncryptionResult>;
  decline(): Promise<EncryptionStatus>;
}

export interface DesktopCloudStatus {
  mode: "local" | "cloud";
  connecting: boolean;
  state: "idle" | "syncing" | "offline" | "auth_required" | "error";
  lastSyncAt: string | null;
  pending: number;
  conflicts: number;
  message?: string;
}

export interface DesktopCloud {
  status(): Promise<DesktopCloudStatus>;
  syncNow(): Promise<DesktopCloudStatus>;
  signIn(): Promise<DesktopCloudStatus>;
}

export interface DesktopAmazonSession {
  forget(): Promise<{ forgotten: boolean }>;
}

export interface DesktopBridge {
  // Opens the local Amazon window (user signs in there if needed) and
  // resolves with orders whose order_date falls inside the window.
  scrapeAmazon(window: ScrapeWindow): Promise<DesktopAmazonOrder[]>;
  // The same, then -- only for Amazon charges (targets) the order list leaves
  // unmatched -- Amazon's Transactions page and the order details pages it
  // points to. Optional for older shells.
  scrapeAmazonWithTransactions?(window: ScrapeWindow): Promise<DesktopScrapeResult>;
  // Controls only the isolated Amazon browser profile. No cookies or tokens
  // cross this bridge.
  amazonSession?: DesktopAmazonSession;
  // Present from desktop v0.3.2 on; optional for older shells.
  appLock?: DesktopAppLock;
  // Present from desktop v0.2.0 on; optional for older shells.
  encryption?: DesktopEncryption;
  // Present from desktop v0.2.0 on. This exposes only profile state, never the
  // Cloud endpoint or session token.
  cloud?: DesktopCloud;
}

declare global {
  interface Window {
    balanceDesktop?: DesktopBridge;
  }
}

export function getDesktopBridge(): DesktopBridge | null {
  return typeof window !== "undefined" && window.balanceDesktop ? window.balanceDesktop : null;
}

// Mirror of the server's scrape-window rule (routes/imports.ts): newest =
// max(date), oldest = min(date) - 90 days, generous because order-placement
// and card-charge dates drift (split shipments, deferred billing).
export const SCRAPE_BACKDATE_DAYS = 90;

export function scrapeWindowFor(dates: string[]): ScrapeWindow | null {
  if (dates.length === 0) return null;
  const sorted = [...dates].sort();
  const newestIso = sorted[sorted.length - 1];
  const d = new Date(sorted[0] + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() - SCRAPE_BACKDATE_DAYS);
  return { oldestIso: d.toISOString().slice(0, 10), newestIso };
}

export function getDesktopAppLock(): DesktopAppLock | null {
  return getDesktopBridge()?.appLock ?? null;
}

export function getDesktopCloud(): DesktopCloud | null {
  return getDesktopBridge()?.cloud ?? null;
}

export function getDesktopEncryption(): DesktopEncryption | null {
  return getDesktopBridge()?.encryption ?? null;
}

export function getDesktopAmazonSession(): DesktopAmazonSession | null {
  return getDesktopBridge()?.amazonSession ?? null;
}
