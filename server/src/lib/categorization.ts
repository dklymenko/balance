import { and, asc, eq, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import {
  MIN_MODEL_ROWS, NEVER_THRESHOLD, buildMerchantMemory, categorize, isModelUsable, matchRules,
  parseModel, replay, serializeModel, train,
  type CatTx, type MerchantMemory, type Model, type Prediction, type SourceStats, type TransactionRule,
} from "@balance/core";
import {
  categories, categorizationModel, tags, transactionRules, transactions, transactionSplits,
  type CategorizationStatus, type CategorySource, type TransactionType,
} from "../db/schema.js";
import type { DrizzleDB } from "../db/types.js";
import { runTransaction } from "../db/tx.js";
import { isSplitTx } from "./categorizedLines.js";

// Automatic categorization on this device, from this ledger only: the
// local port of Balance Cloud's services/categorization.ts with the shared
// @balance/core engine:
//   - Transaction Rules (transaction_rules, local) always win;
//   - merchant memory and the text classifier are trained here and kept in
//     categorization_model with the replay-chosen threshold (target
//     precision 0.95; below MIN_MODEL_ROWS categorized rows the classifier
//     stays off);
//   - below that threshold nothing is confident (the candidates are still
//     returned as suggestions).
// Desktop never applies a prediction by itself: it only suggests, so a
// category that came from Cloud is never overwritten.
//
// Retraining is in-process: on app start when the model is more than 24
// hours old (or missing while there are categorized rows), and shortly
// after RETRAIN_DIRTY_COUNT category changes.

export const TARGET_PRECISION = 0.95;
export const REPLAY_MAX_MONTHS = 12;
export const REPLAY_MAX_TRAININGS = 3;
export const RETRAIN_MIN_AGE_MS = 24 * 60 * 60 * 1000;
export const RETRAIN_DIRTY_COUNT = 25;
export const RETRAIN_DEBOUNCE_MS = 5_000;

const ROW_ID = 1;

export type TransactionRuleRow = typeof transactionRules.$inferSelect;

export function toCoreRule(row: Pick<TransactionRuleRow,
  "id" | "priority" | "desc_contains" | "desc_starts_with" | "desc_equals" | "amount_min_cents" | "amount_max_cents" |
  "direction" | "account_id" | "set_category_id" | "set_label_ids" | "rename">): TransactionRule {
  const match: TransactionRule["match"] = {};
  if (row.desc_contains) match.descriptionContains = row.desc_contains;
  if (row.desc_starts_with) match.descriptionStartsWith = row.desc_starts_with;
  if (row.desc_equals) match.descriptionEquals = row.desc_equals;
  if (row.amount_min_cents != null) match.amountMinCents = row.amount_min_cents;
  if (row.amount_max_cents != null) match.amountMaxCents = row.amount_max_cents;
  if (row.direction) match.direction = row.direction;
  if (row.account_id != null) match.accountId = row.account_id;
  const set: TransactionRule["set"] = {};
  if (row.set_category_id != null) set.categoryId = row.set_category_id;
  if (row.set_label_ids.length) set.labelIds = row.set_label_ids;
  if (row.rename) set.rename = row.rename;
  return { id: row.id, priority: row.priority, match, set };
}

// A ledger row as the engine sees it: signed cents, money out negative.
export function signedAmount(row: { amount_fx: number; type: TransactionType | string }): number {
  return row.type === "debit" ? -row.amount_fx : row.amount_fx;
}

// ---- training set ----

export interface TrainingRow {
  date: string;
  description: string;
  amount_fx: number;
  type: TransactionType;
  account_id: number;
  category_id: number | null;
  category_source: CategorySource | null;
  needs_review: boolean;
  external_id: string | null;
}

// What trains, per row: only categorized (or split) non-transfers, and
// never a machine label still awaiting review, so the engine does not learn
// from its own (or Cloud's) guesses. A row awaiting review counts only when
// a person chose its category on this device; a Synced row Cloud sent with
// needs_review and a category is Cloud's machine label. Reviewed imports
// weigh 2, everything else 1. A split row carries its parts: merchant
// memory learns from them and the classifier and replay skip it.
export function trainingExample(row: TrainingRow & { splits?: CatTx["splits"] }): CatTx | null {
  if (row.type === "transfer") return null;
  const weight = row.external_id != null && !row.needs_review ? 2 : 1;
  const base = { date: row.date, description: row.description, amountCents: signedAmount(row), accountId: row.account_id, weight };
  if (row.splits?.length) return { ...base, categoryId: null, splits: row.splits };
  if (row.category_id == null) return null;
  if (row.needs_review && row.category_source !== "user") return null;
  return { ...base, categoryId: row.category_id };
}

async function loadTrainingSet(db: DrizzleDB): Promise<CatTx[]> {
  const rows = await db.select({
    id: transactions.id, date: transactions.date, description: transactions.description, amount_fx: transactions.amount_fx,
    type: transactions.type, account_id: transactions.account_id, category_id: transactions.category_id,
    category_source: transactions.category_source, needs_review: transactions.needs_review,
    external_id: transactions.external_id,
  }).from(transactions)
    .where(and(ne(transactions.type, "transfer"), or(isNotNull(transactions.category_id), isSplitTx())))
    .orderBy(asc(transactions.date), asc(transactions.id));
  const splitIds = rows.filter((r) => r.category_id == null).map((r) => r.id);
  const parts = new Map<number, { categoryId: number | null; amountCents: number }[]>();
  for (let i = 0; i < splitIds.length; i += 500) {
    const chunk = await db.select({
      transaction_id: transactionSplits.transaction_id, category_id: transactionSplits.category_id,
      amount_fx: transactionSplits.amount_fx,
    }).from(transactionSplits)
      .where(inArray(transactionSplits.transaction_id, splitIds.slice(i, i + 500)))
      .orderBy(asc(transactionSplits.position), asc(transactionSplits.id));
    for (const p of chunk) {
      const list = parts.get(p.transaction_id) ?? [];
      list.push({ categoryId: p.category_id, amountCents: p.amount_fx });
      parts.set(p.transaction_id, list);
    }
  }
  return rows.flatMap((r) => {
    const ex = trainingExample({ ...r, splits: parts.get(r.id) });
    return ex ? [ex] : [];
  });
}

// ---- categories by direction (the income rule) ----

interface CategorySets {
  all: number[]; // credit (money in) may use any category
  debit: number[]; // money out: no income categories
}

async function loadCategorySets(db: DrizzleDB): Promise<CategorySets> {
  const rows = await db.select({ id: categories.id, kind: categories.kind }).from(categories);
  return { all: rows.map((r) => r.id), debit: rows.filter((r) => r.kind !== "income").map((r) => r.id) };
}

// 0 means the direction is unknown (a description-only suggestion).
function allowedFor(sets: CategorySets, amountCents: number): number[] {
  return amountCents < 0 ? sets.debit : sets.all;
}

async function loadRules(db: DrizzleDB): Promise<TransactionRule[]> {
  const rows = await db.select().from(transactionRules)
    .where(eq(transactionRules.enabled, true))
    .orderBy(asc(transactionRules.priority), asc(transactionRules.id));
  if (rows.length === 0) return [];
  const tagIds = new Set((await db.select({ id: tags.id }).from(tags)).map((t) => t.id));
  return rows.map((r) => toCoreRule({ ...r, set_label_ids: r.set_label_ids.filter((id) => tagIds.has(id)) }));
}

// ---- the loaded categorizer ----

export interface Categorizer {
  rules: TransactionRule[];
  memory: MerchantMemory | null;
  model: Model | null;
  threshold: number;
  categories: CategorySets;
}

// Parsed memory + model, keyed by trained_at per database (only the JSON
// parse is cached; rules and categories are re-read on every load).
interface Learned { stamp: string | null; memory: MerchantMemory | null; model: Model | null; threshold: number }
const learnedCache = new WeakMap<object, Learned>();

async function loadLearned(db: DrizzleDB, stamp: string | null): Promise<Learned> {
  const hit = learnedCache.get(db);
  if (hit && hit.stamp === stamp) return hit;
  const [row] = await db.select({
    model: categorizationModel.model, memory: categorizationModel.memory, threshold: categorizationModel.threshold,
  }).from(categorizationModel).where(eq(categorizationModel.id, ROW_ID));
  let memory: MerchantMemory | null = null;
  let model: Model | null = null;
  try {
    memory = row?.memory ? (JSON.parse(row.memory) as MerchantMemory) : null;
    model = row?.model ? parseModel(row.model) : null;
  } catch (err) {
    // Unreadable: rules only until the next training replaces it.
    console.error(`[categorization] stored model unreadable (${err instanceof Error ? err.name : "unknown"})`);
    memory = null;
    model = null;
  }
  const learned: Learned = { stamp, memory, model, threshold: model ? (row?.threshold ?? NEVER_THRESHOLD) : NEVER_THRESHOLD };
  learnedCache.set(db, learned);
  return learned;
}

async function readState(db: DrizzleDB) {
  const [row] = await db.select().from(categorizationModel).where(eq(categorizationModel.id, ROW_ID));
  return row;
}

export interface LoadOptions {
  // Train once, now, when this ledger has never been trained (default true).
  trainIfMissing?: boolean;
}

export async function loadCategorizer(db: DrizzleDB, opts: LoadOptions = {}): Promise<Categorizer> {
  let state = await readState(db);
  if ((opts.trainIfMissing ?? true) && (!state || (state.trained_at == null && state.status !== "error"))) {
    await trainLedger(db);
    state = await readState(db);
  }
  const [rules, cats, learned] = await Promise.all([
    loadRules(db), loadCategorySets(db), loadLearned(db, state?.trained_at ?? null),
  ]);
  return { rules, memory: learned.memory, model: learned.model, threshold: learned.threshold, categories: cats };
}

// ---- predicting ----

export interface CategorizeInput {
  description: string;
  amountCents: number; // signed: negative = money out; 0 = direction unknown
  accountId: number | null;
  date?: string; // YYYY-MM-DD, default today
}

export interface RowPrediction {
  prediction: Prediction;
  rule: TransactionRule | null; // the first matching rule, whatever it sets
}

export function categorizeWith(c: Categorizer, input: CategorizeInput): RowPrediction {
  const tx: CatTx = {
    date: input.date ?? new Date().toISOString().slice(0, 10),
    description: input.description,
    amountCents: input.amountCents,
    accountId: input.accountId ?? "",
  };
  const allowed = allowedFor(c.categories, input.amountCents);
  const rule = c.rules.length ? matchRules(tx, c.rules) : null;
  // A matching rule whose category is not allowed here sets no category,
  // and no lower-priority rule takes its place.
  const ruleBlocked = rule?.set.categoryId != null && !allowed.includes(rule.set.categoryId);
  const prediction = categorize(tx, {
    rules: ruleBlocked ? [] : c.rules,
    memory: c.memory,
    model: c.model,
    modelThreshold: c.threshold,
    allowedCategoryIds: allowed,
  });
  return { prediction, rule };
}

// One prediction as the API speaks it (as on Cloud).
export function predictionView(r: RowPrediction) {
  const p = r.prediction;
  return {
    category_id: p.categoryId,
    source: p.source,
    confidence: p.confidence,
    rule_id: p.source === "rule" && p.ruleId != null ? Number(p.ruleId) : null,
    alternatives: (p.alternatives ?? []).map((a) => ({ category_id: a.categoryId, p: a.p })),
    ...(p.suggestSplit ? { suggest_split: { category_ids: p.suggestSplit.categories } } : {}),
  };
}

// ---- training ----

export interface SourceQuality { coverage: number; precision: number; recall: number }

export interface TrainingMetrics {
  replayed_rows: number;
  categorized_rows: number;
  target_precision: number;
  replay_threshold: number;
  model_active: boolean;
  sources: { rule: SourceQuality; merchant: SourceQuality; model: SourceQuality; combined: SourceQuality };
  duration_ms: number;
}

export interface TrainingSummary {
  status: CategorizationStatus;
  trained_at: string | null;
  rows_used: number;
  threshold: number | null;
  model_active: boolean;
  metrics: TrainingMetrics | null;
  last_error: string | null;
}

const quality = (s: SourceStats): SourceQuality => ({ coverage: s.coverage, precision: s.precision, recall: s.recall });

// Pure: history in, everything to store out (Cloud's trainOn).
export function trainOn(all: readonly CatTx[], rules: readonly TransactionRule[], cats: CategorySets, now: Date) {
  const started = Date.now();
  const history = all.filter((t) => !t.splits?.length);
  const months = new Set(history.map((t) => t.date.slice(0, 7))).size;
  const scored = Math.min(REPLAY_MAX_MONTHS, Math.max(1, months - 1));
  const report = replay(history, {
    rules,
    targetPrecision: TARGET_PRECISION,
    warmupMonths: Math.max(1, months - scored),
    retrainEveryMonths: Math.max(1, Math.ceil(scored / REPLAY_MAX_TRAININGS)),
    allowedCategoryIds: (tx) => allowedFor(cats, tx.amountCents),
  });
  const model = history.length >= MIN_MODEL_ROWS ? train(history) : null;
  const modelActive = model != null && isModelUsable({ categorizedCount: history.length, modelThreshold: report.modelThreshold });
  const threshold = modelActive ? report.modelThreshold : NEVER_THRESHOLD;
  const memory = buildMerchantMemory(all, { asOf: now.toISOString().slice(0, 10) });
  const modelStats = modelActive ? report.bySource.model : { applied: 0, correct: 0, coverage: 0, precision: 0, recall: 0 };
  const combined = modelActive ? report.overall : {
    applied: report.overall.applied - report.bySource.model.applied,
    correct: report.overall.correct - report.bySource.model.correct,
  };
  const rows = report.rows;
  const metrics: TrainingMetrics = {
    replayed_rows: rows,
    categorized_rows: history.length,
    target_precision: TARGET_PRECISION,
    replay_threshold: report.modelThreshold,
    model_active: modelActive,
    sources: {
      rule: quality(report.bySource.rule),
      merchant: quality(report.bySource.merchant),
      model: quality(modelStats as SourceStats),
      combined: {
        coverage: rows > 0 ? combined.applied / rows : 0,
        precision: combined.applied > 0 ? combined.correct / combined.applied : 0,
        recall: rows > 0 ? combined.correct / rows : 0,
      },
    },
    duration_ms: Date.now() - started,
  };
  return { model, memory, threshold, modelActive, metrics };
}

// Retrain now. Never throws for a training failure: the previous model
// stays and status/last_error say what happened. The final write goes
// through runTransaction so it never lands inside a request's transaction.
export async function trainLedger(db: DrizzleDB, opts: { now?: Date } = {}): Promise<TrainingSummary> {
  const now = opts.now ?? new Date();
  const startDirty = (await readState(db))?.dirty_count ?? 0;
  try {
    const [history, rules, cats] = await Promise.all([loadTrainingSet(db), loadRules(db), loadCategorySets(db)]);
    const out = trainOn(history, rules, cats, now);
    const values = {
      model: out.model ? serializeModel(out.model) : null,
      memory: JSON.stringify(out.memory),
      threshold: out.threshold,
      metrics: JSON.stringify(out.metrics),
      rows_used: history.length,
      trained_at: now.toISOString(),
      status: "trained" as const,
      last_error: null,
    };
    // Changes that land while training keep counting toward the next one.
    await runTransaction(db, async (tx) => {
      await tx.insert(categorizationModel).values({ id: ROW_ID, ...values, dirty_count: 0 })
        .onConflictDoUpdate({
          target: categorizationModel.id,
          set: { ...values, dirty_count: sql`MAX(${categorizationModel.dirty_count} - ${startDirty}, 0)` },
        });
    });
  } catch (err) {
    const message = `Training failed (${err instanceof Error ? err.name : "unknown error"})`;
    console.error(`[categorization] ${message}`);
    await runTransaction(db, async (tx) => {
      await tx.insert(categorizationModel).values({ id: ROW_ID, status: "error", last_error: message })
        .onConflictDoUpdate({ target: categorizationModel.id, set: { status: "error", last_error: message } });
    });
  }
  return readTrainingSummary(db);
}

export async function readTrainingSummary(db: DrizzleDB): Promise<TrainingSummary> {
  const row = await readState(db);
  if (!row) return { status: "untrained", trained_at: null, rows_used: 0, threshold: null, model_active: false, metrics: null, last_error: null };
  let metrics: TrainingMetrics | null = null;
  try {
    metrics = row.metrics ? (JSON.parse(row.metrics) as TrainingMetrics) : null;
  } catch {
    metrics = null;
  }
  return {
    status: row.status,
    trained_at: row.trained_at,
    rows_used: row.rows_used,
    threshold: row.threshold,
    model_active: row.model != null && row.threshold != null && row.threshold <= 1,
    metrics,
    last_error: row.last_error,
  };
}

// GET /api/categorization/quality's body (as on Cloud).
export function qualityView(s: TrainingSummary) {
  const zero: SourceQuality = { coverage: 0, precision: 0, recall: 0 };
  return {
    trained_at: s.trained_at,
    rows_used: s.rows_used,
    threshold: s.threshold,
    model_active: s.model_active,
    target_precision: TARGET_PRECISION,
    sources: s.metrics?.sources ?? { rule: zero, merchant: zero, model: zero, combined: zero },
    status: s.status,
    last_error: s.last_error,
  };
}

// ---- in-process retraining ----

const pending = new WeakMap<object, ReturnType<typeof setTimeout>>();
const running = new WeakMap<object, Promise<TrainingSummary>>();

// One training at a time per database; a request while one runs joins it.
export function retrainOnce(db: DrizzleDB): Promise<TrainingSummary> {
  const current = running.get(db);
  if (current) return current;
  const run = trainLedger(db).finally(() => running.delete(db));
  running.set(db, run);
  return run;
}

function scheduleRetrain(db: DrizzleDB, delayMs = RETRAIN_DEBOUNCE_MS): void {
  if (pending.has(db)) return;
  const timer = setTimeout(() => {
    pending.delete(db);
    retrainOnce(db).catch(() => undefined);
  }, delayMs);
  timer.unref?.();
  pending.set(db, timer);
}

// Count category changes a person (or an applied rule) made since the last
// training; at RETRAIN_DIRTY_COUNT a retrain is scheduled (debounced). Call
// inside the write's transaction; the training itself runs afterwards.
export function markCategorizationDirty(db: DrizzleDB, n: number): void {
  if (!(n > 0)) return;
  const [row] = db.insert(categorizationModel).values({ id: ROW_ID, dirty_count: n })
    .onConflictDoUpdate({ target: categorizationModel.id, set: { dirty_count: sql`${categorizationModel.dirty_count} + ${n}` } })
    .returning({ dirty: categorizationModel.dirty_count }).all();
  if ((row?.dirty ?? 0) >= RETRAIN_DIRTY_COUNT) scheduleRetrain(db);
}

// Forget what was learned (the ledger was replaced): the next use trains
// from scratch.
export function resetCategorizationModel(db: DrizzleDB): void {
  db.delete(categorizationModel).where(eq(categorizationModel.id, ROW_ID)).run();
}

// App start: retrain soon when the model is older than 24 hours, has
// pending changes, or was never trained while there are categorized rows.
export async function isTrainingDue(db: DrizzleDB, now = new Date()): Promise<boolean> {
  const state = await readState(db);
  if (state?.trained_at) {
    return Date.parse(state.trained_at) < now.getTime() - RETRAIN_MIN_AGE_MS ||
      state.dirty_count >= RETRAIN_DIRTY_COUNT;
  }
  const [any] = await db.select({ id: transactions.id }).from(transactions).where(isNotNull(transactions.category_id)).limit(1);
  return !!any;
}

export function startCategorizationMaintenance(db: DrizzleDB, delayMs = 15_000): void {
  isTrainingDue(db).then((due) => { if (due) scheduleRetrain(db, delayMs); })
    .catch((err: unknown) => console.error(`[categorization] start check failed (${err instanceof Error ? err.name : "unknown"})`));
}
