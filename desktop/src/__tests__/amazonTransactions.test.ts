// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  clickNextInPage, isDigitalLine, matchChargesToLines, mergeLines, orderDetailsUrl, parseOrderDetailsText,
  parseTransactionsText, readTransactionsFallback, transactionsPagingDone, type ChargeRef, type TransactionsPage,
} from "../amazonTransactions";
import type { AmazonOrder, AmazonTransactionLine, ScrapeTarget } from "../types";

// The Transactions page fallback against sanitized copies of the real pages:
// the Transactions list (a representative subset, order numbers replaced) and
// the details page of an order Amazon charged in two parts.

const FIXTURES = resolve(__dirname, "fixtures/amazon");
const TRANSACTIONS = readFileSync(resolve(FIXTURES, "transactions.txt"), "utf8");
const SPLIT_DETAILS = readFileSync(resolve(FIXTURES, "order-details-split.txt"), "utf8");

const SPLIT_ORDER = "113-2535313-2608533";
const CATERING_ORDER = "111-1122721-5599818";
const PRIME_VIDEO_ORDER = "D01-7955904-9357939";

const lines = parseTransactionsText(TRANSACTIONS);
const charge = (date: string, amount: number, credit = false): ChargeRef =>
  ({ date, amountCents: Math.round(amount * 100), credit });

// The user's charges still unmatched after the order list.
const UNMATCHED: ScrapeTarget[] = [
  { date: "2026-11-29", amount_usd: 4.99, whole_foods: false },   // "Amazon Prime", pending
  { date: "2026-11-27", amount_usd: 7.29, whole_foods: false },   // split order, Amazon Nov 29
  { date: "2026-11-26", amount_usd: 45.64, whole_foods: false },  // split order, Amazon Nov 27
  { date: "2026-11-26", amount_usd: 137.97, whole_foods: false }, // Whole Foods catering, Amazon Nov 26
  { date: "2026-10-24", amount_usd: 35.35, whole_foods: false },  // Whole Foods in store, labelled Amazon
  { date: "2026-11-26", amount_usd: 158.67, whole_foods: false }, // not an Amazon charge at all
];
const toCharge = (t: ScrapeTarget): ChargeRef => charge(t.date, t.amount_usd, !!t.credit);

const SPLIT_ITEMS = [
  "Roadbox Boys Rash Guard UPF 50+ Sun Hoodie Kids Fishing Shirt Long Sleeve | Youth Hooded UV Protection Swim Shirts, Lightweight Quick Dry Sunshirt for Beach Hiking Athletic Summer Outdoor",
  "KPSUN Women's UPF 50+ UV Sun Protection Clothing Zip Up Hoodie SPF Long Sleeve Sun Shirt Fishing Hiking Outdoor Jacket,blue,XL",
  "TFJH E 2-Piece Boys Long Sleeve Rash Guard Set UPF 50+ Bathing Suit for Summer Blue Ship 12-13 Years",
];
// What the order list read: the split order (its total, not either charge)
// and the catering order on a Whole Foods card.
const LIST_ORDERS: AmazonOrder[] = [
  { amazon_order_id: SPLIT_ORDER, order_date: "2026-11-25", amount_usd: 52.93, items: SPLIT_ITEMS },
  { amazon_order_id: CATERING_ORDER, order_date: "2026-11-02", amount_usd: 137.97, items: ["Catering Platter"], whole_foods: true },
  { amazon_order_id: "113-0000000-0000001", order_date: "2026-11-20", amount_usd: 19.99, items: ["USB cable"] },
];

describe("parseTransactionsText", () => {
  it("reads every entry of the page, newest first", () => {
    expect(lines).toHaveLength(30);
    expect(lines[0]).toEqual({
      date: "2026-12-02", merchant: "Amazon.com", order_id: "113-2811742-5212010", amount_cents: -1213,
      status: "Pending", gift_card: false,
    });
    expect(lines.at(-1)!.date).toBe("2026-09-30");
  });

  it("reads digital lines, refunds and gift card payments", () => {
    expect(lines.find(l => l.order_id === PRIME_VIDEO_ORDER)).toMatchObject({
      date: "2026-11-29", merchant: "Ad free for PrimeVideo", amount_cents: -499, status: "Charged", gift_card: false,
    });
    expect(lines.find(l => l.status === "Refunded")).toMatchObject({ date: "2026-11-12", amount_cents: 4389 });
    const giftCard = lines.filter(l => l.gift_card);
    expect(giftCard.map(l => l.amount_cents)).toEqual([-6589, -2080, -6188, -1061]);
    // An empty merchant: the payment method follows the date line directly.
    expect(giftCard[0]).toMatchObject({ date: "2026-11-24", merchant: "" });
    expect(giftCard[1].merchant).toBe("AMAZON MKTPLACE PMTS");
  });

  it("keeps both charges of an order charged in parts", () => {
    expect(lines.filter(l => l.order_id === SPLIT_ORDER).map(l => [l.date, l.amount_cents]))
      .toEqual([["2026-11-29", -729], ["2026-11-27", -4564]]);
  });

  it("is tolerant of a missing order number, merchant or status, and of stray text", () => {
    const text = [
      "Next page", "Nov 03, 2026", "Kindle Unlimited", "Visa ****0000", "$11.99",
      "Nov 02, 2026·Amazon.com", "Mastercard ending in 0000", "Order # 113-1111111-2222222", "−$5.00", "Charged",
      "Not a line", "Nov 01, 2026·Amazon.com", "Visa", "Order #113-3333333-4444444",
    ].join("\n");
    expect(parseTransactionsText(text)).toEqual([
      { date: "2026-11-03", merchant: "Kindle Unlimited", order_id: null, amount_cents: -1199, status: "", gift_card: false },
      { date: "2026-11-02", merchant: "Amazon.com", order_id: "113-1111111-2222222", amount_cents: -500, status: "Charged", gift_card: false },
    ]);
  });
});

describe("mergeLines", () => {
  it("adds only what a further read brings, for a re-rendered and a replaced list alike", () => {
    const first = lines.slice(0, 10);
    expect(mergeLines(first, lines.slice(0, 20))).toEqual(lines.slice(0, 20)); // "See more"
    expect(mergeLines(first, lines.slice(10, 20))).toEqual(lines.slice(0, 20)); // "Next page"
  });

  it("keeps two identical lines when one read shows both", () => {
    const twice = [lines[3], lines[3]];
    expect(mergeLines([lines[3]], twice)).toHaveLength(2);
  });
});

describe("parseOrderDetailsText", () => {
  it("reads the totals and the items by shipment, ignoring the page chrome and recommendations", () => {
    expect(parseOrderDetailsText(SPLIT_DETAILS)).toEqual({
      order_id: SPLIT_ORDER,
      subtotal_cents: 4822,
      grand_total_cents: 5293,
      shipments: [
        { heading: "Arriving today", items: [{ title: SPLIT_ITEMS[0], price_cents: 664 }] },
        { heading: "Delivered November 28", items: [
          { title: SPLIT_ITEMS[1], price_cents: 2159 }, { title: SPLIT_ITEMS[2], price_cents: 1999 },
        ] },
      ],
    });
  });

  it("puts items into one shipment when the page shows no shipment headings", () => {
    const text = "Order placed May 1, 2026 Order # 113-1111111-2222222\nGrand Total: $10.00\n2\nWidget\nSold by: Shop\n$4.50";
    expect(parseOrderDetailsText(text)).toEqual({
      order_id: "113-1111111-2222222", subtotal_cents: null, grand_total_cents: 1000,
      shipments: [{ heading: "", items: [{ title: "Widget", price_cents: 900 }] }],
    });
  });

  it("only builds details URLs for plausible order ids", () => {
    expect(orderDetailsUrl(SPLIT_ORDER)).toBe(`https://www.amazon.com/gp/your-account/order-details?orderID=${SPLIT_ORDER}`);
    expect(orderDetailsUrl("x&y=1")).toBeNull();
  });
});

describe("matchChargesToLines", () => {
  const matched = (charges: ChargeRef[], from: readonly AmazonTransactionLine[] = lines) => {
    const m = matchChargesToLines(charges, from);
    return charges.map((_, i) => (m.has(i) ? from[m.get(i)!] : null));
  };

  it("matches the user's charges and leaves the non-Amazon one alone", () => {
    const [prime, ship1, ship2, catering, wholeFoods, other] = matched(UNMATCHED.map(toCharge));
    expect(prime).toMatchObject({ order_id: PRIME_VIDEO_ORDER, merchant: "Ad free for PrimeVideo" });
    expect(ship1).toMatchObject({ order_id: SPLIT_ORDER, amount_cents: -729, date: "2026-11-29" });
    expect(ship2).toMatchObject({ order_id: SPLIT_ORDER, amount_cents: -4564, date: "2026-11-27" });
    expect(catering).toMatchObject({ order_id: CATERING_ORDER, merchant: "Amazon.com" });
    expect(wholeFoods).toBeNull();
    expect(other).toBeNull();
  });

  it("never matches a gift card payment", () => {
    expect(matched([charge("2026-11-24", 65.89), charge("2026-11-23", 20.80)])).toEqual([null, null]);
    expect(matched([charge("2026-11-24", 32.87)])[0]).toMatchObject({ gift_card: false, amount_cents: -3287 });
  });

  it("allows 5 days either way, not 6", () => {
    expect(matched([charge("2026-11-24", 4.99)])[0]?.order_id).toBe(PRIME_VIDEO_ORDER); // bank 5 days earlier
    expect(matched([charge("2026-11-03", 4.99)])[0]?.order_id).toBe("D01-7880360-7933716"); // bank 5 days later
    expect(matched([charge("2026-11-23", 4.99), charge("2026-11-04", 4.99)])).toEqual([null, null]);
  });

  it("uses each line once and pairs the closest dates", () => {
    // Two $43.89 lines on Oct 18 and Oct 19; three bank charges near them.
    const [a, b, c] = matched([charge("2026-10-19", 43.89), charge("2026-10-18", 43.89), charge("2026-10-21", 43.89)]);
    expect(a).toMatchObject({ date: "2026-10-19" });
    expect(b).toMatchObject({ date: "2026-10-18" });
    expect(c).toBeNull();
  });

  it("matches a refund only to a bank credit", () => {
    expect(matched([charge("2026-11-12", 43.89)])).toEqual([null]);
    expect(matched([charge("2026-11-13", 43.89, true)])[0]).toMatchObject({ status: "Refunded", amount_cents: 4389 });
  });

  it("tells digital lines from retail ones", () => {
    expect(isDigitalLine({ order_id: PRIME_VIDEO_ORDER, merchant: "Amazon.com" })).toBe(true);
    expect(isDigitalLine({ order_id: "113-1", merchant: "Audible" })).toBe(true);
    for (const merchant of ["Amazon.com", "AMZN Mktp US", "AMAZON MKTPLACE PMTS", ""]) {
      expect(isDigitalLine({ order_id: "113-1", merchant })).toBe(false);
    }
  });
});

describe("transactionsPagingDone", () => {
  const upTo = (iso: string) => lines.filter(l => l.date >= iso);

  it("is done as soon as every charge has its line", () => {
    expect(transactionsPagingDone([charge("2026-11-27", 7.29)], lines.slice(0, 8))).toBe(true);
    expect(transactionsPagingDone([charge("2026-11-27", 7.29)], lines.slice(0, 7))).toBe(false);
  });

  it("reads until the oldest line is a week older than the oldest charge still without one", () => {
    const charges = UNMATCHED.map(toCharge); // the oldest unexplained: Oct 24
    expect(transactionsPagingDone(charges, upTo("2026-11-10"))).toBe(false);
    expect(transactionsPagingDone(charges, upTo("2026-10-18"))).toBe(false); // Oct 18 is not before Oct 17
    expect(transactionsPagingDone(charges, lines)).toBe(true); // reaches Sep 30
    expect(transactionsPagingDone(charges.filter(c => c.date !== "2026-10-24"), upTo("2026-11-10"))).toBe(true);
  });

  it("is not done before anything was read", () => {
    expect(transactionsPagingDone([charge("2026-11-27", 7.29)], [])).toBe(false);
  });
});

// The page as three "Next page" pages of the fixture.
function pages(): string[] {
  const all = TRANSACTIONS.split("\n");
  const at = (prefix: string) => all.findIndex(l => l.startsWith(prefix));
  return [all.slice(0, at("Nov 07")), all.slice(at("Nov 07"), at("Sep 30")), all.slice(at("Sep 30"))].map(p => p.join("\n"));
}

function fakePage(texts = pages(), details: Record<string, string> = { [SPLIT_ORDER]: SPLIT_DETAILS }) {
  let shown = 0;
  const page = {
    open: vi.fn(async () => { shown = 0; return texts[0]; }),
    next: vi.fn(async () => (shown + 1 < texts.length ? texts[++shown] : null)),
    orderDetails: vi.fn(async (id: string) => details[id] ?? null),
  } satisfies TransactionsPage;
  return page;
}

describe("readTransactionsFallback", () => {
  it("never opens the page when the order list matched every Amazon charge", async () => {
    const page = fakePage();
    const targets: ScrapeTarget[] = [
      { date: "2026-11-26", amount_usd: 52.93, whole_foods: false },
      { date: "2026-11-21", amount_usd: 19.99, whole_foods: false },
      { date: "2026-11-27", amount_usd: 35.35, whole_foods: true }, // Whole Foods charges never use the page
    ];
    expect(await readTransactionsFallback(page, targets, LIST_ORDERS)).toEqual({ read: null, unfound: [] });
    expect(page.open).not.toHaveBeenCalled();
    expect(page.next).not.toHaveBeenCalled();
    expect(page.orderDetails).not.toHaveBeenCalled();
  });

  it("reads as far as the oldest unexplained charge needs and opens only the split order's details", async () => {
    const page = fakePage();
    const { read, unfound } = await readTransactionsFallback(page, UNMATCHED, LIST_ORDERS);
    expect(page.open).toHaveBeenCalledOnce();
    expect(page.next).toHaveBeenCalledTimes(2); // down to Sep 30, past Oct 24 - 7 days
    // The catering order's total is its one charge, so the list's items do;
    // the Prime Video line needs no page at all.
    expect(page.orderDetails.mock.calls).toEqual([[SPLIT_ORDER]]);
    expect(read!.page_loads).toBe(4);
    expect(read!.readable).toBe(true);
    expect(read!.lines).toHaveLength(30);
    expect(unfound.map(t => t.amount_usd)).toEqual([35.35, 158.67]);
    expect(read!.orders.find(o => o.order_id === SPLIT_ORDER)).toEqual({
      order_id: SPLIT_ORDER, items: SPLIT_ITEMS,
      shipments: [{ items: [{ title: SPLIT_ITEMS[0], price_cents: 664 }] },
        { items: [{ title: SPLIT_ITEMS[1], price_cents: 2159 }, { title: SPLIT_ITEMS[2], price_cents: 1999 }] }],
      subtotal_cents: 4822, grand_total_cents: 5293,
    });
    expect(read!.orders.find(o => o.order_id === CATERING_ORDER)).toEqual({
      order_id: CATERING_ORDER, items: ["Catering Platter"], whole_foods: true,
    });
  });

  it("stops after the first page when the remaining charges are recent", async () => {
    const page = fakePage();
    const { unfound } = await readTransactionsFallback(page, UNMATCHED.filter(t => t.amount_usd !== 35.35), LIST_ORDERS);
    expect(page.next).not.toHaveBeenCalled();
    expect(unfound.map(t => t.amount_usd)).toEqual([158.67]);
  });

  it("opens the details of an order the list never read, once, within the cap", async () => {
    const page = fakePage();
    const targets: ScrapeTarget[] = [
      { date: "2026-11-28", amount_usd: 42.41, whole_foods: false },
      { date: "2026-11-29", amount_usd: 13.14, whole_foods: false },
    ];
    const { read } = await readTransactionsFallback(page, targets, [], { maxPages: 10, maxDetails: 1 });
    expect(page.orderDetails).toHaveBeenCalledOnce();
    expect(read!.orders).toEqual([]); // no details text for it in the fake
  });

  it("stops at the page cap, and when there is no next control", async () => {
    const capped = fakePage();
    await readTransactionsFallback(capped, UNMATCHED, LIST_ORDERS, { maxPages: 2, maxDetails: 15 });
    expect(capped.next).toHaveBeenCalledOnce();
    const single = fakePage([TRANSACTIONS.split("\n").slice(0, 40).join("\n")]);
    const { read } = await readTransactionsFallback(single, UNMATCHED, LIST_ORDERS);
    expect(single.next).toHaveBeenCalledOnce();
    expect(read!.lines.length).toBeLessThan(30);
  });

  it("reports an unreadable page and leaves every charge unexplained", async () => {
    const page = { open: vi.fn(async () => null), next: vi.fn(), orderDetails: vi.fn() };
    const { read, unfound } = await readTransactionsFallback(page, UNMATCHED, LIST_ORDERS);
    expect(read).toEqual({ readable: false, lines: [], orders: [], page_loads: 1 });
    expect(unfound).toHaveLength(6);
    expect(page.next).not.toHaveBeenCalled();
  });
});

describe("clickNextInPage", () => {
  afterEach(() => { document.body.innerHTML = ""; });

  it("clicks Amazon's next-page button, preferring it to other controls", () => {
    document.body.innerHTML = `
      <a href="#" id="more">See more</a>
      <span class="a-button"><span class="a-button-inner"><input class="a-button-input" type="submit" id="next">
        <span class="a-button-text">Next page</span></span></span>`;
    const clicks: string[] = [];
    document.getElementById("next")!.addEventListener("click", () => clicks.push("next"));
    document.getElementById("more")!.addEventListener("click", () => clicks.push("more"));
    expect(clickNextInPage()).toBe(true);
    expect(clicks).toEqual(["next"]);
  });

  it("falls back to See more, and reports a missing or disabled control", () => {
    document.body.innerHTML = `<button id="more">See more</button>`;
    const more = vi.fn();
    document.getElementById("more")!.addEventListener("click", more);
    expect(clickNextInPage()).toBe(true);
    expect(more).toHaveBeenCalledOnce();
    document.body.innerHTML = `<span class="a-button a-button-disabled"><input type="submit"><span>Next page</span></span>`;
    expect(clickNextInPage()).toBe(false);
    document.body.innerHTML = `<p>No more transactions</p>`;
    expect(clickNextInPage()).toBe(false);
  });
});
