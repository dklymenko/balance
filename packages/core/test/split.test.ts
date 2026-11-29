import { describe, expect, it } from "vitest";
import {
  allocateUsdCents, buildMerchantMemory, categorize, merchantSplitStats, splitPartsError, train,
  validateEntityData, type CatTx,
} from "../src/index.js";

const plain = (date: string, categoryId: number): CatTx =>
  ({ date, description: "COSTCO WHSE #123", amountCents: -20000, accountId: 1, categoryId });
const split = (date: string, parts: [number, number][]): CatTx => ({
  date, description: "COSTCO WHSE #456", amountCents: -20000, accountId: 1, categoryId: null,
  splits: parts.map(([categoryId, amountCents]) => ({ categoryId, amountCents })),
});

describe("split parts", () => {
  it("validates structure", () => {
    expect(splitPartsError(1000, "debit", [{ amount_fx: 600 }, { amount_fx: 400 }])).toBeNull();
    expect(splitPartsError(1000, "debit", [{ amount_fx: 600 }, { amount_fx: 300 }])).toMatch(/add up/);
    expect(splitPartsError(1000, "debit", [{ amount_fx: 1000 }])).toMatch(/at least 2/);
    expect(splitPartsError(1000, "transfer", [{ amount_fx: 500 }, { amount_fx: 500 }])).toMatch(/Transfers/);
    expect(splitPartsError(1000, "debit", [{ amount_fx: 1001 }, { amount_fx: -1 }])).toMatch(/positive/);
  });

  it("allocates USD by largest remainder, summing exactly", () => {
    expect(allocateUsdCents([3333, 3333, 3334], 1000)).toEqual([333, 333, 334]);
    expect(allocateUsdCents([1, 1, 1], 100)).toEqual([34, 33, 33]);
    const parts = [12345, 6789, 1, 99999];
    const usd = allocateUsdCents(parts, 87_654);
    expect(usd.reduce((a, b) => a + b, 0)).toBe(87_654);
    expect(allocateUsdCents([2_000_000_000, 147_483_647], 2_147_483_647).reduce((a, b) => a + b, 0)).toBe(2_147_483_647);
  });

  it("validates splits on the sync wire only when present", () => {
    const base = {
      account_uuid: "a1", category_uuid: null, date: "2025-01-01", description: "", amount_fx: 1000, exchange_rate: 1,
      type: "debit", transfer_group_id: null, transfer_direction: null, exclude_from_reports: false, tag_uuids: [],
      created_at: "2025-01-01T00:00:00.000Z", updated_at: "2025-01-01T00:00:00.000Z",
    };
    expect(() => validateEntityData("transaction", base)).not.toThrow();
    expect(() => validateEntityData("transaction", { ...base, splits: [] })).not.toThrow();
    const ok = [{ category_uuid: "c1", amount_fx: 600 }, { category_uuid: null, amount_fx: 400 }];
    expect(() => validateEntityData("transaction", { ...base, splits: ok })).not.toThrow();
    expect(() => validateEntityData("transaction", { ...base, splits: ok.slice(0, 1) })).toThrow(/split/);
    expect(() => validateEntityData("transaction", { ...base, category_uuid: "c1", splits: ok })).toThrow(/split/);
    expect(() => validateEntityData("transaction", { ...base, splits: [{ category_uuid: 3, amount_fx: 1000 }] })).toThrow(/splits/);
  });
});

describe("split transactions in categorization", () => {
  it("memory counts each part by its share of the amount", () => {
    const m = buildMerchantMemory([split("2025-01-01", [[1, 15000], [2, 5000]])], { halfLifeDays: 1e9 });
    const stats = Object.values(m.merchants)[0];
    expect(stats.c).toEqual({ 1: 0.75, 2: 0.25 });
    expect(stats.s).toBe(1);
    expect(stats.t).toBe(1);
  });

  it("suggests a split for a usually-split merchant, never a category", () => {
    const history = [
      plain("2025-01-01", 1),
      split("2025-02-01", [[1, 10000], [2, 6000], [3, 4000]]),
      split("2025-03-01", [[1, 10000], [3, 10000]]),
      split("2025-04-01", [[1, 15000], [3, 5000]]),
    ];
    const two = buildMerchantMemory(history.slice(0, 3));
    expect(categorize(plain("2025-05-01", 1), { memory: two }).suggestSplit).toBeUndefined();

    const memory = buildMerchantMemory(history);
    expect(merchantSplitStats(plain("2025-05-01", 1), memory)).toEqual({ splitShare: 0.75, splitCount: 3 });
    const p = categorize(plain("2025-05-01", 1), { memory });
    expect(p.categoryId).toBeNull();
    expect(p.suggestSplit).toEqual({ categories: [1, 3, 2] });
    // Disallowed categories are dropped from the suggestion.
    expect(categorize(plain("2025-05-01", 1), { memory, allowedCategoryIds: [1, 2] }).suggestSplit).toEqual({ categories: [1, 2] });
  });

  it("not usually split below half the rows", () => {
    const history = [
      ...["2025-01-01", "2025-01-02", "2025-01-03", "2025-01-04"].map((d) => plain(d, 1)),
      ...["2025-02-01", "2025-02-02", "2025-02-03"].map((d) => split(d, [[1, 10000], [2, 10000]])),
    ];
    expect(categorize(plain("2025-05-01", 1), { memory: buildMerchantMemory(history) }).suggestSplit).toBeUndefined();
  });

  it("the classifier never trains on split rows", () => {
    const rows: CatTx[] = [];
    for (let i = 0; i < 30; i++) rows.push({ ...plain("2025-01-01", 1), description: `SAFEWAY ${i}` });
    for (let i = 0; i < 30; i++) rows.push({ ...split("2025-01-02", [[2, 10000], [3, 10000]]), categoryId: 2 });
    const model = train(rows);
    expect(model.classes).toEqual([1]);
    expect(model.trainedRows).toBe(30);
  });
});
