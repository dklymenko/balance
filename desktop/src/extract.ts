import type { AmazonOrder } from "./types";

// Runs inside the Amazon page: injected as source text via
// `(${extractOrdersInPage.toString()})(selectors)`, so it MUST stay fully
// self-contained -- no imports, no references to outer-scope bindings. tsc
// (unlike tsx/esbuild) emits arrow constants without helper wrappers, which
// is what makes the .toString() injection safe.
//
// Amazon's order-history HTML changes occasionally -- selectors and the DOM
// walk below are a best-effort against the layout in use as of 2026-05. If
// the scrape returns zero rows after a successful login, inspect
// amazon.com/your-orders/orders in DevTools and update the selectors (served
// centrally in selectors.ts and ship with each reviewed app release).
const extractOrdersInPage = (SEL: { orderCard: string }): {
  amazon_order_id: string | null;
  order_date: string;
  amount_usd: number;
  items: string[];
  whole_foods: boolean;
}[] => {
  const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

  const parseDate = (raw: string): string | null => {
    const months: Record<string, string> = {
      january: "01", february: "02", march: "03", april: "04", may: "05", june: "06",
      july: "07", august: "08", september: "09", october: "10", november: "11", december: "12",
    };
    const m = raw.toLowerCase().match(/([a-z]+)\s+(\d{1,2}),?\s+(\d{4})/);
    if (!m) return null;
    const month = months[m[1]];
    if (!month) return null;
    return `${m[3]}-${month}-${m[2].padStart(2, "0")}`;
  };

  const parseAmount = (raw: string): number | null => {
    const m = raw.replace(/,/g, "").match(/\$?(\d+(?:\.\d{1,2})?)/);
    return m ? parseFloat(m[1]) : null;
  };

  const out: { amazon_order_id: string | null; order_date: string; amount_usd: number; items: string[]; whole_foods: boolean }[] = [];
  for (const card of Array.from(document.querySelectorAll(SEL.orderCard))) {
    // Whole Foods (in-store/pickup) cards link to /fopo/order-details and are
    // read by extractWholeFoodsOrdersInPage below, whatever their markup.
    if (card.querySelector("a[href*='/fopo/order-details']")) continue;
    const headerText = clean((card.querySelector(".order-info, .a-box-group .a-color-secondary") as HTMLElement | null)?.innerText);
    const dateText = clean((card.querySelector(".a-column.a-span3 .a-size-base, .order-info .a-row:nth-child(1) .a-column:nth-child(1) .a-size-base") as HTMLElement | null)?.innerText) || headerText;
    const totalText = clean((card.querySelector(".a-column.a-span2 .a-size-base, .order-info .a-row:nth-child(1) .a-column:nth-child(2) .a-size-base") as HTMLElement | null)?.innerText);
    const idEl = card.querySelector("[class*='order-id'] bdi, .yohtmlc-order-id bdi, .a-text-right .a-color-secondary bdi");
    const orderId = clean((idEl as HTMLElement | null)?.innerText);

    const items: string[] = [];
    card.querySelectorAll(".a-link-normal").forEach((a) => {
      const href = (a as HTMLAnchorElement).href ?? "";
      if (/\/gp\/product\/|\/dp\//.test(href)) {
        const title = clean((a as HTMLElement).innerText);
        if (title) items.push(title);
      }
    });

    const orderDate = parseDate(dateText) ?? parseDate(headerText);
    const amount = parseAmount(totalText);
    if (!orderDate || amount == null) continue;

    out.push({
      amazon_order_id: orderId || null,
      order_date: orderDate,
      amount_usd: amount,
      items: items.slice(0, 8),
      whole_foods: /Whole Foods Market/i.test(clean((card as HTMLElement).innerText)),
    });
  }
  return out;
};

// Whole Foods orders (in-store and pickup) on the same order-history page.
// Their cards do not follow the regular order-card markup, so this does not
// rely on selectors: every link to a Whole Foods details page
// (/fopo/order-details?orderID=…) is one order, and its card is the nearest
// ancestor whose rendered text holds both "Order placed" and "Total". Date,
// total and id are read from that text. A card without a total is returned
// with `needs_total` so the scraper reads it from the order's invoice.
// Self-contained for the same reason as extractOrdersInPage.
const extractWholeFoodsOrdersInPage = (): {
  amazon_order_id: string;
  order_date: string;
  amount_usd: number;
  items: string[];
  whole_foods: true;
  needs_total?: true;
}[] => {
  const MAX_DEPTH = 15;
  const textOf = (el: Element): string => (el as HTMLElement).innerText ?? el.textContent ?? "";
  const orderIdOf = (a: Element): string | null => {
    const href = a.getAttribute("href") ?? "";
    try {
      return new URL(href, "https://www.amazon.com/").searchParams.get("orderID");
    } catch {
      return null;
    }
  };
  const months: Record<string, string> = {
    january: "01", february: "02", march: "03", april: "04", may: "05", june: "06",
    july: "07", august: "08", september: "09", october: "10", november: "11", december: "12",
  };
  // True when `el` also holds a link to a different order: the walk has left
  // this order's card.
  const holdsOtherOrder = (el: Element, id: string | null): boolean =>
    Array.from(el.querySelectorAll("a[href*='orderID=']")).some((a) => {
      const other = orderIdOf(a);
      return !!other && other !== id;
    });

  const seen = new Set<string>();
  const out: { amazon_order_id: string; order_date: string; amount_usd: number; items: string[]; whole_foods: true; needs_total?: true }[] = [];
  for (const a of Array.from(document.querySelectorAll("a[href*='/fopo/order-details']"))) {
    const urlId = orderIdOf(a);
    if (urlId && seen.has(urlId)) continue;

    let card: Element | null = null;
    let el: Element | null = a.parentElement;
    for (let depth = 0; el && el !== document.documentElement && depth < MAX_DEPTH; depth++) {
      if (holdsOtherOrder(el, urlId)) break;
      card = el;
      const t = textOf(el);
      if (/Order placed/i.test(t) && /Total/i.test(t)) break;
      el = el.parentElement;
    }
    if (!card) continue;
    const text = textOf(card);

    const d = text.match(/Order placed\s*([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})/i);
    const month = d ? months[d[1].toLowerCase()] : undefined;
    if (!d || !month) continue;
    const orderDate = `${d[3]}-${month}-${d[2].padStart(2, "0")}`;

    const id = urlId ?? text.match(/Order\s*#\s*([0-9A-Za-z-]{5,64})/)?.[1] ?? null;
    if (!id || seen.has(id)) continue;
    seen.add(id);

    // Case-insensitive: the live card renders "TOTAL" (CSS uppercase), and
    // innerText returns it in capitals.
    const t = text.match(/Total[^$]{0,40}\$\s*(\d{1,3}(?:,\d{3})+\.\d{2}|\d+\.\d{2})/i);
    const total = t ? parseFloat(t[1].replace(/,/g, "")) : null;
    out.push({
      amazon_order_id: id,
      order_date: orderDate,
      amount_usd: total ?? 0,
      items: [],
      whole_foods: true,
      ...(total === null ? { needs_total: true as const } : {}),
    });
  }
  return out;
};

// Serialized form injected by scraper.ts via webContents.executeJavaScript:
// the regular order cards, then the Whole Foods orders not already among them.
export function extractionScript(orderCardSelector: string): string {
  return `(() => {
    const regular = (${extractOrdersInPage.toString()})(${JSON.stringify({ orderCard: orderCardSelector })});
    const ids = new Set(regular.map((o) => o.amazon_order_id).filter(Boolean));
    const wholeFoods = (${extractWholeFoodsOrdersInPage.toString()})().filter((o) => !ids.has(o.amazon_order_id));
    return regular.concat(wholeFoods);
  })()`;
}

export type { AmazonOrder };
