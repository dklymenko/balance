import { describe, expect, it } from "vitest";
import {
  MODEL_FORMAT,
  extractFeatures,
  featureGroups,
  fnv1a32,
  mulberry32,
  parseModel,
  predict,
  serializeModel,
  train,
  type CatTx,
} from "../src/index.js";
import { CAT, EXPENSE_IDS, INCOME_IDS, generateHousehold } from "./categorize.synth.js";

const year = generateHousehold({ seed: 3, months: 12 });
const model = train(year);
const probe = generateHousehold({ seed: 4, months: 2 });

describe("features", () => {
  it("hashes with 32-bit FNV-1a", () => {
    expect(fnv1a32("")).toBe(0x811c9dc5);
    expect(fnv1a32("a")).toBe(0xe40c292c);
    expect(fnv1a32("foobar")).toBe(0xbf9cf968);
  });

  it("builds the documented groups and a unit-length vector", () => {
    const tx: CatTx = { date: "2025-03-27", description: "TST* LUCKY DRAGON KITCHEN", amountCents: -4_250, accountId: 2 };
    const groups = featureGroups(tx, { recurringAmounts: new Set([-4_250]) });
    const flat = groups.flat();
    expect(flat).toContain("c:^lu");
    expect(flat).toContain("w:tst");
    expect(flat).toContain("w:lucky_dragon");
    expect(flat).toContain("a:o12");
    expect(flat).toContain("acct:2");
    expect(flat).toContain("dom:5");
    expect(flat).toContain("dir:out");
    expect(flat).toContain("x:-4250");
    expect(featureGroups(tx).flat()).not.toContain("x:-4250");
    const v = extractFeatures(tx);
    let norm = 0;
    for (const x of v.val) norm += x * x;
    expect(norm).toBeCloseTo(1, 2); // exactly 1 up to hash collisions
    expect([...v.idx]).toEqual([...v.idx].sort((a, b) => a - b));
  });
});

describe("model", () => {
  it("learns the household's categories", () => {
    let correct = 0;
    let total = 0;
    for (const tx of probe) {
      if (tx.trueCategoryId == null) continue;
      total++;
      if (predict(model, tx).categoryId === tx.trueCategoryId) correct++;
    }
    expect(correct / total).toBeGreaterThan(0.85);
  });

  it("renormalizes over allowedCategoryIds", () => {
    const tx = probe.find((t) => t.trueCategoryId === CAT.restaurants) as CatTx;
    const all = predict(model, tx);
    const restricted = predict(model, tx, { allowedCategoryIds: INCOME_IDS });
    expect(restricted.probabilities.map((a) => a.categoryId).sort()).toEqual([...INCOME_IDS].sort());
    expect(restricted.probabilities.reduce((s, a) => s + a.p, 0)).toBeCloseTo(1, 12);
    const p = (r: typeof all, id: number) => r.probabilities.find((a) => a.categoryId === id)?.p as number;
    expect(p(restricted, CAT.salary) / p(restricted, CAT.interest)).toBeCloseTo(p(all, CAT.salary) / p(all, CAT.interest), 6);
    expect(predict(model, tx, { allowedCategoryIds: EXPENSE_IDS }).categoryId).toBe(CAT.restaurants);
    expect(predict(model, tx, { allowedCategoryIds: [999] })).toEqual({ categoryId: null, confidence: 0, probabilities: [] });
  });

  it("round-trips through JSON with identical predictions", () => {
    const json = serializeModel(model);
    const copy = parseModel(json);
    expect(copy.format).toBe(MODEL_FORMAT);
    for (const tx of probe) expect(predict(copy, tx)).toEqual(predict(model, tx));
    expect(() => parseModel(JSON.stringify({ ...model, weights: "%%" }))).toThrow();
    expect(() => parseModel(JSON.stringify({ ...model, format: "other" }))).toThrow();
  });

  it("is deterministic for a seed", () => {
    expect(serializeModel(train(year))).toBe(serializeModel(model));
    expect(serializeModel(train(year, { seed: 2 }))).not.toBe(serializeModel(model));
  });

  it("leaves out classes with fewer than 3 examples and honours sample weights", () => {
    const base = year.filter((t) => t.categoryId != null && t.categoryId !== 99);
    const rare: CatTx[] = [
      { date: "2023-06-01", description: "ONE OFF GALLERY", amountCents: -9_900, accountId: 1, categoryId: 99 },
      { date: "2023-07-01", description: "ONE OFF GALLERY", amountCents: -9_900, accountId: 1, categoryId: 99 },
    ];
    expect(train([...base, ...rare]).classes).not.toContain(99);

    // Same descriptor, two labels: the heavier-weighted label wins.
    const tie = (w: number): CatTx[] => [
      ...Array.from({ length: 10 }, (_, i): CatTx => ({ date: `2024-01-${String(2 * i + 1).padStart(2, "0")}`, description: "MYSTERY SHOP", amountCents: -1_000, accountId: 1, categoryId: 1, weight: w })),
      ...Array.from({ length: 10 }, (_, i): CatTx => ({ date: `2024-01-${String(2 * i + 2).padStart(2, "0")}`, description: "MYSTERY SHOP", amountCents: -1_000, accountId: 1, categoryId: 2 })),
    ];
    const probeTx: CatTx = { date: "2024-02-29", description: "MYSTERY SHOP", amountCents: -1_000, accountId: 1 };
    expect(predict(train(tie(4), { minValidationRows: 1000 }), probeTx).categoryId).toBe(1);
    expect(predict(train(tie(0.25), { minValidationRows: 1000 }), probeTx).categoryId).toBe(2);
  });

  it("weights recent rows more, so a newly split category is learned quickly", () => {
    const GROCERIES = 1, HOUSEHOLD = 2;
    const day = (n: number) => new Date(Date.UTC(2023, 0, 1) + n * 86_400_000).toISOString().slice(0, 10);
    const others = year.filter((t) => t.categoryId != null && t.categoryId !== GROCERIES && t.categoryId !== HOUSEHOLD);
    const target = (d: number, categoryId: number): CatTx => ({ date: day(d), description: "TARGET T-1234 HOME GOODS", amountCents: -3_000, accountId: 1, categoryId });
    // Two years of Groceries, then the person starts using Household.
    const old = Array.from({ length: 60 }, (_, i) => target(i * 10, GROCERIES));
    const weeks = (n: number) => Array.from({ length: n }, (_, i) => target(700 + i * 7, HOUSEHOLD));
    const probeTx: CatTx = { date: day(800), description: "TARGET T-1234 HOME GOODS", amountCents: -3_000, accountId: 1 };
    const pOf = (m: ReturnType<typeof train>) => predict(m, probeTx).probabilities.find((a) => a.categoryId === HOUSEHOLD)?.p ?? 0;
    // No held-out tail pass (it also favours the newest rows): this isolates the recency weighting.
    const noTail = { minValidationRows: 100_000 };

    const fewWeeks = [...others, ...old, ...weeks(5)];
    const flat = train(fewWeeks, { ...noTail, recencyHalfLifeDays: Infinity });
    const recent = train(fewWeeks, noTail);
    expect(predict(flat, probeTx).categoryId).toBe(GROCERIES);
    expect(pOf(recent)).toBeGreaterThan(2.5 * pOf(flat));
    // About four months of consistent labels outweigh two years of old ones.
    const months = [...others, ...old, ...weeks(16)];
    expect(predict(train(months, { ...noTail, recencyHalfLifeDays: Infinity }), probeTx).categoryId).toBe(GROCERIES);
    expect(predict(train(months, noTail), probeTx).categoryId).toBe(HOUSEHOLD);
    // Still deterministic.
    expect(serializeModel(train(fewWeeks, noTail))).toBe(serializeModel(recent));
  });

  it("tells edible from non-edible Amazon items by their titles", () => {
    const GROCERIES = 1, HOUSEHOLD = 2;
    const food = ["Organic Bananas 2 lb", "Organic Whole Milk Half Gallon", "Large Brown Eggs 12 ct", "Organic Baby Spinach", "Greek Yogurt Plain", "Sourdough Bread Loaf"];
    const goods = ["Bounty Paper Towels 12 Rolls", "Charmin Toilet Paper Mega Rolls", "Tide Laundry Detergent Pods", "Dawn Dish Soap", "Glad Kitchen Trash Bags", "Clorox Disinfecting Wipes"];
    const rows: CatTx[] = [];
    for (let i = 0; i < 48; i++) {
      const date = `2025-${String(1 + (i % 12)).padStart(2, "0")}-${String(1 + (i % 27)).padStart(2, "0")}`;
      rows.push({ date, description: `AMAZON MKTPL*${100 + i} ${food[i % food.length]}`, amountCents: -(1_500 + i * 7), accountId: 1, categoryId: GROCERIES });
      rows.push({ date, description: `AMAZON MKTPL*${200 + i} ${goods[i % goods.length]}`, amountCents: -(1_600 + i * 11), accountId: 1, categoryId: HOUSEHOLD });
    }
    const m = train(rows);
    const at = (description: string) => predict(m, { date: "2026-01-10", description, amountCents: -1_999, accountId: 1 });
    expect(at("AMAZON MKTPL*ZZ999 Bounty Paper Towels 6 Rolls")).toMatchObject({ categoryId: HOUSEHOLD });
    expect(at("AMAZON MKTPL*ZZ998 Organic Bananas 3 lb")).toMatchObject({ categoryId: GROCERIES });
  });
});

// A random ledger at the size of a big household: many merchants, many
// categories, in time order.
function stress(n: number, categories: number, merchants: number, seed = 7): CatTx[] {
  const r = mulberry32(seed);
  const syl = ["ka", "lo", "mi", "ra", "zu", "pe", "to", "ni", "sa", "vo", "be", "du", "fi", "go", "ha", "je"];
  const word = () => syl[Math.floor(r() * 16)] + syl[Math.floor(r() * 16)] + syl[Math.floor(r() * 16)];
  const shops = Array.from({ length: merchants }, (_, i) => ({
    name: Array.from({ length: 2 + (i % 2) }, word).join(" ").toUpperCase(),
    categoryId: 1 + Math.floor(r() * categories),
    amount: 100 + Math.floor(r() * 20_000),
  }));
  return Array.from({ length: n }, (_, i): CatTx => {
    const m = shops[Math.floor(r() * r() * merchants)];
    const date = new Date(Date.UTC(2022, 0, 1) + Math.floor((i / n) * 1_000) * 86_400_000).toISOString().slice(0, 10);
    return {
      date,
      description: `${m.name} #${1000 + Math.floor(r() * 9000)} AUSTIN TX`,
      amountCents: -(m.amount + Math.floor(r() * 500)),
      accountId: 1 + Math.floor(r() * 3),
      categoryId: m.categoryId,
    };
  });
}

describe("model performance", () => {
  // Targets: 10k rows train in < 5 s and predict in < 1 ms per row on Node
  // 24; the bounds asserted here are generous so CI does not flake.
  it("trains 10k rows and predicts fast", () => {
    const rows = stress(10_000, 40, 800);
    const t0 = performance.now();
    const m = train(rows);
    const trainMs = performance.now() - t0;
    const t1 = performance.now();
    for (let i = 0; i < 2_000; i++) predict(m, rows[i]);
    const predictMs = (performance.now() - t1) / 2_000;
    expect(trainMs).toBeLessThan(20_000);
    expect(predictMs).toBeLessThan(5);
  }, 60_000);

  it("stays under 5 MB for 20k rows x 60 categories", () => {
    const m = train(stress(20_000, 60, 2_000), { maxEpochs: 5 });
    expect(m.classes.length).toBe(60);
    expect(serializeModel(m).length).toBeLessThan(5_000_000);
  }, 60_000);
});
