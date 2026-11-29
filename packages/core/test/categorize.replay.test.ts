import { describe, expect, it } from "vitest";
import {
  MIN_MODEL_ROWS,
  NEVER_THRESHOLD,
  buildMerchantMemory,
  categorize,
  chooseThreshold,
  isModelUsable,
  precisionCurve,
  replay,
  train,
  type CatTx,
  type TransactionRule,
} from "../src/index.js";
import { CAT, EXPENSE_IDS, INCOME_IDS, generateHousehold, type SynthTx } from "./categorize.synth.js";

const allowed = (tx: CatTx) => (tx.amountCents > 0 ? INCOME_IDS : EXPENSE_IDS);

describe("pipeline", () => {
  const history = generateHousehold({ seed: 5, months: 12, noise: 0 });
  const memory = buildMerchantMemory(history);
  const model = train(history);
  const tx = (description: string, amountCents = -1_500): CatTx => ({ date: "2024-01-20", description, amountCents, accountId: 2 });

  it("lets rules win, then merchant memory, then a confident model", () => {
    const rules: TransactionRule[] = [
      { id: "coffee-is-fun", priority: 1, match: { descriptionContains: "starbucks" }, set: { categoryId: CAT.entertainment } },
      { id: "label-only", priority: 0, match: { descriptionContains: "netflix" }, set: { labelIds: [4] } },
    ];
    const opts = { rules, memory, model, modelThreshold: 0.5, allowedCategoryIds: EXPENSE_IDS };
    expect(categorize(tx("STARBUCKS STORE 01234 BROOKLYN NY"), opts)).toMatchObject({ categoryId: CAT.entertainment, source: "rule", confidence: 1, ruleId: "coffee-is-fun" });
    // A rule that sets no category does not decide the category.
    expect(categorize(tx("NETFLIX.COM NETFLIX.COM CA"), opts)).toMatchObject({ categoryId: CAT.subscriptions, source: "merchant" });
    expect(categorize(tx("STARBUCKS STORE 01234 BROOKLYN NY"), { ...opts, rules: [] })).toMatchObject({ categoryId: CAT.coffee, source: "merchant" });
    // Never seen: only the model knows "TST*" places are restaurants.
    const unseen = categorize(tx("TST* GOLDEN WHISK KITCHEN", -4_800), opts);
    expect(unseen).toMatchObject({ categoryId: CAT.restaurants, source: "model" });
    expect(unseen.confidence).toBeGreaterThanOrEqual(0.5);
  });

  it("returns no category with suggestions when nothing is confident", () => {
    const p = categorize(tx("TST* GOLDEN WHISK KITCHEN", -4_800), { memory, model, modelThreshold: NEVER_THRESHOLD, allowedCategoryIds: EXPENSE_IDS });
    expect(p.categoryId).toBeNull();
    expect(p.source).toBeNull();
    expect(p.alternatives).toHaveLength(3);
    expect(p.alternatives?.[0].categoryId).toBe(CAT.restaurants);
    expect(p.confidence).toBe(p.alternatives?.[0].p);
    expect(categorize(tx("ANYTHING"), {})).toEqual({ categoryId: null, source: null, confidence: 0, alternatives: [] });
  });
});

describe("thresholds and cold start", () => {
  it("picks the lowest threshold that keeps precision with enough support", () => {
    const scored = [
      ...Array.from({ length: 60 }, (_, i) => ({ confidence: 0.99 - i * 0.001, correct: true })),
      ...Array.from({ length: 40 }, (_, i) => ({ confidence: 0.9 - i * 0.001, correct: i % 10 !== 0 })),
      ...Array.from({ length: 40 }, (_, i) => ({ confidence: 0.5 - i * 0.001, correct: i % 2 === 0 })),
    ];
    const curve = precisionCurve(scored, 200);
    expect(curve[0]).toMatchObject({ threshold: 0.99, support: 1, precision: 1, coverage: 1 / 200 });
    const t = chooseThreshold(curve);
    // Cumulative: the 100 rows down to 0.861 hold 96%, which still absorbs
    // the first three rows of the 50% band (98/103 = 0.951).
    expect(t).toBeCloseTo(0.498, 6);
    expect(chooseThreshold(curve, { targetPrecision: 0.999 })).toBeCloseTo(0.931, 6);
    expect(chooseThreshold(curve, { minSupport: 500 })).toBe(NEVER_THRESHOLD);
    expect(chooseThreshold([])).toBe(NEVER_THRESHOLD);
  });

  it("uses the model only with enough history and a real threshold", () => {
    expect(isModelUsable({ categorizedCount: MIN_MODEL_ROWS - 1, modelThreshold: 0.8 })).toBe(false);
    expect(isModelUsable({ categorizedCount: MIN_MODEL_ROWS, modelThreshold: 0.8 })).toBe(true);
    expect(isModelUsable({ categorizedCount: 5_000, modelThreshold: NEVER_THRESHOLD })).toBe(false);
    // Two months of a new household: too little to train, so replay never
    // applies the model.
    const r = replay(generateHousehold({ seed: 9, months: 2 }));
    expect(r.records.every((rec) => rec.model === null)).toBe(true);
    expect(r.modelThreshold).toBe(NEVER_THRESHOLD);
  });
});

describe("replay on a synthetic household", () => {
  // Three years, 5% label noise. Precision is scored against the generator's
  // clean labels: scored against the noisy labels themselves, no predictor
  // can beat ~95% (1 - noise), so a 0.95 target would be a coin flip.
  const history: SynthTx[] = generateHousehold({ seed: 42 });
  const rules: TransactionRule[] = [{ id: 1, priority: 0, match: { descriptionContains: "avalon communities" }, set: { categoryId: CAT.rent } }];

  it("reaches 95% precision with at least 70% coverage, beyond what memory alone covers", () => {
    const r = replay(history, { rules, truth: (tx) => (tx as SynthTx).trueCategoryId, allowedCategoryIds: allowed });
    expect(r.rows).toBeGreaterThan(2_000);
    expect(r.modelThreshold).toBeLessThanOrEqual(1);
    expect(r.overall.precision).toBeGreaterThanOrEqual(0.95);
    expect(r.overall.coverage).toBeGreaterThanOrEqual(0.7);
    expect(r.bySource.rule.applied).toBeGreaterThan(30);
    expect(r.bySource.model.applied).toBeGreaterThan(0);
    expect(r.memoryAlone.precision).toBeGreaterThan(r.overall.precision);
    expect(r.memoryAlone.coverage).toBeLessThan(r.overall.coverage);
    expect(r.overall.recall).toBeCloseTo(r.overall.precision * r.overall.coverage, 12);
  }, 60_000);

  it("stays useful when scored against the noisy labels", () => {
    const r = replay(history, { allowedCategoryIds: allowed, targetPrecision: 0.92 });
    expect(r.overall.precision).toBeGreaterThanOrEqual(0.92);
    expect(r.overall.coverage).toBeGreaterThanOrEqual(0.7);
    expect(r.memoryAlone.coverage).toBeLessThan(r.overall.coverage);
  }, 60_000);
});
