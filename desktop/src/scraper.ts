import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { app, BrowserWindow } from "electron";
import { extractionScript } from "./extract";
import { loadSelectors } from "./selectors";
import type { AmazonOrder, AmazonScrapeResult, AmazonTransactionsRead, ScrapeTarget, ScrapeWindow } from "./types";
import { isAmazonNavigation } from "./navigation";
import { amazonPartitionFor } from "./partitions";
import { flushAmazonSignIn } from "./amazonSession";
import {
  detailsReadyScript, invoiceTotalScript, wholeFoodsDetailsScript, wholeFoodsDetailsUrl, wholeFoodsInvoiceUrl,
} from "./wholeFoodsDetails";
import { couldMatchWholeFoods, effectiveOldestIso, pagingDone } from "./scrapeWindow";
import {
  clickNextScript, orderDetailsReadyScript, orderDetailsUrl, pageTextScript, readTransactionsFallback,
  transactionsReadyScript, TRANSACTIONS_URL, type TransactionsPage,
} from "./amazonTransactions";

// The scrape window is a real, visible browser the user signs in to; the
// packaged app's isolated session persists between runs. Cookie values are
// encrypted by Chromium using macOS Keychain-backed OS cryptography and never
// enter the Balance UI, ledger, or sync engine. Development runs stay in memory.

const ORDER_HISTORY_URL = "https://www.amazon.com/your-orders/orders";
// Amazon paginates via ?startIndex=N (0-based, 10 per page).
const PAGE_SIZE = 10;
const MAX_PAGES = 30; // hard cap so we don't loop forever
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000; // 5 min for the user to type credentials + 2FA
const POLL_INTERVAL_MS = 1000;
// Whole Foods details pages: how long to wait for the item list to render,
// and for "View all items" to finish expanding it.
const DETAILS_READY_TIMEOUT_MS = 30 * 1000;
const EXPAND_OPTIONS = { timeoutMs: 15 * 1000, pollMs: 500, stablePolls: 3 };
const MAX_WHOLE_FOODS_ORDERS = 60;
// Transactions page fallback: at least this long (plus up to PACE_JITTER_MS)
// between its loads and clicks, and how long a click may take to show more.
const PACE_MS = 1200;
const PACE_JITTER_MS = 800;
const NEXT_PAGE_TIMEOUT_MS = 30 * 1000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// The order list only (the bridge's original scrapeAmazon).
export async function scrapeAmazonOrders(w: ScrapeWindow): Promise<AmazonOrder[]> {
  return (await scrapeAmazon(w, { transactions: false })).orders;
}

// The order list, then -- with `transactions` and only for Amazon charges the
// list leaves unmatched -- Amazon's Transactions page and the few order
// details pages it points to, then the Whole Foods orders that could explain
// a charge still unexplained (an in-store purchase the bank labels Amazon).
// All in this one window, one page at a time.
export async function scrapeAmazon(w: ScrapeWindow, opts: { transactions: boolean }): Promise<AmazonScrapeResult> {
  const selectors = loadSelectors();
  const amazonPartition = amazonPartitionFor(app.isPackaged);

  const win = new BrowserWindow({
    width: 1280,
    height: 900,
    title: "Balance -- Amazon order sync",
    webPreferences: {
      partition: amazonPartition,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: !app.isPackaged,
    },
  });

  const blockNonAmazon = (event: Electron.Event, url: string) => {
    if (!isAmazonNavigation(url)) event.preventDefault();
  };
  win.webContents.on("will-navigate", blockNonAmazon);
  win.webContents.on("will-redirect", blockNonAmazon);
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  const amazonSession = win.webContents.session;

  try {
    const collected: AmazonOrder[] = [];
    const oldestIso = effectiveOldestIso(w);
    const targets = w.targets?.length ? w.targets : null;
    for (let pageNum = 0; pageNum < MAX_PAGES; pageNum++) {
      const startIndex = pageNum * PAGE_SIZE;
      const url = startIndex === 0 ? ORDER_HISTORY_URL : `${ORDER_HISTORY_URL}?startIndex=${startIndex}`;
      await win.loadURL(url);
      await waitForOrdersPage(win, selectors.ordersContainer);

      const orders: AmazonOrder[] = await win.webContents.executeJavaScript(
        extractionScript(selectors.orderCard),
      );
      if (orders.length === 0) break;

      let oldestOnPage: string | null = null;
      for (const o of orders) {
        if (!oldestOnPage || o.order_date < oldestOnPage) oldestOnPage = o.order_date;
        if (o.order_date < oldestIso) continue;
        if (o.order_date > w.newestIso) continue;
        collected.push(o);
      }
      // Pages are newest-first; once a page reaches past the window's lower
      // bound there is nothing older worth fetching. Nor once every charge
      // being matched has its order or is out of reach of older pages.
      if (oldestOnPage && oldestOnPage < oldestIso) break;
      if (targets && oldestOnPage && pagingDone(targets, collected, oldestOnPage)) break;
    }
    // With targets, open only the Whole Foods orders that could match one of
    // them; the rest are never read, and orders without a total are dropped.
    const wholeFoods = wholeFoodsReader(win);
    await wholeFoods.read(collected, o => !targets || couldMatchWholeFoods(o, targets));

    let transactions: AmazonTransactionsRead | null = null;
    if (opts.transactions && targets && !win.isDestroyed()) {
      const run = await readTransactionsFallback(windowPage(win), targets, collected);
      transactions = run.read;
      // A charge no order and no Transactions line explains may be a Whole
      // Foods purchase the bank labels Amazon: read the Whole Foods orders
      // that could match it like a Whole Foods charge.
      const crossLabelled: ScrapeTarget[] = run.unfound.map(t => ({ ...t, whole_foods: true }));
      if (crossLabelled.length > 0) await wholeFoods.read(collected, o => couldMatchWholeFoods(o, crossLabelled));
    }

    const orders = collected.filter(o => !o.needs_total);
    if (process.env.BALANCE_DEBUG_SCRAPE === "1") writeScrapeDebug(w, orders, transactions);
    return { orders, transactions };
  } finally {
    try {
      await flushAmazonSignIn(amazonSession);
    } finally {
      if (!win.isDestroyed()) win.destroy();
    }
  }
}

// Whole Foods orders: a card without a total gets it from the order's
// invoice (an order whose total stays unknown cannot match a charge and is
// dropped by the caller); the list card has no prices, so each order's
// details page is read for its items. Each page is opened at most once per
// run, however many times read() is called. A page that does not load in
// time is skipped, never fatal.
function wholeFoodsReader(win: BrowserWindow) {
  const invoiced = new Set<AmazonOrder>();
  const detailed = new Set<AmazonOrder>();
  return {
    async read(orders: readonly AmazonOrder[], worthOpening: (o: AmazonOrder) => boolean): Promise<void> {
      for (const order of orders.filter(o => o.needs_total && !invoiced.has(o) && worthOpening(o))) {
        invoiced.add(order);
        const url = order.amazon_order_id ? wholeFoodsInvoiceUrl(order.amazon_order_id) : null;
        if (!url || win.isDestroyed()) continue;
        try {
          await win.loadURL(url);
          const total: unknown = await win.webContents.executeJavaScript(invoiceTotalScript());
          if (typeof total === "number" && Number.isFinite(total) && total > 0) {
            order.amount_usd = total;
            delete order.needs_total;
          }
        } catch {
          // Leave it without a total.
        }
      }
      const toRead = orders.filter(o => o.whole_foods && o.amazon_order_id && !o.needs_total &&
        !detailed.has(o) && worthOpening(o)).slice(0, Math.max(0, MAX_WHOLE_FOODS_ORDERS - detailed.size));
      for (const order of toRead) {
        detailed.add(order);
        const url = wholeFoodsDetailsUrl(order.amazon_order_id!);
        if (!url || win.isDestroyed()) continue;
        try {
          await win.loadURL(url);
          if (!(await waitForDetails(win))) continue;
          const read: { text: string } = await win.webContents.executeJavaScript(wholeFoodsDetailsScript(EXPAND_OPTIONS));
          if (typeof read?.text === "string") order.wholefoods_text = read.text;
        } catch {
          // Leave this order without details; the next run tries again.
        }
      }
    },
  };
}

const pace = () => sleep(PACE_MS + Math.floor(Math.random() * PACE_JITTER_MS));

const pageText = async (win: BrowserWindow): Promise<string | null> => {
  const text: unknown = await win.webContents.executeJavaScript(pageTextScript()).catch(() => null);
  return typeof text === "string" ? text : null;
};

// Polls `readyScript` until it reports "ready", then returns the page text.
// While Amazon asks to sign in again, the user gets LOGIN_TIMEOUT_MS to do it
// (when `allowSignIn`); otherwise the page is given up.
async function waitForReadyText(
  win: BrowserWindow, readyScript: string, timeoutMs: number, allowSignIn: boolean,
): Promise<string | null> {
  let deadline = Date.now() + timeoutMs;
  let signingIn = false;
  while (Date.now() < deadline && !win.isDestroyed()) {
    const state: string | null = await win.webContents.executeJavaScript(readyScript).catch(() => null);
    if (state === "ready") return pageText(win);
    if (state === "signin") {
      if (!allowSignIn) return null;
      if (!signingIn) deadline = Date.now() + LOGIN_TIMEOUT_MS;
      signingIn = true;
    } else if (signingIn) {
      // Back from signing in: the usual wait for the page itself.
      signingIn = false;
      deadline = Date.now() + timeoutMs;
    }
    await sleep(POLL_INTERVAL_MS);
  }
  return null;
}

// Runs a page step; a window closed mid-step (or any other failure) ends
// the fallback quietly instead of failing the whole scrape.
async function quietly<T>(step: () => Promise<T | null>): Promise<T | null> {
  try {
    return await step();
  } catch {
    return null;
  }
}

// The fallback's view of the scrape window: same session, same navigation
// guard, one paced page load or click at a time.
function windowPage(win: BrowserWindow): TransactionsPage {
  return {
    open: () => quietly(async () => {
      await pace();
      if (win.isDestroyed()) return null;
      await win.loadURL(TRANSACTIONS_URL).catch(() => {}); // a redirect aborts the promise, not the page
      return waitForReadyText(win, transactionsReadyScript(), DETAILS_READY_TIMEOUT_MS, true);
    }),
    next: () => quietly(async () => {
      if (win.isDestroyed()) return null;
      const before = await pageText(win);
      await pace();
      if (win.isDestroyed()) return null;
      const clicked: unknown = await win.webContents.executeJavaScript(clickNextScript()).catch(() => false);
      if (clicked !== true) return null;
      // "Next page" may reload the page (a form post); "See more" re-renders
      // in place. Either way, wait until the list text changes.
      const deadline = Date.now() + NEXT_PAGE_TIMEOUT_MS;
      while (Date.now() < deadline) {
        await sleep(POLL_INTERVAL_MS);
        if (win.isDestroyed()) return null;
        const state: string | null = await win.webContents.executeJavaScript(transactionsReadyScript()).catch(() => null);
        if (state !== "ready") continue;
        const text = await pageText(win);
        if (text !== null && text !== before) return text;
      }
      return before ?? "";
    }),
    orderDetails: (orderId: string) => quietly(async () => {
      const url = orderDetailsUrl(orderId);
      if (!url) return null;
      await pace();
      if (win.isDestroyed()) return null;
      await win.loadURL(url).catch(() => {});
      return waitForReadyText(win, orderDetailsReadyScript(), DETAILS_READY_TIMEOUT_MS, false);
    }),
  };
}

// After load, either the orders list is visible (signed in) or Amazon's
// sign-in form is. The user logs in interactively in this window -- poll until
// the orders page is genuinely ready. Amazon redirects back to the requested
// page after login, so no extra navigation is needed.
//
// "Container element exists" is NOT readiness: a signed-out load of the
// orders URL briefly renders markup that satisfies the selector before a
// client-side redirect lands on the sign-in flow, which made the scraper
// return zero orders instantly. Ready therefore means: not inside the /ap/
// sign-in flow, the container is visible (has layout boxes), and the same
// URL reported ready on two consecutive polls (kills the pre-redirect race).
function readyCheckScript(containerSelector: string): string {
  return `(() => {
    if (!(location.protocol === "https:" &&
          (location.hostname === "amazon.com" || location.hostname.endsWith(".amazon.com")))) return null;
    if (location.pathname.startsWith("/ap/")) return null;
    const el = document.querySelector(${JSON.stringify(containerSelector)});
    if (!el || el.getClientRects().length === 0) return null;
    return location.href;
  })()`;
}

async function waitForDetails(win: BrowserWindow): Promise<boolean> {
  const deadline = Date.now() + DETAILS_READY_TIMEOUT_MS;
  while (Date.now() < deadline && !win.isDestroyed()) {
    const state: string | null = await win.webContents.executeJavaScript(detailsReadyScript()).catch(() => null);
    if (state === "ready") return true;
    if (state === "signin") return false;
    await sleep(POLL_INTERVAL_MS);
  }
  return false;
}

async function waitForOrdersPage(win: BrowserWindow, containerSelector: string): Promise<void> {
  const deadline = Date.now() + LOGIN_TIMEOUT_MS;
  let readyAt: string | null = null;
  while (Date.now() < deadline) {
    if (win.isDestroyed()) {
      throw new Error("The Amazon window was closed before the order list appeared.");
    }
    const href: string | null = await win.webContents
      .executeJavaScript(readyCheckScript(containerSelector))
      .catch(() => null); // navigation in flight -- try again next tick
    if (href !== null && href === readyAt) return;
    readyAt = href;
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error("Timed out waiting for the Amazon order list. Sign in within 5 minutes and try again.");
}

// BALANCE_DEBUG_SCRAPE=1: save what this run read (the window, the charges
// being matched, and every order with its Whole Foods details text) to a file
// in the profile, and print a one-line summary per Whole Foods order. Off by
// default; the file stays on this Mac for the person to inspect or share.
function writeScrapeDebug(w: ScrapeWindow, orders: AmazonOrder[], transactions: unknown = null): void {
  try {
    const dir = path.join(app.getPath("userData"), "debug");
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `amazon-scrape-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    writeFileSync(file, JSON.stringify({ window: w, orders, transactions }, null, 2), { mode: 0o600 });
    console.log(`[amazon debug] ${orders.length} orders saved to ${file}`);
    for (const o of orders.filter(x => x.whole_foods)) {
      const details = o.wholefoods_text ? `${o.wholefoods_text.length} chars` : "not read";
      console.log(`[amazon debug] Whole Foods ${o.amazon_order_id ?? "(no id)"} ${o.order_date} ` +
        `${o.amount_usd.toFixed(2)}${o.needs_total ? " total-unknown" : ""} details=${details}`);
    }
  } catch (e) {
    console.log(`[amazon debug] could not save: ${(e as Error).message}`);
  }
}
