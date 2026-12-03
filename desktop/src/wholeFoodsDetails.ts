// Whole Foods order details (https://www.amazon.com/fopo/order-details?orderID=…)
// list only the first 3 items until "View all items" is clicked; the full list
// then ends with "Collapse". This runs inside that page, injected by
// scraper.ts as `(${fn.toString()})(opts)`, so like extract.ts it MUST stay
// self-contained: no imports, no outer-scope bindings.
//
// It clicks the control (found by its text, since the markup is not stable),
// waits until "Collapse" appears or the item count stops growing, and returns
// the order section's rendered text. It never throws: on a timeout it returns
// what is on the page and the server's parser reports the read as incomplete.

export interface WholeFoodsDetailsOptions {
  timeoutMs: number;
  pollMs: number;
  stablePolls: number; // polls with an unchanged item count that count as "done"
}

export interface WholeFoodsDetailsResult {
  text: string;
  expanded: boolean; // "View all items" was found and clicked
  complete: boolean; // no "View all items" left on the page
}

export const readWholeFoodsDetailsInPage = async (
  opts: WholeFoodsDetailsOptions,
): Promise<WholeFoodsDetailsResult> => {
  const textOf = (el: Element | null): string =>
    el ? ((el as HTMLElement).innerText ?? el.textContent ?? "") : "";
  const ITEM_ID = /(?:^|\s)(?:[A-Z0-9]{10}|_ASINLESS_\S*?)-\d+(?=\s|$)/g;
  // Items are counted by their product-ID lines (older page) or their
  // "Qty:" lines (the current page shows no IDs), whichever finds more.
  const countItems = () => {
    const body = textOf(document.body);
    return Math.max((body.match(ITEM_ID) ?? []).length, (body.match(/^\s*Qty:/gm) ?? []).length);
  };
  const controlWithText = (re: RegExp): HTMLElement | null => {
    const candidates = Array.from(document.querySelectorAll("a, button, [role='button'], input[type='submit'], span"));
    const hit = candidates.find(el => re.test((textOf(el) || (el as HTMLInputElement).value || "").trim()));
    if (!hit) return null;
    return (hit.closest("a, button, [role='button']") as HTMLElement | null) ?? (hit as HTMLElement);
  };
  const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
  const VIEW_ALL = /^view all items$/i;
  const COLLAPSE = /^collapse$/i;

  // The order section: the nearest ancestor of the "Items in your order"
  // heading that also holds the "Purchased on" line. Falls back to the body.
  const section = (): Element => {
    const heading = Array.from(document.querySelectorAll("h1, h2, h3, h4, h5, span, div"))
      .find(el => /^items in your order$/i.test(textOf(el).trim()));
    let el: Element | null = heading ?? null;
    while (el && el !== document.body && !/Purchased (on|at)/i.test(textOf(el))) el = el.parentElement;
    return el ?? document.body;
  };

  let expanded = false;
  const control = controlWithText(VIEW_ALL);
  if (control) {
    expanded = true;
    const before = countItems();
    control.click();
    const deadline = Date.now() + opts.timeoutMs;
    let last = before;
    let stable = 0;
    while (Date.now() < deadline) {
      await sleep(opts.pollMs);
      if (controlWithText(COLLAPSE)) break;
      const n = countItems();
      if (n > before && n === last) {
        if (++stable >= opts.stablePolls) break;
      } else {
        stable = 0;
      }
      last = n;
    }
  }
  return { text: textOf(section()), expanded, complete: !controlWithText(VIEW_ALL) };
};

export function wholeFoodsDetailsScript(opts: WholeFoodsDetailsOptions): string {
  return `(${readWholeFoodsDetailsInPage.toString()})(${JSON.stringify(opts)})`;
}

// Ready once the item list has rendered (or Amazon asks to sign in again,
// which the caller treats as "skip this order").
export function detailsReadyScript(): string {
  return `(() => {
    if (location.pathname.startsWith("/ap/")) return "signin";
    const t = document.body ? (document.body.innerText || "") : "";
    return /Items in your order/i.test(t) ? "ready" : null;
  })()`;
}

const ORDER_ID_RE = /^[0-9A-Za-z-]{1,64}$/;

export function wholeFoodsDetailsUrl(orderId: string): string | null {
  return ORDER_ID_RE.test(orderId)
    ? `https://www.amazon.com/fopo/order-details?orderID=${encodeURIComponent(orderId)}`
    : null;
}

// Order total from an invoice page (/gp/css/summary/print.html?orderID=…),
// for a Whole Foods card that shows no total. Self-contained like the above.
// Prefers "Grand Total", then "Order Total", then any "Total"; null if none.
export const readInvoiceTotalInPage = (): number | null => {
  const text = document.body ? ((document.body as HTMLElement).innerText ?? document.body.textContent ?? "") : "";
  const AMOUNT = "\\$\\s*(\\d{1,3}(?:,\\d{3})+\\.\\d{2}|\\d+\\.\\d{2})";
  for (const label of ["Grand Total", "Order Total", "Total"]) {
    const m = text.match(new RegExp(label + "[^$]{0,40}" + AMOUNT, "i"));
    if (m) return parseFloat(m[1].replace(/,/g, ""));
  }
  return null;
};

export function invoiceTotalScript(): string {
  return `(${readInvoiceTotalInPage.toString()})()`;
}

export function wholeFoodsInvoiceUrl(orderId: string): string | null {
  return ORDER_ID_RE.test(orderId)
    ? `https://www.amazon.com/gp/css/summary/print.html?orderID=${encodeURIComponent(orderId)}`
    : null;
}
