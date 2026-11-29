// Hashed sparse features for the text classifier.
//
// Every feature is a namespaced string hashed with FNV-1a (32-bit, over
// UTF-16 code units; see codec.ts) into 2^18 buckets (hash & 0x3ffff).
// Collisions add up. Feature groups:
//   c:  char 3-5-grams of the merchant key, padded with "^" and "$"
//   w:  word unigrams and bigrams of the cleaned descriptor (lowercase,
//       letters only, single letters dropped, first 12 words). Unlike the
//       merchant key this keeps processor words such as "tst" or "sq",
//       which are themselves strong signals
//   a:  amount bucket: direction × floor(log2 |cents|)
//   x:  exact amount, only for amounts the training set saw recur
//   acct: account id
//   dom: day-of-month bucket (1-5, 6-10, 11-15, 16-20, 21-25, 26-31)
//   dir: direction (out / in)
// Values are term frequencies, L2-normalized within each group; the vector
// is then scaled so its total L2 norm is 1. Normalizing per group keeps a
// long descriptor's dozens of n-grams from drowning out the one-hot groups.
import { fnv1a32 } from "./codec.js";
import { merchantKey } from "./merchantKey.js";
import type { CatTx } from "./types.js";

export const HASH_BITS = 18;
export const NUM_BUCKETS = 1 << HASH_BITS;
const MASK = NUM_BUCKETS - 1;
const MAX_WORDS = 12;

export interface SparseVector {
  idx: Int32Array; // ascending bucket ids
  val: Float64Array;
}

export interface FeatureContext {
  // Exact amounts (signed cents) that recur in training; others get no
  // exact-amount token.
  recurringAmounts?: ReadonlySet<number>;
}

export function cleanWords(description: string): string[] {
  return description
    .toLowerCase()
    .replace(/[^a-z]+/g, " ")
    .split(" ")
    .filter((w) => w.length > 1)
    .slice(0, MAX_WORDS);
}

export function dayOfMonthBucket(date: string): number {
  const day = Number(date.slice(8, 10));
  return Math.min(5, Math.floor((Math.max(1, day) - 1) / 5));
}

export function amountBucket(amountCents: number): string {
  const dir = amountCents < 0 ? "o" : "i";
  const abs = Math.abs(amountCents);
  return `${dir}${abs === 0 ? -1 : Math.floor(Math.log2(abs))}`;
}

// The feature strings by group, before hashing. Exposed for tests and for
// anyone debugging why the classifier said what it said.
export function featureGroups(tx: CatTx, ctx: FeatureContext = {}): string[][] {
  const key = merchantKey(tx.description);
  const chars: string[] = [];
  if (key !== "") {
    const padded = `^${key}$`;
    for (let n = 3; n <= 5; n++) {
      for (let i = 0; i + n <= padded.length; i++) chars.push(`c:${padded.slice(i, i + n)}`);
    }
  }
  const words = cleanWords(tx.description);
  const wordFeatures: string[] = [];
  for (let i = 0; i < words.length; i++) {
    wordFeatures.push(`w:${words[i]}`);
    if (i + 1 < words.length) wordFeatures.push(`w:${words[i]}_${words[i + 1]}`);
  }
  const groups: string[][] = [
    chars,
    wordFeatures,
    [`a:${amountBucket(tx.amountCents)}`],
    [`acct:${String(tx.accountId)}`],
    [`dom:${dayOfMonthBucket(tx.date)}`],
    [`dir:${tx.amountCents < 0 ? "out" : "in"}`],
  ];
  if (ctx.recurringAmounts?.has(tx.amountCents)) groups.push([`x:${tx.amountCents}`]);
  return groups.filter((g) => g.length > 0);
}

export function extractFeatures(tx: CatTx, ctx: FeatureContext = {}): SparseVector {
  const groups = featureGroups(tx, ctx);
  const acc = new Map<number, number>();
  const scale = 1 / Math.sqrt(groups.length);
  for (const group of groups) {
    const counts = new Map<number, number>();
    for (const f of group) {
      const b = fnv1a32(f) & MASK;
      counts.set(b, (counts.get(b) ?? 0) + 1);
    }
    let norm = 0;
    for (const v of counts.values()) norm += v * v;
    const k = scale / Math.sqrt(norm);
    for (const [b, v] of counts) acc.set(b, (acc.get(b) ?? 0) + v * k);
  }
  const idx = Int32Array.from(acc.keys()).sort();
  const val = new Float64Array(idx.length);
  for (let i = 0; i < idx.length; i++) val[i] = acc.get(idx[i]) as number;
  return { idx, val };
}
