// Replay: how well would the pipeline have done on this household's own
// history? Walk forward month by month, train merchant memory and the model
// on everything before the month, predict the month, and compare. The model
// curve then picks the confidence threshold the pipeline applies.
import { buildMerchantMemory, memoryConfident, memoryDistribution, type MerchantMemoryOptions, type MemoryPredictOptions } from "./merchantMemory.js";
import { predict, train, type Model, type TrainOptions } from "./model.js";
import { MIN_MODEL_ROWS, NEVER_THRESHOLD } from "./pipeline.js";
import { matchRules, type TransactionRule } from "./rules.js";
import type { CatTx } from "./types.js";

export interface ReplayOptions {
  rules?: readonly TransactionRule[];
  memory?: Pick<MerchantMemoryOptions, "halfLifeDays"> & Omit<MemoryPredictOptions, "allowedCategoryIds">;
  model?: TrainOptions;
  minModelRows?: number; // default MIN_MODEL_ROWS: cold start for the model
  warmupMonths?: number; // default 1: leading months used only for training
  retrainEveryMonths?: number; // default 1
  targetPrecision?: number; // default 0.95
  minSupport?: number; // default 50
  // The category to score against. Defaults to tx.categoryId; tests with a
  // synthetic ground truth can pass the clean label here.
  truth?: (tx: CatTx) => number | null | undefined;
  allowedCategoryIds?: (tx: CatTx) => readonly number[] | undefined;
}

export interface ReplayRecord {
  index: number; // position in the input history
  date: string;
  actual: number;
  rule: { categoryId: number; ruleId: string | number } | null;
  memory: { categoryId: number | null; share: number; n: number };
  memoryConfident: boolean;
  model: { categoryId: number | null; confidence: number } | null;
}

export interface CurvePoint {
  threshold: number; // apply when confidence >= threshold
  support: number; // rows applied at this threshold
  correct: number;
  precision: number; // correct / support
  coverage: number; // support / all replayed rows
}

export interface SourceStats {
  applied: number;
  correct: number;
  coverage: number; // applied / rows
  precision: number; // correct / applied (0 when nothing applied)
  recall: number; // correct / rows
}

export interface ReplayReport {
  rows: number; // replayed rows with a known category
  records: ReplayRecord[];
  curves: { rule: CurvePoint[]; merchant: CurvePoint[]; model: CurvePoint[] };
  modelThreshold: number;
  bySource: { rule: SourceStats; merchant: SourceStats; model: SourceStats };
  overall: SourceStats; // rules + memory + model at modelThreshold
  memoryAlone: SourceStats; // merchant memory with no rules or model
}

export interface ThresholdOptions {
  targetPrecision?: number; // default 0.95
  minSupport?: number; // default 50
}

// Cumulative precision/coverage by confidence, one point per distinct
// confidence, highest threshold first.
export function precisionCurve(scored: readonly { confidence: number; correct: boolean }[], total: number): CurvePoint[] {
  const sorted = scored.slice().sort((a, b) => b.confidence - a.confidence);
  const points: CurvePoint[] = [];
  let support = 0;
  let correct = 0;
  for (let i = 0; i < sorted.length; i++) {
    support++;
    if (sorted[i].correct) correct++;
    if (i + 1 < sorted.length && sorted[i + 1].confidence === sorted[i].confidence) continue;
    points.push({
      threshold: sorted[i].confidence,
      support,
      correct,
      precision: correct / support,
      coverage: total > 0 ? support / total : 0,
    });
  }
  return points;
}

// The lowest threshold whose cumulative precision reaches the target with at
// least `minSupport` rows behind it; NEVER_THRESHOLD (1.01) when none does.
export function chooseThreshold(curve: readonly CurvePoint[], opts: ThresholdOptions = {}): number {
  const target = opts.targetPrecision ?? 0.95;
  const minSupport = opts.minSupport ?? 50;
  let best = NEVER_THRESHOLD;
  for (const pt of curve) {
    if (pt.support >= minSupport && pt.precision >= target && pt.threshold < best) best = pt.threshold;
  }
  return best;
}

function stats(applied: number, correct: number, rows: number): SourceStats {
  return {
    applied,
    correct,
    coverage: rows > 0 ? applied / rows : 0,
    precision: applied > 0 ? correct / applied : 0,
    recall: rows > 0 ? correct / rows : 0,
  };
}

function monthStart(date: string): string {
  return `${date.slice(0, 7)}-01`;
}

export function replay(history: readonly CatTx[], opts: ReplayOptions = {}): ReplayReport {
  const rules = opts.rules ?? [];
  const minCount = opts.memory?.minCount ?? 2;
  const minShare = opts.memory?.minShare ?? 0.9;
  const minModelRows = opts.minModelRows ?? MIN_MODEL_ROWS;
  const warmupMonths = opts.warmupMonths ?? 1;
  const retrainEvery = Math.max(1, opts.retrainEveryMonths ?? 1);
  const truth = opts.truth ?? ((tx: CatTx) => tx.categoryId);

  const rows = history
    .map((tx, index) => ({ tx, index }))
    .sort((a, b) => (a.tx.date < b.tx.date ? -1 : a.tx.date > b.tx.date ? 1 : a.index - b.index));
  const months = [...new Set(rows.map((r) => monthStart(r.tx.date)))];

  const records: ReplayRecord[] = [];
  let model: Model | null = null;
  let cursor = 0; // rows before the current month
  for (let mi = 0; mi < months.length; mi++) {
    const start = months[mi];
    while (cursor < rows.length && rows[cursor].tx.date < start) cursor++;
    let end = cursor;
    while (end < rows.length && monthStart(rows[end].tx.date) === start) end++;
    if (mi < warmupMonths) continue;

    const prior = rows.slice(0, cursor).map((r) => r.tx);
    const memory = buildMerchantMemory(prior, { halfLifeDays: opts.memory?.halfLifeDays, asOf: start });
    const categorized = prior.filter((tx) => tx.categoryId != null).length;
    if ((mi - warmupMonths) % retrainEvery === 0) {
      model = categorized >= minModelRows ? train(prior, opts.model) : null;
    }

    for (let r = cursor; r < end; r++) {
      const { tx, index } = rows[r];
      const actual = truth(tx);
      if (actual == null) continue;
      const allowed = opts.allowedCategoryIds?.(tx);
      const rule = rules.length > 0 ? matchRules(tx, rules) : null;
      const dist = memoryDistribution(tx, memory, allowed);
      const top = dist.ranked[0];
      const mp = model ? predict(model, tx, { allowedCategoryIds: allowed }) : null;
      records.push({
        index,
        date: tx.date,
        actual,
        rule: rule && rule.set.categoryId != null ? { categoryId: rule.set.categoryId, ruleId: rule.id } : null,
        memory: { categoryId: top ? top.categoryId : null, share: top ? top.p : 0, n: dist.n },
        memoryConfident: memoryConfident(dist, { minCount, minShare, agreeRecent: opts.memory?.agreeRecent }),
        model: mp ? { categoryId: mp.categoryId, confidence: mp.confidence } : null,
      });
    }
  }

  const total = records.length;
  const ruleRows = records.filter((r) => r.rule);
  const memoryRows = records.filter((r) => !r.rule && r.memory.categoryId != null && r.memory.n >= minCount);
  const modelRows = records.filter((r) => !r.rule && !r.memoryConfident && r.model && r.model.categoryId != null);

  const curves = {
    rule: precisionCurve(ruleRows.map((r) => ({ confidence: 1, correct: r.rule!.categoryId === r.actual })), total),
    merchant: precisionCurve(memoryRows.map((r) => ({ confidence: r.memory.share, correct: r.memory.categoryId === r.actual })), total),
    model: precisionCurve(modelRows.map((r) => ({ confidence: r.model!.confidence, correct: r.model!.categoryId === r.actual })), total),
  };
  const modelThreshold = chooseThreshold(curves.model, { targetPrecision: opts.targetPrecision, minSupport: opts.minSupport });

  let ruleApplied = 0, ruleCorrect = 0, memApplied = 0, memCorrect = 0, modelApplied = 0, modelCorrect = 0;
  let aloneApplied = 0, aloneCorrect = 0;
  for (const r of records) {
    if (r.memoryConfident) {
      aloneApplied++;
      if (r.memory.categoryId === r.actual) aloneCorrect++;
    }
    if (r.rule) {
      ruleApplied++;
      if (r.rule.categoryId === r.actual) ruleCorrect++;
    } else if (r.memoryConfident) {
      memApplied++;
      if (r.memory.categoryId === r.actual) memCorrect++;
    } else if (r.model && r.model.categoryId != null && r.model.confidence >= modelThreshold) {
      modelApplied++;
      if (r.model.categoryId === r.actual) modelCorrect++;
    }
  }

  return {
    rows: total,
    records,
    curves,
    modelThreshold,
    bySource: {
      rule: stats(ruleApplied, ruleCorrect, total),
      merchant: stats(memApplied, memCorrect, total),
      model: stats(modelApplied, modelCorrect, total),
    },
    overall: stats(ruleApplied + memApplied + modelApplied, ruleCorrect + memCorrect + modelCorrect, total),
    memoryAlone: stats(aloneApplied, aloneCorrect, total),
  };
}
