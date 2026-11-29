// Merchant memory: per merchant key, how this household categorized it,
// weighted by sample weight and recency. Plain JSON, so an edition can cache
// it next to the ledger.
import { dayNumber } from "./codec.js";
import { merchantKey } from "./merchantKey.js";
import type { Alternative, CatTx, Prediction } from "./types.js";

export interface MerchantStats {
  // Sum of sample weights (no recency decay): how much evidence there is.
  n: number;
  // categoryId -> sample weight × recency decay: who the evidence points to.
  c: Record<string, number>;
  // The most recent labels' category ids, newest first (up to
  // RECENT_LABELS; ties on a date keep history order). Absent in memory
  // built before it existed: treated as agreeing.
  r?: number[];
  // Split Transactions (absent in memory built before them): t = rows seen
  // (unweighted, split or not), s = how many were split, sc = categoryId ->
  // how many split rows had a part in it.
  t?: number;
  s?: number;
  sc?: Record<string, number>;
}

// A merchant is "usually split" when at least this share of its rows, and
// at least this many, were split. The pipeline then suggests a split (up
// to MAX_SPLIT_SUGGESTIONS categories) instead of one category.
export const USUALLY_SPLIT_SHARE = 0.5;
export const USUALLY_SPLIT_MIN_COUNT = 3;
export const MAX_SPLIT_SUGGESTIONS = 6;

// How many of a merchant's newest labels are kept to check agreement.
export const RECENT_LABELS = 3;

export interface MerchantMemory {
  version: 1;
  asOf: string; // YYYY-MM-DD the decay is measured from
  halfLifeDays: number;
  merchants: Record<string, MerchantStats>;
}

export interface MerchantMemoryOptions {
  halfLifeDays?: number; // default 365
  asOf?: string; // default: the newest date in history
}

export interface MemoryPredictOptions {
  minCount?: number; // default 2: weighted occurrences required
  minShare?: number; // default 0.9: top category's share of the decayed weight
  // default 3: the merchant's newest this-many labels must all be the top
  // category. One recent different label (say a category is being split:
  // Groceries vs Household at Target) stops auto-applying until the person
  // is consistent again. 0 turns the check off.
  agreeRecent?: number;
  allowedCategoryIds?: readonly number[];
}

// Six significant digits keep the JSON short without changing any decision.
function round(x: number): number {
  return Number(x.toPrecision(6));
}

export function buildMerchantMemory(history: readonly CatTx[], opts: MerchantMemoryOptions = {}): MerchantMemory {
  const halfLifeDays = opts.halfLifeDays ?? 365;
  let asOf = opts.asOf;
  if (asOf === undefined) {
    asOf = "0000-01-01";
    for (const tx of history) if (tx.date > asOf) asOf = tx.date;
  }
  const asOfDay = dayNumber(asOf);
  const merchants: Record<string, MerchantStats> = {};
  const recent = new Map<string, { date: string; i: number; id: number }[]>();
  for (let i = 0; i < history.length; i++) {
    const tx = history[i];
    const parts = tx.splits?.length ? tx.splits.filter((p) => p.categoryId != null && p.amountCents > 0) : null;
    if (parts ? parts.length === 0 : tx.categoryId == null) continue;
    const w = tx.weight ?? 1;
    if (!(w > 0)) continue;
    const key = merchantKey(tx.description);
    if (key === "") continue;
    const age = Math.max(0, asOfDay - dayNumber(tx.date));
    const decayed = w * Math.pow(0.5, age / halfLifeDays);
    const m = (merchants[key] ??= { n: 0, c: {} });
    m.n += w;
    m.t = (m.t ?? 0) + 1;
    let label: number;
    if (parts) {
      // Each part counts for its category in proportion to its share of
      // the amount; the largest part stands for the row among the newest
      // labels.
      const total = parts.reduce((sum, p) => sum + p.amountCents, 0);
      const sc = (m.sc ??= {});
      m.s = (m.s ?? 0) + 1;
      const seen = new Set<number>();
      let largest = parts[0];
      for (const p of parts) {
        const id = String(p.categoryId);
        m.c[id] = (m.c[id] ?? 0) + decayed * (p.amountCents / total);
        if (!seen.has(p.categoryId as number)) sc[id] = (sc[id] ?? 0) + 1;
        seen.add(p.categoryId as number);
        if (p.amountCents > largest.amountCents) largest = p;
      }
      label = largest.categoryId as number;
    } else {
      const id = String(tx.categoryId);
      m.c[id] = (m.c[id] ?? 0) + decayed;
      label = tx.categoryId as number;
    }
    const list = recent.get(key) ?? [];
    list.push({ date: tx.date, i, id: label });
    if (list.length > 4 * RECENT_LABELS) keepNewest(list);
    recent.set(key, list);
  }
  for (const [key, m] of Object.entries(merchants)) {
    m.r = keepNewest(recent.get(key) ?? []).map((e) => e.id);
    m.n = round(m.n);
    for (const id of Object.keys(m.c)) m.c[id] = round(m.c[id]);
  }
  return { version: 1, asOf, halfLifeDays, merchants };
}

// Newest first, trimmed in place to RECENT_LABELS.
function keepNewest(list: { date: string; i: number; id: number }[]) {
  list.sort((a, b) => (a.date > b.date ? -1 : a.date < b.date ? 1 : b.i - a.i));
  list.length = Math.min(list.length, RECENT_LABELS);
  return list;
}

// Categories for a merchant ranked by share of its decayed weight. Shares
// are over all categories, so mass on categories the caller disallows still
// counts against the allowed ones.
export function memoryDistribution(
  tx: Pick<CatTx, "description">,
  memory: MerchantMemory,
  allowedCategoryIds?: readonly number[],
): { n: number; ranked: Alternative[]; recent: number[] } {
  const m = memory.merchants[merchantKey(tx.description)];
  if (!m) return { n: 0, ranked: [], recent: [] };
  const recent = m.r ?? [];
  let total = 0;
  for (const v of Object.values(m.c)) total += v;
  if (!(total > 0)) return { n: m.n, ranked: [], recent };
  const allowed = allowedCategoryIds ? new Set(allowedCategoryIds) : null;
  const ranked: Alternative[] = [];
  for (const [id, v] of Object.entries(m.c)) {
    const categoryId = Number(id);
    if (allowed && !allowed.has(categoryId)) continue;
    ranked.push({ categoryId, p: v / total });
  }
  ranked.sort((a, b) => b.p - a.p || a.categoryId - b.categoryId);
  return { n: m.n, ranked, recent };
}

// The memory decision, shared with replay: enough evidence, a dominant top
// category, and the newest labels all agreeing with it.
export function memoryConfident(
  dist: { n: number; ranked: readonly Alternative[]; recent: readonly number[] },
  opts: Omit<MemoryPredictOptions, "allowedCategoryIds"> = {},
): boolean {
  const top = dist.ranked[0];
  if (!top || dist.n < (opts.minCount ?? 2) || top.p < (opts.minShare ?? 0.9)) return false;
  const k = opts.agreeRecent ?? RECENT_LABELS;
  return dist.recent.slice(0, k).every((id) => id === top.categoryId);
}

// Suggestions from memory: the ranked categories, but with every category
// among the newest labels kept in the top `n` even when it has few examples
// (a category the person just started using at this merchant should be
// offered next to the old one).
export function memorySuggestions(
  dist: { ranked: readonly Alternative[]; recent: readonly number[] },
  n = 3,
): Alternative[] {
  const byId = new Map(dist.ranked.map((a) => [a.categoryId, a]));
  const out: Alternative[] = [];
  const add = (a: Alternative | undefined) => {
    if (a && out.length < n && !out.some((o) => o.categoryId === a.categoryId)) out.push(a);
  };
  add(dist.ranked[0]);
  for (const id of dist.recent) add(byId.get(id));
  for (const a of dist.ranked) add(a);
  return out.sort((a, b) => b.p - a.p || a.categoryId - b.categoryId);
}

// Confident only when the merchant has at least `minCount` weighted
// occurrences, the top category holds at least `minShare` and the newest
// `agreeRecent` labels are all that category; confidence is that share.
// Otherwise categoryId is null and confidence is the top share.
export function predictFromMemory(tx: Pick<CatTx, "description">, memory: MerchantMemory, opts: MemoryPredictOptions = {}): Prediction {
  const dist = memoryDistribution(tx, memory, opts.allowedCategoryIds);
  const top = dist.ranked[0];
  const alternatives = memorySuggestions(dist);
  if (top && memoryConfident(dist, opts)) {
    return { categoryId: top.categoryId, source: "merchant", confidence: top.p, alternatives };
  }
  return { categoryId: null, source: null, confidence: top ? top.p : 0, alternatives };
}

// The merchant's split history: share of its rows that were split, and
// how many.
export function merchantSplitStats(
  tx: Pick<CatTx, "description">,
  memory: MerchantMemory,
): { splitShare: number; splitCount: number } {
  const m = memory.merchants[merchantKey(tx.description)];
  const splitCount = m?.s ?? 0;
  const seen = m?.t ?? 0;
  return { splitShare: seen > 0 ? splitCount / seen : 0, splitCount };
}

// For a usually-split merchant, its split categories (allowed ones only),
// most frequent first, at most MAX_SPLIT_SUGGESTIONS; otherwise null. Also
// null when fewer than two allowed categories remain.
export function memorySplitSuggestion(
  tx: Pick<CatTx, "description">,
  memory: MerchantMemory,
  allowedCategoryIds?: readonly number[],
): { categories: number[] } | null {
  const { splitShare, splitCount } = merchantSplitStats(tx, memory);
  if (splitCount < USUALLY_SPLIT_MIN_COUNT || splitShare < USUALLY_SPLIT_SHARE) return null;
  const sc = memory.merchants[merchantKey(tx.description)]?.sc ?? {};
  const allowed = allowedCategoryIds ? new Set(allowedCategoryIds) : null;
  const categories = Object.entries(sc)
    .map(([id, count]) => ({ id: Number(id), count }))
    .filter((e) => !allowed || allowed.has(e.id))
    .sort((a, b) => b.count - a.count || a.id - b.id)
    .slice(0, MAX_SPLIT_SUGGESTIONS)
    .map((e) => e.id);
  return categories.length >= 2 ? { categories } : null;
}
