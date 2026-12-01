import { describe, expect, it } from "vitest";
import { allTargetsCovered, parseScrapeWindow } from "../scrapeWindow";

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
