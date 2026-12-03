import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  matchWholeFoodsOrders, parseWholeFoodsOrder, proposeWholeFoodsSplit, type ChargeRef,
} from "../../lib/wholeFoods.js";

const FIXTURES = resolve(__dirname, "../../../../desktop/src/__tests__/fixtures/wholefoods");
const fixture = (name: string) => readFileSync(resolve(FIXTURES, name), "utf8");
const NOV25 = parseWholeFoodsOrder(fixture("order-113-2286523-7450608.txt"));
const NOV28 = parseWholeFoodsOrder(fixture("order-113-3165285-2086601.txt"));
const COLLAPSED = parseWholeFoodsOrder(fixture("order-113-3165285-2086601.collapsed.txt"));
const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0);

const FOOD = 1;
const GROCERIES = 2;
const nonFood = /scrub daddy|dish soap/i;

describe("parseWholeFoodsOrder", () => {
  it("reads every item of the Nov 25 order, with weights, tare, promotions and an ASINLESS id", () => {
    expect(NOV25.date).toBe("2026-11-25");
    expect(NOV25.complete).toBe(true);
    expect(NOV25.items).toHaveLength(17); // 18 lines minus the Bag Fee
    expect(NOV25.bagCount).toBe(2);
    expect(sum(NOV25.items.map(i => i.priceCents))).toBe(10216);
    expect(NOV25.items[0]).toEqual({ title: "Organic Heirloom Tomatoes", priceCents: 1000, quantity: 1.67, unit: "lb", promoCents: 0 });
    expect(NOV25.items.find(i => i.title.startsWith("Clover Sonoma"))).toMatchObject({ priceCents: 998, quantity: 2, unit: "each", promoCents: 400 });
    expect(NOV25.items.find(i => i.title.startsWith("Organic Zucchini"))).toMatchObject({ promoCents: 190, quantity: 2.39, unit: "lb" });
    expect(NOV25.items.at(-1)).toMatchObject({ title: "Organic Yellow Potato", priceCents: 834, quantity: 3.1, unit: "lb" });
  });

  it("reads the expanded Nov 28 order", () => {
    expect(NOV28.date).toBe("2026-11-28");
    expect(NOV28.complete).toBe(true);
    expect(NOV28.items.map(i => i.title)).toHaveLength(5);
    expect(NOV28.bagCount).toBe(1);
    expect(sum(NOV28.items.map(i => i.priceCents))).toBe(4375);
  });

  it("reports the collapsed view as incomplete", () => {
    expect(COLLAPSED.complete).toBe(false);
    expect(COLLAPSED.items).toHaveLength(3);
    expect(COLLAPSED.bagCount).toBe(0);
  });

  it("tolerates extra lines and finds an order id when the page shows one", () => {
    const parsed = parseWholeFoodsOrder([
      "Order # 113-1111111-2222222", "Purchased on Monday, December 1, 2026", "Items in your order",
      "B000000001-0", "Bananas", "Sold by weight", "$1.00", "Qty: 1 @ $1.00 each",
      "_ASINLESS_99:-1", "Bread", "$4.00", "Qty: 1 @ $4.00 each", "Collapse", "Order summary", "$5.00",
    ].join("\n"));
    expect(parsed).toMatchObject({ orderId: "113-1111111-2222222", date: "2026-12-01", complete: true });
    expect(parsed.items.map(i => [i.title, i.priceCents])).toEqual([["Bananas", 100], ["Bread", 400]]);
  });
});

describe("proposeWholeFoodsSplit", () => {
  const byTitle = (title: string) => (nonFood.test(title) ? GROCERIES : FOOD);

  it("reproduces the Nov 25 order exactly: bag fee spread, tax on the two non-food items", () => {
    const p = proposeWholeFoodsSplit({
      items: NOV25.items, totalCents: 10311, bagCount: NOV25.bagCount, categorize: byTitle, taxedCategoryIds: [GROCERIES],
    });
    expect(p).toMatchObject({ itemsCents: 10216, bagFeeCents: 20, taxCents: 75, taxSpread: "taxed" });
    // Food 9443 + 18.49 bag = 9461.49; Groceries 773 + 1.51 bag + 75 tax = 849.51.
    expect(p.parts).toEqual([
      { categoryId: FOOD, amountCents: 9461, subtotalCents: 9443, itemCount: 15 },
      { categoryId: GROCERIES, amountCents: 850, subtotalCents: 773, itemCount: 2 },
    ]);
  });

  it("reproduces the Nov 28 order exactly (one bag, no tax)", () => {
    const p = proposeWholeFoodsSplit({
      items: NOV28.items, totalCents: 4385, bagCount: 1, categorize: () => FOOD, taxedCategoryIds: [GROCERIES],
    });
    expect(p.taxSpread).toBe("none");
    expect(p.parts).toEqual([{ categoryId: FOOD, amountCents: 4385, subtotalCents: 4375, itemCount: 5 }]);
  });

  it("rounds with largest remainder so three equal parts still add up", () => {
    const items = [{ title: "a", priceCents: 100 }, { title: "b", priceCents: 100 }, { title: "c", priceCents: 100 }];
    const p = proposeWholeFoodsSplit({ items, totalCents: 301, categorize: (_t, i) => i + 1, taxedCategoryIds: [] });
    expect(sum(p.parts.map(x => x.amountCents))).toBe(301);
    expect(p.parts.map(x => x.amountCents).sort()).toEqual([100, 100, 101]);
  });

  it("spreads the tax across every part when no part is taxed", () => {
    const p = proposeWholeFoodsSplit({
      items: NOV25.items, totalCents: 10311, bagCount: 2, categorize: byTitle, taxedCategoryIds: [],
    });
    expect(p.taxSpread).toBe("all");
    expect(sum(p.parts.map(x => x.amountCents))).toBe(10311);
    // 95 cents of bag + tax in proportion to 9443 : 773.
    expect(p.parts.map(x => x.amountCents)).toEqual([9531, 780]);
  });

  it("falls back to spreading when the implied rate on taxed items is implausible", () => {
    const items = [{ title: "food", priceCents: 9000 }, { title: "soap", priceCents: 1000 }];
    const p = proposeWholeFoodsSplit({
      items, totalCents: 10500, categorize: t => (t === "soap" ? GROCERIES : FOOD), taxedCategoryIds: [GROCERIES],
    });
    expect(p.taxSpread).toBe("all"); // 500 / 1000 = 50%
    expect(p.parts.map(x => x.amountCents)).toEqual([9450, 1050]);
  });

  it("spreads a negative difference (an order-level discount) across all parts", () => {
    const items = [{ title: "food", priceCents: 1000 }, { title: "soap", priceCents: 1000 }];
    const p = proposeWholeFoodsSplit({
      items, totalCents: 1900, categorize: t => (t === "soap" ? GROCERIES : FOOD), taxedCategoryIds: [GROCERIES],
    });
    expect(p.parts.map(x => x.amountCents)).toEqual([950, 950]);
  });

  it("puts items without a category into a last, uncategorized part", () => {
    const p = proposeWholeFoodsSplit({
      items: NOV25.items, totalCents: 10311, bagCount: 2,
      categorize: t => (nonFood.test(t) ? null : FOOD), taxedCategoryIds: [GROCERIES],
    });
    expect(p.parts.map(x => x.categoryId)).toEqual([FOOD, null]);
    expect(p.parts[1].itemCount).toBe(2);
    expect(sum(p.parts.map(x => x.amountCents))).toBe(10311);
  });
});

describe("matchWholeFoodsOrders", () => {
  const charge = (over: Partial<ChargeRef>): ChargeRef => ({
    id: 1, date: "2026-11-26", description: "Whole Foods", amountCents: 10311, type: "debit", pending: false, split: false, ...over,
  });
  const order = { orderId: "113-2286523-7450608", date: "2026-11-25", totalCents: 10311 };

  it("matches on equal amount and a date within 3 days, on any account and descriptor", () => {
    expect(matchWholeFoodsOrders([order], [charge({ description: "WHOLEFDS PAL #10234", date: "2026-11-28" })])).toHaveLength(1);
    expect(matchWholeFoodsOrders([order], [charge({ description: "WFM PALO ALTO" })])).toHaveLength(1);
    expect(matchWholeFoodsOrders([order], [charge({ date: "2026-11-29" })])).toHaveLength(0);
    expect(matchWholeFoodsOrders([order], [charge({ amountCents: 10312 })])).toHaveLength(0);
    expect(matchWholeFoodsOrders([order], [charge({ description: "Safeway" })])).toHaveLength(0);
  });

  it("never matches a split or transfer charge", () => {
    expect(matchWholeFoodsOrders([order], [charge({ split: true })])).toHaveLength(0);
    expect(matchWholeFoodsOrders([order], [charge({ type: "transfer" })])).toHaveLength(0);
    expect(matchWholeFoodsOrders([order], [charge({ split: true, pending: true })])).toHaveLength(0);
  });

  it("matches a pending charge of exactly the order total", () => {
    expect(matchWholeFoodsOrders([order], [charge({ pending: true })])).toHaveLength(1);
    expect(matchWholeFoodsOrders([order], [charge({ pending: true, amountCents: 10310 })])).toHaveLength(0);
  });

  it("pairs each order with one charge, the closest date first", () => {
    const a = { ...order, orderId: "A" };
    const b = { ...order, orderId: "B", date: "2026-11-27" };
    const pairs = matchWholeFoodsOrders([a, b], [charge({ id: 1, date: "2026-11-28" }), charge({ id: 2, date: "2026-11-25" })]);
    expect(pairs.map(p => [p.order.orderId, p.charge.id]).sort()).toEqual([["A", 2], ["B", 1]]);
  });
});

// The current order-details page has no product-ID lines: each item is its
// title, price and "Qty:" lines. Real page text from three orders; each list
// adds up to the amount the card was charged.
describe("parseWholeFoodsOrder on the current page layout (no product IDs)", () => {
  const cents = (o: ReturnType<typeof parseWholeFoodsOrder>) => o.items.reduce((a, i) => a + i.priceCents, 0);

  it("reads every item of an expanded order that ends with Collapse", () => {
    const o = parseWholeFoodsOrder(fixture("current-page-4-items-collapse.txt"));
    expect(o.complete).toBe(true);
    expect(o.date).toBe("2026-11-27");
    expect(o.items.map(i => [i.title.slice(0, 30), i.priceCents, i.quantity, i.unit])).toEqual([
      ["Straus Family Creamery Organic", 799, 1, "each"],
      ["Organic Blueberries, 1 Pint", 699, 1, "each"],
      ["Straus Family Creamery Organic", 1099, 1, "each"],
      ["365 by Whole Foods Market, Org", 549, 1, "each"],
    ]);
    expect(cents(o)).toBe(3146);
  });

  it("reads items sold by weight, with Tare Weight lines", () => {
    const o = parseWholeFoodsOrder(fixture("current-page-weighed-items.txt"));
    expect(o.complete).toBe(true);
    expect(o.items.map(i => [i.priceCents, i.quantity, i.unit])).toEqual([[1338, 2, "each"], [237, 2.39, "lb"]]);
    expect(cents(o)).toBe(1575);
  });

  it("treats a short list without a Collapse control as complete", () => {
    const o = parseWholeFoodsOrder(fixture("current-page-no-collapse.txt"));
    expect(o.complete).toBe(true);
    expect(o.items).toHaveLength(3);
    expect(cents(o)).toBe(3535);
  });

  it("is incomplete while the page still offers View all items", () => {
    const text = fixture("current-page-4-items-collapse.txt").replace("Collapse", "View all items");
    expect(parseWholeFoodsOrder(text).complete).toBe(false);
  });
});
