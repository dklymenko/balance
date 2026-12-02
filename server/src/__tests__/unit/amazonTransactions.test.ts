import { describe, expect, it } from "vitest";
import {
  describeLine, digitalSummary, isDigitalLine, itemsForCharge, matchChargesToLines,
  type ChargeRef, type FallbackOrder, type TransactionLine,
} from "../../lib/amazonTransactions.js";

// Matching bank charges to lines of Amazon's Transactions page, with the
// user's own unmatched charges (order numbers replaced).

const line = (date: string, amount: number, over: Partial<TransactionLine> = {}): TransactionLine => ({
  date, merchant: "AMZN Mktp US", order_id: "113-0000000-0000000", amount_cents: Math.round(amount * 100),
  status: "Charged", gift_card: false, ...over,
});
const charge = (date: string, amount: number, credit = false): ChargeRef =>
  ({ date, amountCents: Math.round(Math.abs(amount) * 100), credit });

const SPLIT = "113-2535313-2608533";
const CATERING = "111-1122721-5599818";
const LINES: TransactionLine[] = [
  line("2026-11-29", -4.99, { merchant: "Ad free for PrimeVideo", order_id: "D01-7955904-9357939" }),
  line("2026-11-29", -7.29, { order_id: SPLIT }),
  line("2026-11-27", -45.64, { order_id: SPLIT }),
  line("2026-11-26", -137.97, { merchant: "Amazon.com", order_id: CATERING }),
  line("2026-11-24", -32.87, { merchant: "Amazon.com", order_id: "113-5208918-6227503" }),
  line("2026-11-24", -65.89, { merchant: "", order_id: "113-5208918-6227503", gift_card: true }),
  line("2026-11-12", 43.89, { status: "Refunded", order_id: "113-6434274-9161289" }),
  line("2026-10-19", -43.89, { order_id: "113-6434274-9161289" }),
  line("2026-10-18", -43.89, { merchant: "Amazon.com", order_id: "113-1320175-1666652" }),
];

const SPLIT_ORDER: FallbackOrder = {
  order_id: SPLIT,
  items: ["Kids Rash Guard Hoodie", "Women's Sun Hoodie", "Boys Rash Guard Set"],
  shipments: [
    { items: [{ title: "Kids Rash Guard Hoodie", price_cents: 664 }] },
    { items: [{ title: "Women's Sun Hoodie", price_cents: 2159 }, { title: "Boys Rash Guard Set", price_cents: 1999 }] },
  ],
  subtotal_cents: 4822,
  grand_total_cents: 5293,
};

function matched(charges: ChargeRef[], lines = LINES) {
  const m = matchChargesToLines(charges, lines);
  return charges.map((_, i) => (m.has(i) ? lines[m.get(i)!] : null));
}

describe("matchChargesToLines", () => {
  it("matches the user's charges and leaves the one that is not on Amazon", () => {
    const got = matched([
      charge("2026-11-29", 4.99), charge("2026-11-27", 7.29), charge("2026-11-26", 45.64),
      charge("2026-11-26", 137.97), charge("2026-10-24", 35.35), charge("2026-11-26", 158.67),
    ]);
    expect(got.map(l => l?.order_id ?? null)).toEqual(["D01-7955904-9357939", SPLIT, SPLIT, CATERING, null, null]);
    expect(got[1]!.amount_cents).toBe(-729);
    expect(got[2]!.amount_cents).toBe(-4564);
  });

  it("ignores gift card payments", () => {
    expect(matched([charge("2026-11-24", 65.89)])).toEqual([null]);
  });

  it("allows 5 days in either direction", () => {
    expect(matched([charge("2026-12-04", 4.99)])[0]).not.toBeNull();
    expect(matched([charge("2026-11-24", 4.99)])[0]).not.toBeNull();
    expect(matched([charge("2026-12-05", 4.99)])).toEqual([null]);
    expect(matched([charge("2026-11-23", 4.99)])).toEqual([null]);
  });

  it("uses each line once, closest date first", () => {
    const got = matched([charge("2026-10-21", 43.89), charge("2026-10-19", 43.89), charge("2026-10-18", 43.89)]);
    expect(got.map(l => l?.date ?? null)).toEqual([null, "2026-10-19", "2026-10-18"]);
  });

  it("matches a refunded line only to a bank credit", () => {
    expect(matched([charge("2026-11-13", 43.89)])).toEqual([null]);
    expect(matched([charge("2026-11-13", 43.89, true)])[0]?.status).toBe("Refunded");
  });
});

describe("itemsForCharge", () => {
  it("picks the shipment a part of the order paid for", () => {
    expect(itemsForCharge(SPLIT_ORDER, 729)).toEqual(["Kids Rash Guard Hoodie"]);
    expect(itemsForCharge(SPLIT_ORDER, 4564)).toEqual(["Women's Sun Hoodie", "Boys Rash Guard Set"]);
  });

  it("keeps every item for the whole total, an amount no shipment explains, or no shipment details", () => {
    expect(itemsForCharge(SPLIT_ORDER, 5293)).toEqual(SPLIT_ORDER.items);
    expect(itemsForCharge(SPLIT_ORDER, 3287)).toEqual(SPLIT_ORDER.items);
    expect(itemsForCharge({ order_id: SPLIT, items: ["A", "B"] }, 729)).toEqual(["A", "B"]);
  });

  it("keeps every item when two choices would fit", () => {
    const even: FallbackOrder = {
      order_id: "1", items: ["A", "B"], subtotal_cents: 2000, grand_total_cents: 2000,
      shipments: [{ items: [{ title: "A", price_cents: 1000 }] }, { items: [{ title: "B", price_cents: 1000 }] }],
    };
    expect(itemsForCharge(even, 1000)).toEqual(["A", "B"]);
  });
});

describe("describeLine", () => {
  const orders = new Map<string, FallbackOrder>([
    [SPLIT, SPLIT_ORDER],
    [CATERING, { order_id: CATERING, items: [], whole_foods: true }],
  ]);

  it("names a digital charge after its merchant, with no items and no order", () => {
    expect(describeLine(LINES[0], 499, orders)).toEqual({ line: LINES[0], items: [], summary: "Prime Video ad-free" });
    expect(digitalSummary("Audible  Membership")).toBe("Audible Membership");
    expect(isDigitalLine({ order_id: "113-1", merchant: "AMAZON MKTPLACE PMTS" })).toBe(false);
  });

  it("gives a retail charge its order's items, by shipment", () => {
    expect(describeLine(LINES[1], 729, orders)).toEqual({ line: LINES[1], items: ["Kids Rash Guard Hoodie"] });
  });

  it("falls back to the order when its items are unknown", () => {
    expect(describeLine(LINES[3], 13797, orders)?.summary).toBe("Whole Foods Market order");
    expect(describeLine(LINES[4], 3287, orders)?.summary).toBe("Amazon order 113-5208918-6227503");
    expect(describeLine({ ...LINES[4], order_id: null }, 3287, orders)).toBeNull();
  });
});
