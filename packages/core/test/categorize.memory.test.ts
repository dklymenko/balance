import { describe, expect, it } from "vitest";
import { buildMerchantMemory, categorize, predictFromMemory, type CatTx } from "../src/index.js";

const row = (date: string, description: string, categoryId: number | null, weight?: number): CatTx => ({
  date,
  description,
  amountCents: -500,
  accountId: 1,
  categoryId,
  ...(weight !== undefined ? { weight } : {}),
});

describe("merchant memory", () => {
  it("needs minCount occurrences before it is confident", () => {
    const one = buildMerchantMemory([row("2025-01-02", "STARBUCKS #1 SEATTLE WA", 3)]);
    expect(predictFromMemory({ description: "STARBUCKS #2 PORTLAND OR" }, one)).toMatchObject({ categoryId: null, source: null, confidence: 1 });
    const two = buildMerchantMemory([row("2025-01-02", "STARBUCKS #1 SEATTLE WA", 3), row("2025-01-09", "STARBUCKS STORE 00002", 3)]);
    expect(predictFromMemory({ description: "STARBUCKS #2 PORTLAND OR" }, two)).toMatchObject({ categoryId: 3, source: "merchant", confidence: 1 });
    expect(predictFromMemory({ description: "STARBUCKS" }, two, { minCount: 3 }).categoryId).toBeNull();
  });

  it("needs the top category to hold minShare", () => {
    // The odd label is the oldest, so the newest three agree (see the
    // agreement rule below) and only the share decides.
    const history = [
      row("2024-12-31", "COSTCO WHSE #0123", 10),
      ...Array.from({ length: 9 }, (_, i) => row(`2025-01-${String(i + 1).padStart(2, "0")}`, "COSTCO WHSE #0123", 1)),
    ];
    const memory = buildMerchantMemory(history, { halfLifeDays: 1e9 });
    const p = predictFromMemory({ description: "COSTCO WHSE #1049" }, memory);
    expect(p.categoryId).toBe(1);
    expect(p.confidence).toBeCloseTo(0.9, 6);
    expect(predictFromMemory({ description: "COSTCO WHSE" }, memory, { minShare: 0.95 })).toMatchObject({ categoryId: null });
    expect(predictFromMemory({ description: "COSTCO WHSE" }, memory, { allowedCategoryIds: [10] })).toMatchObject({ categoryId: null });
  });

  it("weights recent and human-reviewed rows more", () => {
    // Recategorized from Restaurants (2) to Coffee (3) a year ago.
    const history = [
      ...Array.from({ length: 6 }, (_, i) => row(`2023-0${i + 1}-15`, "BLUE BOTTLE COFFEE", 2)),
      ...Array.from({ length: 4 }, (_, i) => row(`2025-0${i + 1}-15`, "BLUE BOTTLE COFFEE", 3)),
    ];
    const memory = buildMerchantMemory(history, { halfLifeDays: 90, asOf: "2025-05-01" });
    expect(predictFromMemory({ description: "SQ *BLUE BOTTLE COFFEE" }, memory).categoryId).toBe(3);
    expect(memory.merchants["blue bottle coffee"].n).toBe(10);

    const weighted = buildMerchantMemory([row("2025-01-01", "HULU", 11, 2), row("2025-01-01", "HULU", 14)], { halfLifeDays: 1e9 });
    // Same-day disagreeing labels would fail the agreement rule; this checks the weighting alone.
    expect(predictFromMemory({ description: "HULU" }, weighted, { minShare: 0.6, agreeRecent: 0 })).toMatchObject({ categoryId: 11 });
  });

  it("ignores uncategorized rows and is plain JSON", () => {
    const memory = buildMerchantMemory([row("2025-01-01", "ONLINE TRANSFER TO SAV", null), row("2025-02-01", "NETFLIX.COM", 11), row("2025-03-01", "NETFLIX.COM", 11)]);
    expect(memory.asOf).toBe("2025-03-01");
    expect(Object.keys(memory.merchants)).toEqual(["netflix"]);
    const copy = JSON.parse(JSON.stringify(memory));
    expect(copy).toEqual(memory);
    expect(predictFromMemory({ description: "NETFLIX.COM 866" }, copy)).toEqual(predictFromMemory({ description: "NETFLIX.COM 866" }, memory));
  });

  describe("splitting a category at a mixed merchant", () => {
    const GROCERIES = 1, HOUSEHOLD = 2, DINING = 3;
    const day = (n: number) => new Date(Date.UTC(2023, 0, 1) + n * 86400_000).toISOString().slice(0, 10);
    // 50 Groceries rows over two years, then the person starts using Household.
    const old = Array.from({ length: 50 }, (_, i) => row(day(i * 14), "TARGET 00012345 MINNEAPOLIS MN", GROCERIES));
    const recent = (start: number, ids: number[]) => ids.map((id, i) => row(day(start + i * 3), "TARGET T-1234", id));
    const at = (h: CatTx[]) => buildMerchantMemory(h, { asOf: h[h.length - 1].date });

    it("stops auto-applying after recent labels disagree, and offers both categories", () => {
      const history = [...old, ...recent(720, [HOUSEHOLD, HOUSEHOLD, HOUSEHOLD])];
      const memory = at(history);
      expect(memory.merchants.target.r).toEqual([HOUSEHOLD, HOUSEHOLD, HOUSEHOLD]);
      const p = predictFromMemory({ description: "TARGET 00099999" }, memory);
      expect(p).toMatchObject({ categoryId: null, source: null });
      expect(p.alternatives!.map((a) => a.categoryId).sort()).toEqual([GROCERIES, HOUSEHOLD]);
      // Without the agreement rule the old majority would still win.
      expect(predictFromMemory({ description: "TARGET" }, memory, { agreeRecent: 0, minShare: 0.8 }).categoryId).toBe(GROCERIES);

      // The pipeline keeps the new category among the suggestions even when
      // other candidates outscore it.
      const c = categorize({ date: day(735), description: "TARGET 00099999", amountCents: -2500, accountId: 1 }, {
        memory: buildMerchantMemory([...history, row(day(700), "TARGET", DINING), row(day(701), "TARGET", 4), row(day(702), "TARGET", 5)], { asOf: day(735) }),
      });
      expect(c.categoryId).toBeNull();
      expect(c.alternatives!.map((a) => a.categoryId)).toContain(HOUSEHOLD);
      expect(c.alternatives!.map((a) => a.categoryId)).toContain(GROCERIES);
    });

    it("one different recent label is enough; three consistent labels resume memory", () => {
      const once = [...old, ...recent(720, [HOUSEHOLD])];
      expect(predictFromMemory({ description: "TARGET" }, at(once)).categoryId).toBeNull();
      const twoBack = [...once, ...recent(730, [GROCERIES, GROCERIES])];
      expect(predictFromMemory({ description: "TARGET" }, at(twoBack)).categoryId).toBeNull();
      const consistent = [...once, ...recent(730, [GROCERIES, GROCERIES, GROCERIES])];
      expect(predictFromMemory({ description: "TARGET" }, at(consistent))).toMatchObject({ categoryId: GROCERIES, source: "merchant" });
    });

    it("orders recent labels by date, not by input order", () => {
      const shuffled = [...recent(720, [HOUSEHOLD]), ...old];
      expect(at(shuffled.slice().sort((a, b) => (a.date < b.date ? -1 : 1))).merchants.target.r).toEqual([HOUSEHOLD, GROCERIES, GROCERIES]);
      expect(buildMerchantMemory(shuffled).merchants.target.r).toEqual([HOUSEHOLD, GROCERIES, GROCERIES]);
    });
  });
});
