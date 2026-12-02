import { describe, expect, it } from "vitest";
import { allTargetsCovered, couldMatchWholeFoods, effectiveOldestIso, pagingDone, parseScrapeWindow } from "../scrapeWindow";

describe("parseScrapeWindow", () => {
  it("accepts an ordered inclusive window of real calendar dates", () => {
    expect(parseScrapeWindow({ oldestIso: "2024-02-29", newestIso: "2026-04-25" }))
      .toEqual({ oldestIso: "2024-02-29", newestIso: "2026-04-25" });
    expect(parseScrapeWindow({ oldestIso: "2026-04-25", newestIso: "2026-04-25" }))
      .toEqual({ oldestIso: "2026-04-25", newestIso: "2026-04-25" });
  });

  it("rejects impossible, malformed, or reversed windows", () => {
    for (const value of [
      null,
      {},
      { oldestIso: "2026-02-29", newestIso: "2026-04-25" },
      { oldestIso: "2026-13-01", newestIso: "2026-04-25" },
      { oldestIso: "2026-04-26", newestIso: "2026-04-25" },
      { oldestIso: "04/01/2026", newestIso: "2026-04-25" },
    ]) {
      expect(parseScrapeWindow(value)).toBeNull();
    }
  });
});

describe("parseScrapeWindow targets", () => {
  const base = { oldestIso: "2026-08-31", newestIso: "2026-11-29" };
  it("keeps valid targets and rejects malformed ones", () => {
    const targets = [{ date: "2026-11-29", amount_usd: 96.59, whole_foods: true }];
    expect(parseScrapeWindow({ ...base, targets })).toEqual({ ...base, targets });
    for (const bad of [[{ date: "2026-11-31", amount_usd: 1, whole_foods: true }], [{ date: "2026-11-29", amount_usd: "1", whole_foods: false }],
      [{ date: "2026-11-29", amount_usd: 1 }], "x"]) {
      expect(parseScrapeWindow({ ...base, targets: bad })).toBeNull();
    }
  });

  it("keeps the credit flag of a refund and rejects a malformed one", () => {
    const credit = [{ date: "2026-11-29", amount_usd: 43.89, whole_foods: false, credit: true }];
    expect(parseScrapeWindow({ ...base, targets: credit })).toEqual({ ...base, targets: credit });
    expect(parseScrapeWindow({ ...base, targets: [{ ...credit[0], credit: false }] }))
      .toEqual({ ...base, targets: [{ date: "2026-11-29", amount_usd: 43.89, whole_foods: false }] });
    expect(parseScrapeWindow({ ...base, targets: [{ ...credit[0], credit: "yes" }] })).toBeNull();
  });
});

describe("allTargetsCovered", () => {
  const order = (over: object) => ({ amazon_order_id: "1", order_date: "2026-11-29", amount_usd: 96.59, items: [], ...over });
  const wf = { date: "2026-11-29", amount_usd: 96.59, whole_foods: true };
  const amz = { date: "2026-11-20", amount_usd: 22.22, whole_foods: false };

  it("is true once every charge has its own order of the same amount near its date", () => {
    const orders = [order({ whole_foods: true }), order({ order_date: "2026-11-01", amount_usd: 22.22 })];
    expect(allTargetsCovered([wf, amz], orders)).toBe(true);
    expect(allTargetsCovered([wf, amz], orders.slice(0, 1))).toBe(false);
  });

  it("keeps Whole Foods and Amazon orders apart and uses each order once", () => {
    expect(allTargetsCovered([wf], [order({})])).toBe(false);
    expect(allTargetsCovered([wf, wf], [order({ whole_foods: true })])).toBe(false);
    expect(allTargetsCovered([wf], [order({ whole_foods: true, order_date: "2026-11-25" })])).toBe(false);
    expect(allTargetsCovered([wf], [order({ whole_foods: true, amount_usd: 0, needs_total: true })])).toBe(false);
  });
});

describe("targeted scraping", () => {
  const wf = (date: string, amount_usd: number) => ({ date, amount_usd, whole_foods: true });
  const amz = (date: string, amount_usd: number) => ({ date, amount_usd, whole_foods: false });
  const order = (order_date: string, amount_usd: number, extra: Record<string, unknown> = {}) =>
    ({ amazon_order_id: `o-${order_date}-${amount_usd}`, order_date, amount_usd, items: [], whole_foods: true, ...extra });

  it("reaches back only as far as the oldest charge's own matching window", () => {
    const base = { oldestIso: "2026-08-31", newestIso: "2026-11-29" };
    expect(effectiveOldestIso({ ...base, targets: [wf("2026-11-29", 96.59), wf("2026-11-20", 12)] })).toBe("2026-11-17");
    expect(effectiveOldestIso({ ...base, targets: [wf("2026-11-29", 96.59), amz("2026-11-25", 30)] })).toBe("2026-09-26");
    // Never wider than the window the app asked for, and unchanged without targets.
    expect(effectiveOldestIso({ oldestIso: "2026-11-28", newestIso: "2026-11-29", targets: [wf("2026-11-29", 1)] })).toBe("2026-11-28");
    expect(effectiveOldestIso(base)).toBe("2026-08-31");
  });

  it("stops paging once an unmatched charge is out of reach of older pages", () => {
    // An in-store purchase with no Amazon order: keep paging only while orders
    // within 3 days of it can still appear.
    const targets = [wf("2026-11-29", 96.59), wf("2026-11-27", 41.1)];
    const orders = [order("2026-11-29", 96.59)];
    expect(pagingDone(targets, orders, "2026-11-25")).toBe(false);
    expect(pagingDone(targets, orders, "2026-11-24")).toBe(false); // orders of the 24th may continue on the next page
    expect(pagingDone(targets, orders, "2026-11-23")).toBe(true);
    // Every charge matched: done at once.
    expect(pagingDone([targets[0]], orders, "2026-11-29")).toBe(true);
  });

  it("keeps paging for a second identical charge until its own order is found", () => {
    const targets = [wf("2026-11-29", 20), wf("2026-11-29", 20)];
    expect(pagingDone(targets, [order("2026-11-29", 20)], "2026-11-29")).toBe(false);
    expect(pagingDone(targets, [order("2026-11-29", 20), order("2026-11-28", 20, { amazon_order_id: "b" })], "2026-11-28")).toBe(true);
  });

  it("opens only Whole Foods orders that could match a charge", () => {
    const targets = [wf("2026-11-29", 96.59), amz("2026-11-10", 54)];
    expect(couldMatchWholeFoods(order("2026-11-29", 96.59), targets)).toBe(true);
    expect(couldMatchWholeFoods(order("2026-11-27", 96.59), targets)).toBe(true);
    expect(couldMatchWholeFoods(order("2026-11-29", 12.4), targets)).toBe(false); // other amount
    expect(couldMatchWholeFoods(order("2026-11-20", 96.59), targets)).toBe(false); // too far from the charge
    expect(couldMatchWholeFoods(order("2026-11-10", 54), targets)).toBe(false); // only Whole Foods charges count
    // No total on the card yet: worth reading its invoice only near a charge.
    expect(couldMatchWholeFoods(order("2026-11-28", 0, { needs_total: true }), targets)).toBe(true);
    expect(couldMatchWholeFoods(order("2026-11-01", 0, { needs_total: true }), targets)).toBe(false);
  });
});
