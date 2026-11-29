// Text classifier: multinomial logistic regression over hashed features
// (features.ts), trained per household with AdaGrad.
//
// Training: rows sorted by date; the newest `validationFraction` is held out
// and per-example AdaGrad (L2-regularized, sample-weighted, seeded shuffle)
// runs until the weighted validation log-loss stops improving for `patience`
// epochs. The best epoch's weights are restored and then take one pass over
// the held-out tail in date order, so the newest rows (the most relevant
// ones) are learned without a second full fit. Too little history to
// validate: a fixed `defaultEpochs` over everything. Classes with fewer than
// `minClassCount` rows are left out; rules and merchant memory handle those.
// Sample weights decay with age (half-life `recencyHalfLifeDays` before the
// newest labelled row), so a category the person just started using is
// suggested within weeks and applied within months, not outvoted by years
// of older labels.
//
// Serialization ("balance-logreg-q8"): the Model object is itself plain
// JSON. Only buckets with a weight of at least `pruneBelow` in some class are
// kept. Their ids are delta-encoded LEB128 varints (base64); each kept bucket
// is a row of one int8 weight per class (base64, row-major) with a float32
// row scale (base64, little-endian): weight = q × scale. `train` returns the
// quantized model, so a JSON round trip predicts identically to the original.
import { dayNumber, decodeDeltaVarints, decodeFloat32LE, encodeDeltaVarints, encodeFloat32LE, fromBase64, mulberry32, toBase64 } from "./codec.js";
import { HASH_BITS, NUM_BUCKETS, extractFeatures, type SparseVector } from "./features.js";
import type { Alternative, CatTx } from "./types.js";

export const MODEL_FORMAT = "balance-logreg-q8";

export interface Model {
  format: typeof MODEL_FORMAT;
  version: 1;
  hashBits: number;
  classes: number[]; // categoryIds, ascending
  bias: number[]; // one per class
  rows: number; // kept buckets
  buckets: string; // base64 delta varints, ascending bucket ids
  scales: string; // base64 float32 LE, one per row
  weights: string; // base64 int8, rows × classes
  recurringAmounts: number[]; // signed cents that get an exact-amount feature
  trainedRows: number;
  epochs: number;
}

export interface TrainOptions {
  seed?: number; // default 1
  maxEpochs?: number; // default 20
  defaultEpochs?: number; // default 8, used when history is too small to validate
  learningRate?: number; // default 0.4 (AdaGrad step)
  l2?: number; // default 1e-5, per update on the touched weights
  validationFraction?: number; // default 0.1, newest rows
  minValidationRows?: number; // default 20
  patience?: number; // default 2
  minClassCount?: number; // default 3
  minAmountRepeats?: number; // default 3: an amount recurs from this many rows
  maxRecurringAmounts?: number; // default 256
  pruneBelow?: number; // default 1e-3
  // default 180: a row's sample weight halves every this-many days before
  // the newest labelled row, so a newly split category is learned quickly.
  // Infinity turns it off.
  recencyHalfLifeDays?: number;
}

export interface ModelPrediction {
  categoryId: number | null;
  confidence: number;
  probabilities: Alternative[]; // descending
}

export interface PredictOptions {
  // Renormalize over these classes only (e.g. expense vs income categories).
  allowedCategoryIds?: readonly number[];
}

interface Example {
  f: Int32Array; // local feature ids
  v: Float64Array;
  y: number; // class index
  w: number;
}

function byDate<T extends { tx: CatTx; i: number }>(a: T, b: T): number {
  return a.tx.date < b.tx.date ? -1 : a.tx.date > b.tx.date ? 1 : a.i - b.i;
}

const GRAD_EPS = 1e-4;
// Early stopping counts an epoch as better only when it cuts the validation
// log-loss by at least this fraction.
const MIN_IMPROVEMENT = 0.002;

class Trainer {
  readonly W: Float64Array;
  readonly GW: Float64Array;
  readonly b: Float64Array;
  readonly Gb: Float64Array;
  private readonly p: Float64Array;
  private readonly g: Float64Array;
  private readonly active: Int32Array;

  clone(): Trainer {
    const c = new Trainer(this.F, this.K, this.lr, this.l2);
    c.W.set(this.W);
    c.GW.set(this.GW);
    c.b.set(this.b);
    c.Gb.set(this.Gb);
    return c;
  }

  constructor(readonly F: number, readonly K: number, readonly lr: number, readonly l2: number) {
    this.W = new Float64Array(F * K);
    this.GW = new Float64Array(F * K);
    this.b = new Float64Array(K);
    this.Gb = new Float64Array(K);
    this.p = new Float64Array(K);
    this.g = new Float64Array(K);
    this.active = new Int32Array(K);
  }

  probs(ex: Example): Float64Array {
    const { K, W, b, p } = this;
    for (let k = 0; k < K; k++) p[k] = b[k];
    for (let j = 0; j < ex.f.length; j++) {
      const base = ex.f[j] * K;
      const v = ex.v[j];
      for (let k = 0; k < K; k++) p[k] += v * W[base + k];
    }
    let max = -Infinity;
    for (let k = 0; k < K; k++) if (p[k] > max) max = p[k];
    let sum = 0;
    for (let k = 0; k < K; k++) {
      p[k] = Math.exp(p[k] - max);
      sum += p[k];
    }
    for (let k = 0; k < K; k++) p[k] /= sum;
    return p;
  }

  step(ex: Example): void {
    const { K, W, GW, b, Gb, g, lr, l2 } = this;
    const p = this.probs(ex);
    // Classes whose gradient is negligible (p ~ 0 for a wrong class, p ~ 1
    // for the right one) are skipped, L2 included: most of K, most of the
    // time, once the model has learned a little.
    const active = this.active;
    let na = 0;
    for (let k = 0; k < K; k++) {
      g[k] = ex.w * (p[k] - (k === ex.y ? 1 : 0));
      if (g[k] > GRAD_EPS || g[k] < -GRAD_EPS) active[na++] = k;
    }
    for (let a = 0; a < na; a++) {
      const k = active[a];
      Gb[k] += g[k] * g[k];
      b[k] -= (lr * g[k]) / Math.sqrt(Gb[k]);
    }
    for (let j = 0; j < ex.f.length; j++) {
      const base = ex.f[j] * K;
      const v = ex.v[j];
      for (let a = 0; a < na; a++) {
        const k = active[a];
        const i = base + k;
        const grad = g[k] * v + l2 * W[i];
        if (grad === 0) continue;
        GW[i] += grad * grad;
        W[i] -= (lr * grad) / Math.sqrt(GW[i]);
      }
    }
  }

  epoch(examples: readonly Example[], order: Int32Array, rng: () => number): void {
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const t = order[i];
      order[i] = order[j];
      order[j] = t;
    }
    for (let i = 0; i < order.length; i++) this.step(examples[order[i]]);
  }

  logLoss(examples: readonly Example[]): number {
    let loss = 0;
    let weight = 0;
    for (const ex of examples) {
      const p = this.probs(ex);
      loss += ex.w * -Math.log(Math.max(p[ex.y], 1e-15));
      weight += ex.w;
    }
    return weight > 0 ? loss / weight : 0;
  }
}

function recurringAmounts(rows: readonly CatTx[], minRepeats: number, max: number): number[] {
  const counts = new Map<number, number>();
  for (const tx of rows) counts.set(tx.amountCents, (counts.get(tx.amountCents) ?? 0) + 1);
  return [...counts.entries()]
    .filter(([, c]) => c >= minRepeats)
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .slice(0, max)
    .map(([amount]) => amount)
    .sort((a, b) => a - b);
}

function sig(x: number): number {
  return Number(x.toPrecision(7));
}

export function train(history: readonly CatTx[], opts: TrainOptions = {}): Model {
  const seed = opts.seed ?? 1;
  const maxEpochs = opts.maxEpochs ?? 20;
  const defaultEpochs = opts.defaultEpochs ?? 8;
  const lr = opts.learningRate ?? 0.4;
  const l2 = opts.l2 ?? 1e-5;
  const validationFraction = opts.validationFraction ?? 0.1;
  const minValidationRows = opts.minValidationRows ?? 20;
  const patience = opts.patience ?? 2;
  const minClassCount = opts.minClassCount ?? 3;
  const pruneBelow = opts.pruneBelow ?? 1e-3;
  const halfLife = opts.recencyHalfLifeDays ?? 180;

  const labelled = history
    .map((tx, i) => ({ tx, i }))
    .filter(({ tx }) => tx.categoryId != null && !tx.splits?.length && (tx.weight ?? 1) > 0);
  const classCounts = new Map<number, number>();
  for (const { tx } of labelled) classCounts.set(tx.categoryId as number, (classCounts.get(tx.categoryId as number) ?? 0) + 1);
  const classes = [...classCounts.entries()].filter(([, c]) => c >= minClassCount).map(([id]) => id).sort((a, b) => a - b);
  const classIndex = new Map(classes.map((id, k) => [id, k]));
  const rows = labelled.filter(({ tx }) => classIndex.has(tx.categoryId as number)).sort(byDate);

  let newest = "0000-01-01";
  for (const { tx } of rows) if (tx.date > newest) newest = tx.date;
  const newestDay = dayNumber(newest);
  const recency = (tx: CatTx) =>
    Number.isFinite(halfLife) && halfLife > 0 ? Math.pow(0.5, Math.max(0, newestDay - dayNumber(tx.date)) / halfLife) : 1;

  const amounts = recurringAmounts(rows.map((r) => r.tx), opts.minAmountRepeats ?? 3, opts.maxRecurringAmounts ?? 256);
  const ctx = { recurringAmounts: new Set(amounts) };

  // Bucket ids -> dense local ids, in order of first appearance.
  const local = new Map<number, number>();
  const bucketOf: number[] = [];
  const examples: Example[] = rows.map(({ tx }) => {
    const sv: SparseVector = extractFeatures(tx, ctx);
    const f = new Int32Array(sv.idx.length);
    for (let j = 0; j < sv.idx.length; j++) {
      let id = local.get(sv.idx[j]);
      if (id === undefined) {
        id = bucketOf.length;
        local.set(sv.idx[j], id);
        bucketOf.push(sv.idx[j]);
      }
      f[j] = id;
    }
    return { f, v: sv.val, y: classIndex.get(tx.categoryId as number) as number, w: (tx.weight ?? 1) * recency(tx) };
  });

  const K = classes.length;
  const F = bucketOf.length;
  let t = new Trainer(F, K, lr, l2);
  let epochs = 0;
  if (K >= 2) {
    const rng = mulberry32(seed);
    const nVal = Math.floor(examples.length * validationFraction);
    if (nVal >= minValidationRows) {
      const fitPart = examples.slice(0, examples.length - nVal);
      const valPart = examples.slice(examples.length - nVal);
      const order = Int32Array.from(fitPart.keys());
      let best = Infinity;
      let bestState: Trainer | null = null;
      for (let e = 1; e <= maxEpochs; e++) {
        t.epoch(fitPart, order, rng);
        const loss = t.logLoss(valPart);
        if (loss < best * (1 - MIN_IMPROVEMENT)) {
          best = loss;
          epochs = e;
          bestState = t.clone();
        } else if (e - epochs >= patience) break;
      }
      if (bestState) t = bestState;
      // The held-out tail is the newest data: learn it too, one pass in date
      // order, rather than paying for a second full fit.
      for (const ex of valPart) t.step(ex);
    } else {
      const order = Int32Array.from(examples.keys());
      for (let e = 0; e < defaultEpochs; e++) t.epoch(examples, order, rng);
      epochs = defaultEpochs;
    }
  }
  // K === 1 needs no weights (the one class always wins); K === 0 predicts
  // nothing.

  // Quantize: keep buckets with a weight >= pruneBelow, int8 per class.
  const kept: { bucket: number; f: number; maxAbs: number }[] = [];
  for (let f = 0; f < F; f++) {
    let maxAbs = 0;
    for (let k = 0; k < K; k++) maxAbs = Math.max(maxAbs, Math.abs(t.W[f * K + k]));
    if (maxAbs >= pruneBelow) kept.push({ bucket: bucketOf[f], f, maxAbs });
  }
  kept.sort((a, b) => a.bucket - b.bucket);
  const scales = new Float32Array(kept.length);
  const q = new Int8Array(kept.length * K);
  kept.forEach((r, row) => {
    const scale = Math.fround(r.maxAbs / 127);
    scales[row] = scale;
    for (let k = 0; k < K; k++) {
      q[row * K + k] = Math.max(-127, Math.min(127, Math.round(t.W[r.f * K + k] / scale)));
    }
  });

  return {
    format: MODEL_FORMAT,
    version: 1,
    hashBits: HASH_BITS,
    classes,
    bias: Array.from(t.b, sig),
    rows: kept.length,
    buckets: toBase64(encodeDeltaVarints(kept.map((r) => r.bucket))),
    scales: toBase64(encodeFloat32LE(scales)),
    weights: toBase64(new Uint8Array(q.buffer)),
    recurringAmounts: amounts,
    trainedRows: rows.length,
    epochs,
  };
}

interface Decoded {
  K: number;
  lookup: Int32Array; // bucket -> row, or -1
  w: Float32Array; // rows × K, dequantized
  bias: Float64Array;
  recurring: Set<number>;
}

const decodedCache = new WeakMap<Model, Decoded>();

function decode(model: Model): Decoded {
  const hit = decodedCache.get(model);
  if (hit) return hit;
  if (model.format !== MODEL_FORMAT || model.version !== 1 || model.hashBits !== HASH_BITS) {
    throw new Error(`unsupported categorization model (${String(model.format)} v${String(model.version)})`);
  }
  const K = model.classes.length;
  const buckets = decodeDeltaVarints(fromBase64(model.buckets), model.rows);
  const scales = decodeFloat32LE(fromBase64(model.scales));
  const qBytes = fromBase64(model.weights);
  if (scales.length !== model.rows || qBytes.length !== model.rows * K || model.bias.length !== K) {
    throw new Error("corrupt categorization model");
  }
  const q = new Int8Array(qBytes.buffer, qBytes.byteOffset, qBytes.length);
  const lookup = new Int32Array(NUM_BUCKETS).fill(-1);
  const w = new Float32Array(model.rows * K);
  for (let r = 0; r < model.rows; r++) {
    if (buckets[r] < 0 || buckets[r] >= NUM_BUCKETS) throw new Error("corrupt categorization model");
    lookup[buckets[r]] = r;
    for (let k = 0; k < K; k++) w[r * K + k] = q[r * K + k] * scales[r];
  }
  const decoded: Decoded = { K, lookup, w, bias: Float64Array.from(model.bias), recurring: new Set(model.recurringAmounts) };
  decodedCache.set(model, decoded);
  return decoded;
}

export function predict(model: Model, tx: CatTx, opts: PredictOptions = {}): ModelPrediction {
  const d = decode(model);
  const { K, lookup, w, bias } = d;
  const allowed = opts.allowedCategoryIds ? new Set(opts.allowedCategoryIds) : null;
  const scores = Float64Array.from(bias);
  const sv = extractFeatures(tx, { recurringAmounts: d.recurring });
  for (let j = 0; j < sv.idx.length; j++) {
    const r = lookup[sv.idx[j]];
    if (r < 0) continue;
    const v = sv.val[j];
    const base = r * K;
    for (let k = 0; k < K; k++) scores[k] += v * w[base + k];
  }
  let max = -Infinity;
  for (let k = 0; k < K; k++) {
    if (allowed && !allowed.has(model.classes[k])) continue;
    if (scores[k] > max) max = scores[k];
  }
  if (max === -Infinity) return { categoryId: null, confidence: 0, probabilities: [] };
  let sum = 0;
  const probabilities: Alternative[] = [];
  for (let k = 0; k < K; k++) {
    if (allowed && !allowed.has(model.classes[k])) continue;
    const e = Math.exp(scores[k] - max);
    sum += e;
    probabilities.push({ categoryId: model.classes[k], p: e });
  }
  for (const a of probabilities) a.p /= sum;
  probabilities.sort((a, b) => b.p - a.p || a.categoryId - b.categoryId);
  return { categoryId: probabilities[0].categoryId, confidence: probabilities[0].p, probabilities };
}

export function serializeModel(model: Model): string {
  return JSON.stringify(model);
}

// Parses and validates a serialized model; throws when it is not one.
export function parseModel(json: string): Model {
  const m = JSON.parse(json) as Model;
  if (
    !m || typeof m !== "object" || !Array.isArray(m.classes) || !Array.isArray(m.bias)
    || !Array.isArray(m.recurringAmounts) || typeof m.rows !== "number"
    || typeof m.buckets !== "string" || typeof m.scales !== "string" || typeof m.weights !== "string"
  ) {
    throw new Error("not a categorization model");
  }
  decode(m);
  return m;
}
