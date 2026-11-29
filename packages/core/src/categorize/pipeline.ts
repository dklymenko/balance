// The categorization pipeline. First confident answer wins:
//   1. Transaction Rules (the user's own; always win)
//   2. merchant memory (this household's history for the merchant); a
//      merchant that is usually split gets no category, only a split
//      suggestion (never an automatic split)
//   3. text classifier, only at or above the replay-chosen threshold
//   4. otherwise no category: the row stays uncategorized for review, with
//      the best candidates as suggestions
import {
  memoryDistribution, memorySplitSuggestion, memorySuggestions, predictFromMemory, type MerchantMemory, type MemoryPredictOptions,
} from "./merchantMemory.js";
import { predict, type Model } from "./model.js";
import { matchRules, type TransactionRule } from "./rules.js";
import type { Alternative, CatTx, Prediction } from "./types.js";

// Below this many categorized rows the classifier is not used at all.
export const MIN_MODEL_ROWS = 100;
// The "never apply" threshold chooseThreshold falls back to.
export const NEVER_THRESHOLD = 1.01;

export interface CategorizeOptions {
  rules?: readonly TransactionRule[];
  memory?: MerchantMemory | null;
  model?: Model | null;
  modelThreshold?: number; // default NEVER_THRESHOLD: the model only suggests
  allowedCategoryIds?: readonly number[];
  memoryOpts?: Omit<MemoryPredictOptions, "allowedCategoryIds">;
}

export interface ModelUsabilityStats {
  categorizedCount: number; // categorized rows in the household's history
  modelThreshold: number; // from chooseThreshold
}

// Cold start: the classifier is used only with enough history and a real
// (non-fallback) threshold.
export function isModelUsable(stats: ModelUsabilityStats): boolean {
  return stats.categorizedCount >= MIN_MODEL_ROWS && stats.modelThreshold <= 1;
}

// The best `n` candidates across sources, each at its highest score. The
// `keep` categories (memory's top and the merchant's newest labels) always
// make the cut, so a category with only a few examples is still offered.
function topAlternatives(lists: readonly (readonly Alternative[])[], keep: readonly Alternative[] = [], n = 3): Alternative[] {
  const best = new Map<number, number>();
  for (const list of lists) {
    for (const a of list) best.set(a.categoryId, Math.max(best.get(a.categoryId) ?? 0, a.p));
  }
  const ranked = [...best.entries()]
    .map(([categoryId, p]) => ({ categoryId, p }))
    .sort((a, b) => b.p - a.p || a.categoryId - b.categoryId);
  const kept = new Set(keep.slice(0, n).map((a) => a.categoryId));
  const out = ranked.filter((a) => kept.has(a.categoryId));
  for (const a of ranked) if (out.length < n && !kept.has(a.categoryId)) out.push(a);
  return out.sort((a, b) => b.p - a.p || a.categoryId - b.categoryId);
}

export function categorize(tx: CatTx, opts: CategorizeOptions = {}): Prediction {
  const allowedCategoryIds = opts.allowedCategoryIds;

  if (opts.rules && opts.rules.length > 0) {
    const rule = matchRules(tx, opts.rules);
    if (rule && rule.set.categoryId != null) {
      return { categoryId: rule.set.categoryId, source: "rule", confidence: 1, ruleId: rule.id };
    }
  }

  let memoryAlternatives: Alternative[] = [];
  let memoryKeep: Alternative[] = [];
  if (opts.memory) {
    const split = memorySplitSuggestion(tx, opts.memory, allowedCategoryIds);
    if (split) return { categoryId: null, source: null, confidence: 0, alternatives: [], suggestSplit: split };
    const m = predictFromMemory(tx, opts.memory, { ...opts.memoryOpts, allowedCategoryIds });
    if (m.categoryId != null) return m;
    const dist = memoryDistribution(tx, opts.memory, allowedCategoryIds);
    memoryAlternatives = dist.ranked;
    memoryKeep = memorySuggestions(dist).filter(
      (a) => a.categoryId === dist.ranked[0]?.categoryId || dist.recent.includes(a.categoryId),
    );
  }

  let modelAlternatives: Alternative[] = [];
  if (opts.model) {
    const p = predict(opts.model, tx, { allowedCategoryIds });
    const threshold = opts.modelThreshold ?? NEVER_THRESHOLD;
    if (p.categoryId != null && p.confidence >= threshold) {
      return { categoryId: p.categoryId, source: "model", confidence: p.confidence, alternatives: p.probabilities.slice(0, 3) };
    }
    modelAlternatives = p.probabilities;
  }

  const alternatives = topAlternatives([memoryAlternatives, modelAlternatives], memoryKeep);
  return { categoryId: null, source: null, confidence: alternatives[0]?.p ?? 0, alternatives };
}
