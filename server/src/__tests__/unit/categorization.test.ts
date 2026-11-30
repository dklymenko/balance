import { describe, it, expect } from "vitest";
import { mulberry32, NEVER_THRESHOLD, type CatTx } from "@balance/core";
import {
  categorizeWith, toCoreRule, trainingExample, trainOn, type Categorizer, type TrainingRow,
} from "../../lib/categorization.js";

const base: TrainingRow = {
  date: "2026-05-01", description: "BLUE BOTTLE", amount_fx: 500, type: "debit", account_id: 1,
  category_id: 3, category_source: "user", needs_review: false, external_id: null,
};

describe("training set", () => {
  it("never trains on a machine label still awaiting review", () => {
    for (const source of ["rule", "merchant", "model"] as const) {
      expect(trainingExample({ ...base, category_source: source, needs_review: true, external_id: "x" })).toBeNull();
      // Reviewed, the same label trains.
      expect(trainingExample({ ...base, category_source: source, needs_review: false, external_id: "x" })).not.toBeNull();
    }
    // A person's choice and legacy rows (no source) train even while Unreviewed.
    expect(trainingExample({ ...base, category_source: "user", needs_review: true, external_id: "x" })).not.toBeNull();
    expect(trainingExample({ ...base, category_source: null })).not.toBeNull();
    // Desktop: a row Cloud replicated with needs_review and a category (no
    // local source) is Cloud's machine label until reviewed.
    expect(trainingExample({ ...base, category_source: null, needs_review: true, external_id: "x" })).toBeNull();
  });

  it("weighs reviewed imports 2, everything else 1; skips transfers and uncategorized rows", () => {
    expect(trainingExample({ ...base, external_id: "simplefin:a:1" })?.weight).toBe(2);
    expect(trainingExample(base)?.weight).toBe(1);
    expect(trainingExample({ ...base, category_source: "user", needs_review: true, external_id: "x" })?.weight).toBe(1);
    expect(trainingExample({ ...base, type: "transfer" })).toBeNull();
    expect(trainingExample({ ...base, category_id: null })).toBeNull();
    expect(trainingExample(base)).toMatchObject({ amountCents: -500, accountId: 1, categoryId: 3 });
    expect(trainingExample({ ...base, type: "credit" })?.amountCents).toBe(500);
  });
});

// Descriptors that never repeat (so merchant memory is never confident) but
// share a telling first word: only the classifier can categorize them.
function tokenHistory(n: number): CatTx[] {
  const rng = mulberry32(3);
  const words = ["GROCER", "PETROL", "CINEMA"];
  const out: CatTx[] = [];
  for (let i = 0; i < n; i++) {
    const k = i % 3;
    const day = String(1 + (i % 28)).padStart(2, "0");
    const month = String(1 + Math.floor(i / (n / 10))).padStart(2, "0");
    out.push({
      date: `2026-${month}-${day}`,
      description: `${words[k]} ${Math.floor(rng() * 1e9).toString(36)} ${Math.floor(rng() * 1e9).toString(36)}`,
      amountCents: -(1000 + Math.floor(rng() * 5000)),
      accountId: 1,
      categoryId: k + 1,
    });
  }
  return out;
}

const cats = { all: [1, 2, 3], debit: [1, 2, 3] };

describe("training", () => {
  it("cold start: below 100 categorized rows there is no model and nothing reaches the threshold", () => {
    const out = trainOn(tokenHistory(90), [], cats, new Date("2026-11-01T00:00:00Z"));
    expect(out.model).toBeNull();
    expect(out.modelActive).toBe(false);
    expect(out.threshold).toBe(NEVER_THRESHOLD);
    expect(out.metrics.sources.model).toEqual({ coverage: 0, precision: 0, recall: 0 });
  });

  it("with enough history the replay picks a real threshold and the model is used", () => {
    const out = trainOn(tokenHistory(1200), [], cats, new Date("2026-11-01T00:00:00Z"));
    expect(out.model).not.toBeNull();
    expect(out.modelActive).toBe(true);
    expect(out.threshold).toBeLessThanOrEqual(1);
    expect(out.metrics.sources.model.precision).toBeGreaterThanOrEqual(0.95);
    expect(out.metrics.sources.model.coverage).toBeGreaterThan(0);

    const c: Categorizer = { rules: [], memory: out.memory, model: out.model, threshold: out.threshold, categories: cats };
    const r = categorizeWith(c, { description: "PETROL zzqx 77ab", amountCents: -2500, accountId: 1, date: "2026-11-02" });
    expect(r.prediction).toMatchObject({ categoryId: 2, source: "model" });
  });

  it("trains ~20k rows in a few seconds", () => {
    const started = Date.now();
    trainOn(tokenHistory(20_000), [], cats, new Date("2026-11-01T00:00:00Z"));
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 30_000);
});

describe("categorizeWith", () => {
  const rule = (over: Partial<Parameters<typeof toCoreRule>[0]>) => toCoreRule({
    id: 1, priority: 0, desc_contains: null, desc_starts_with: null, desc_equals: null, amount_min_cents: null,
    amount_max_cents: null, direction: null, account_id: null, set_category_id: null, set_label_ids: [], rename: null, ...over,
  });
  const c: Categorizer = {
    rules: [rule({ id: 1, desc_contains: "acme", set_category_id: 9 }), rule({ id: 2, priority: 1, desc_contains: "acme", set_category_id: 1 })],
    memory: null, model: null, threshold: NEVER_THRESHOLD,
    categories: { all: [1, 9], debit: [1] }, // 9 is an income category
  };

  it("rules always win, by priority", () => {
    expect(categorizeWith(c, { description: "ACME PAYROLL", amountCents: 1000, accountId: 1 }).prediction)
      .toMatchObject({ categoryId: 9, source: "rule", ruleId: 1, confidence: 1 });
  });

  it("an income category from a rule never lands on money out, and no lower rule takes over", () => {
    const r = categorizeWith(c, { description: "ACME REFUND", amountCents: -1000, accountId: 1 });
    expect(r.prediction.categoryId).toBeNull();
    expect(r.rule?.id).toBe(1); // its labels/rename would still apply
  });
});
