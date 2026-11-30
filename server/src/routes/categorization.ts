import { Router } from "express";
import { and, asc, desc, eq, inArray, max, ne } from "drizzle-orm";
import { matchRules, merchantKey, type TransactionRule } from "@balance/core";
import type { DrizzleDB } from "../db/types.js";
import { runTransaction } from "../db/tx.js";
import {
  accounts, categories, tags, transactionRules, transactions, transactionSplits as transactionSplitsTable, transactionTags,
  type CategoryKind, type RuleDirection,
} from "../db/schema.js";
import { fromCents, isStorableCents } from "../lib/finance.js";
import { recordChange } from "../lib/ledgerHooks.js";
import { parsePositiveId, sendError } from "../lib/validation.js";
import {
  categorizeWith, loadCategorizer, markCategorizationDirty, predictionView, qualityView, readTrainingSummary,
  retrainOnce, signedAmount, toCoreRule, type RowPrediction, type TransactionRuleRow,
} from "../lib/categorization.js";

// Automatic categorization over HTTP, ported from Balance Cloud:
//   /api/categorize        suggestions for one row (manual entry pre-fill)
//   /api/categorization    model quality and retraining
//   /api/transaction-rules Transaction Rules on this Mac
// Rules and the model are local state (not replicated: on a Synced Desktop
// Cloud keeps its own rules for now). Only applying a rule to rows a person
// picked changes the ledger, and those changes sync like any other edit.

const bad = (message: string): never => {
  throw Object.assign(new Error(message), { status: 400 });
};
const handle = sendError;

function ruleActionsView(rule: TransactionRule | null) {
  if (!rule || (!rule.set.labelIds?.length && !rule.set.rename)) return null;
  return { id: Number(rule.id), label_ids: rule.set.labelIds ?? [], rename: rule.set.rename ?? null };
}

async function ownsAccount(db: DrizzleDB, id: number) {
  const [row] = await db.select({ id: accounts.id }).from(accounts).where(eq(accounts.id, id));
  return !!row;
}

export interface RuleActions {
  categoryId: number | null;
  labelIds: number[];
  rename: string | null;
}

// Apply a rule's actions to existing rows a person picked ("Apply to these
// transactions"), as Cloud's applyRuleToTransactions: only the ids that
// still match, never transfers; the category is set with source 'rule'
// unless it is an income category on a debit; labels are added; rename
// replaces the description. Each changed row syncs.
async function applyRuleToTransactions(
  db: DrizzleDB, ids: number[], actions: RuleActions, matches: (row: typeof transactions.$inferSelect) => boolean,
): Promise<number[]> {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 1000 ||
    !ids.every((id) => Number.isSafeInteger(id) && id > 0 && id <= 2_147_483_647)) {
    bad("transactionIds must be 1-1000 positive integers");
  }
  return runTransaction(db, async (tx) => {
    const rows = await tx.select().from(transactions)
      .where(and(inArray(transactions.id, [...new Set(ids)]), ne(transactions.type, "transfer")));
    let category: { id: number; kind: CategoryKind } | undefined;
    if (actions.categoryId != null) {
      [category] = await tx.select({ id: categories.id, kind: categories.kind }).from(categories)
        .where(eq(categories.id, actions.categoryId));
    }
    const labelIds = actions.labelIds.length === 0 ? [] : (await tx.select({ id: tags.id }).from(tags)
      .where(inArray(tags.id, actions.labelIds))).map((t) => t.id);
    const changed: number[] = [];
    let recategorized = 0;
    for (const row of rows) {
      if (!matches(row)) continue;
      const patch: Partial<typeof transactions.$inferInsert> = {};
      // A split row keeps its parts: the rule's category does not replace them.
      const split = (await tx.select({ id: transactionSplitsTable.id }).from(transactionSplitsTable)
        .where(eq(transactionSplitsTable.transaction_id, row.id)).limit(1)).length > 0;
      if (category && !split && !(category.kind === "income" && row.type === "debit") && row.category_id !== category.id) {
        patch.category_id = category.id;
        patch.category_source = "rule";
        if (row.needs_review) patch.needs_review = false;
        recategorized++;
      }
      if (actions.rename != null && actions.rename !== "" && row.description !== actions.rename) patch.description = actions.rename;
      let newTags: number[] = [];
      if (labelIds.length) {
        const have = new Set((await tx.select({ id: transactionTags.tag_id }).from(transactionTags)
          .where(eq(transactionTags.transaction_id, row.id))).map((t) => t.id));
        newTags = labelIds.filter((id) => !have.has(id));
      }
      if (Object.keys(patch).length === 0 && newTags.length === 0) continue;
      await tx.update(transactions).set({ ...patch, updated_at: new Date().toISOString() }).where(eq(transactions.id, row.id));
      if (newTags.length) await tx.insert(transactionTags).values(newTags.map((tid) => ({ transaction_id: row.id, tag_id: tid })));
      recordChange({ entity: "transaction", entityUuid: row.uuid, op: "upsert" });
      changed.push(row.id);
    }
    markCategorizationDirty(tx, recategorized);
    return changed;
  });
}

// ---- /api/categorize ----

export function createCategorizeRouter(db: DrizzleDB) {
  const router = Router();

  // POST /api/categorize/suggest { description, amount_cents, account_id?, type, date? }
  // → { prediction: { category_id, source, confidence, rule_id }, alternatives: [{ category_id, p }],
  //     rule: { id, label_ids, rename } | null }
  // amount_cents is the positive amount; type (debit|credit) gives the
  // direction. category_id is null unless a source was confident.
  router.post("/suggest", async (req, res) => {
    try {
      const b = (req.body ?? {}) as Record<string, unknown>;
      if (typeof b.description !== "string" || b.description.length > 1000) bad("description must be a string of at most 1000 characters");
      if (b.type !== "debit" && b.type !== "credit" && b.type !== "transfer") bad("type must be debit, credit or transfer");
      const cents = b.amount_cents ?? 0;
      if (typeof cents !== "number" || !Number.isInteger(cents) || !isStorableCents(Math.abs(cents))) bad("amount_cents must be integer cents");
      if (b.account_id != null && (!Number.isInteger(b.account_id) || (b.account_id as number) <= 0)) bad("account_id must be a positive integer");
      if (b.date !== undefined && (typeof b.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(b.date))) bad("date must be YYYY-MM-DD");
      const accountId = (b.account_id as number | null | undefined) ?? null;
      if (accountId != null && !(await ownsAccount(db, accountId))) bad("account_id does not exist");
      if (b.type === "transfer") {
        return res.json({ prediction: { category_id: null, source: null, confidence: 0, rule_id: null }, alternatives: [], rule: null });
      }
      const abs = Math.abs(cents as number);
      const c = await loadCategorizer(db);
      const r = categorizeWith(c, {
        description: b.description as string,
        amountCents: b.type === "debit" ? -abs : abs,
        accountId,
        date: b.date as string | undefined,
      });
      const { alternatives, ...prediction } = predictionView(r);
      res.json({ prediction, alternatives, rule: ruleActionsView(r.rule) });
    } catch (err) {
      handle(res, err, "Failed to suggest a category");
    }
  });

  return router;
}

// ---- /api/categorization ----

export function createCategorizationRouter(db: DrizzleDB) {
  const router = Router();

  // GET /api/categorization/quality → { trained_at, rows_used, threshold, model_active,
  //   target_precision, sources: { rule|merchant|model|combined: { coverage, precision, recall } },
  //   status, last_error }
  router.get("/quality", async (req, res) => {
    try {
      res.json(qualityView(await readTrainingSummary(db)));
    } catch (err) {
      handle(res, err, "Failed to read categorization quality");
    }
  });

  // POST /api/categorization/retrain → the quality body, after retraining
  // now (a retrain already running is joined, not repeated).
  router.post("/retrain", async (req, res) => {
    try {
      res.json(qualityView(await retrainOnce(db)));
    } catch (err) {
      handle(res, err, "Failed to retrain categorization");
    }
  });

  return router;
}

// ---- /api/transaction-rules ----

const TEXT_MAX = 200;
const LABELS_MAX = 20;

type RuleFields = Pick<TransactionRuleRow,
  "name" | "priority" | "enabled" | "desc_contains" | "desc_starts_with" | "desc_equals" | "amount_min_cents" |
  "amount_max_cents" | "direction" | "account_id" | "set_category_id" | "set_label_ids" | "rename">;

const RULE_KEYS = [
  "name", "priority", "enabled", "desc_contains", "desc_starts_with", "desc_equals", "amount_min_cents",
  "amount_max_cents", "direction", "account_id", "set_category_id", "set_label_ids", "rename",
] as const;

const EMPTY_RULE: RuleFields = {
  name: "", priority: 0, enabled: true, desc_contains: null, desc_starts_with: null, desc_equals: null,
  amount_min_cents: null, amount_max_cents: null, direction: null, account_id: null, set_category_id: null,
  set_label_ids: [], rename: null,
};

function optText(v: unknown, field: string): string | null {
  if (v == null) return null;
  if (typeof v !== "string" || v.length > TEXT_MAX) bad(`${field} must be a string of at most ${TEXT_MAX} characters`);
  const t = (v as string).trim();
  return t === "" ? null : t;
}

function optCents(v: unknown, field: string): number | null {
  if (v == null) return null;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || !isStorableCents(v)) bad(`${field} must be non-negative integer cents`);
  return v as number;
}

function optId(v: unknown, field: string): number | null {
  if (v == null) return null;
  if (typeof v !== "number" || !Number.isInteger(v) || v <= 0 || v > 2_147_483_647) bad(`${field} must be a positive integer`);
  return v as number;
}

// Parse the fields present in a body; absent fields are left out.
function parseRuleFields(body: unknown): Partial<RuleFields> {
  if (!body || typeof body !== "object" || Array.isArray(body)) bad("body must be an object");
  const b = body as Record<string, unknown>;
  const out: Partial<RuleFields> = {};
  const has = (k: string) => Object.prototype.hasOwnProperty.call(b, k) && b[k] !== undefined;
  if (has("name")) {
    if (typeof b.name !== "string" || b.name.length > 100) bad("name must be a string of at most 100 characters");
    out.name = (b.name as string).trim();
  }
  if (has("priority")) {
    if (typeof b.priority !== "number" || !Number.isInteger(b.priority) || Math.abs(b.priority) > 1_000_000) bad("priority must be an integer");
    out.priority = b.priority as number;
  }
  if (has("enabled")) {
    if (typeof b.enabled !== "boolean") bad("enabled must be a boolean");
    out.enabled = b.enabled as boolean;
  }
  for (const k of ["desc_contains", "desc_starts_with", "desc_equals", "rename"] as const) if (has(k)) out[k] = optText(b[k], k);
  for (const k of ["amount_min_cents", "amount_max_cents"] as const) if (has(k)) out[k] = optCents(b[k], k);
  if (has("direction")) {
    if (b.direction !== null && b.direction !== "out" && b.direction !== "in") bad("direction must be out, in or null");
    out.direction = b.direction as RuleDirection | null;
  }
  for (const k of ["account_id", "set_category_id"] as const) if (has(k)) out[k] = optId(b[k], k);
  if (has("set_label_ids")) {
    const ids = b.set_label_ids;
    if (ids === null) out.set_label_ids = [];
    else {
      if (!Array.isArray(ids) || ids.length > LABELS_MAX || !ids.every((id) => Number.isInteger(id) && id > 0 && id <= 2_147_483_647)) {
        bad(`set_label_ids must be at most ${LABELS_MAX} positive integers`);
      }
      out.set_label_ids = [...new Set(ids as number[])];
    }
  }
  for (const k of Object.keys(b)) {
    if (!(RULE_KEYS as readonly string[]).includes(k) && !["id", "uuid", "created_at", "updated_at"].includes(k)) bad(`unknown field ${k}`);
  }
  return out;
}

// Whole-rule checks once fields are merged: at least one condition and one
// action, a sane amount range, and every id exists.
async function validateRule(db: DrizzleDB, r: RuleFields, needAction = true): Promise<void> {
  if (r.amount_min_cents != null && r.amount_max_cents != null && r.amount_min_cents > r.amount_max_cents) {
    bad("amount_min_cents must not exceed amount_max_cents");
  }
  const hasCondition = r.desc_contains != null || r.desc_starts_with != null || r.desc_equals != null ||
    r.amount_min_cents != null || r.amount_max_cents != null || r.direction != null || r.account_id != null;
  if (!hasCondition) bad("a rule needs at least one condition");
  if (needAction && r.set_category_id == null && r.set_label_ids.length === 0 && r.rename == null) {
    bad("a rule needs at least one action: set_category_id, set_label_ids or rename");
  }
  if (r.account_id != null && !(await ownsAccount(db, r.account_id))) bad("account_id does not exist");
  if (r.set_category_id != null) {
    const [cat] = await db.select({ kind: categories.kind, name: categories.name }).from(categories)
      .where(eq(categories.id, r.set_category_id));
    if (!cat) bad("set_category_id does not exist");
    if (cat!.kind === "income" && r.direction === "out") {
      bad(`Category "${cat!.name}" is an income category and can only be used on money-in transactions.`);
    }
  }
  if (r.set_label_ids.length) {
    const owned = await db.select({ id: tags.id }).from(tags)
      .where(inArray(tags.id, r.set_label_ids));
    if (owned.length !== r.set_label_ids.length) bad("one or more set_label_ids do not exist");
  }
}

function defaultName(r: RuleFields): string {
  const text = r.desc_contains ?? r.desc_starts_with ?? r.desc_equals;
  return (text ?? "Rule").slice(0, 100);
}

function ruleView(row: TransactionRuleRow) {
  return row;
}

function titleCase(s: string): string {
  return s.replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

const SAMPLE_MAX = 20;
const APPLY_MAX = 1000;

export function createTransactionRulesRouter(db: DrizzleDB) {
  const router = Router();

  const findRule = async (id: number) => (await db.select().from(transactionRules)
    .where(eq(transactionRules.id, id)))[0];

  const listRules = () => db.select().from(transactionRules)
    .orderBy(asc(transactionRules.priority), asc(transactionRules.id));

  // GET /api/transaction-rules → rule[] by priority (lower runs first)
  router.get("/", async (req, res) => {
    try {
      res.json((await listRules()).map(ruleView));
    } catch (err) {
      handle(res, err, "Failed to list rules");
    }
  });

  // PUT /api/transaction-rules/order { ids } → rule[]. ids must list
  // every rule once; priority becomes the position.
  router.put("/order", async (req, res) => {
    try {
      const ids = (req.body as { ids?: unknown } | undefined)?.ids;
      if (!Array.isArray(ids) || !ids.every((id) => Number.isInteger(id) && id > 0)) bad("ids must be an array of rule ids");
      const existing = await listRules();
      const list = ids as number[];
      const known = new Set(existing.map((r) => r.id));
      if (list.length !== known.size || new Set(list).size !== list.length || !list.every((id) => known.has(id))) {
        bad("ids must list every rule exactly once");
      }
      const now = new Date().toISOString();
      await runTransaction(db, async (tx) => {
        for (const [i, id] of list.entries()) {
          await tx.update(transactionRules).set({ priority: i, updated_at: now }).where(eq(transactionRules.id, id));
        }
      });
      res.json((await listRules()).map(ruleView));
    } catch (err) {
      handle(res, err, "Failed to reorder rules");
    }
  });

  // POST /api/transaction-rules/preview { ...rule fields } → { count, sample, ids }:
  // existing non-transfer rows the conditions match, newest first (sample ≤ 20;
  // ids ≤ 1000, the most one apply call takes). Needs conditions only;
  // actions are ignored.
  router.post("/preview", async (req, res) => {
    try {
      const fields = { ...EMPTY_RULE, ...parseRuleFields(req.body) };
      await validateRule(db, fields, false);
      const rule = toCoreRule({ ...fields, id: 0 });
      const rows = await db.select({
        id: transactions.id, date: transactions.date, description: transactions.description,
        amount_fx: transactions.amount_fx, type: transactions.type, account_id: transactions.account_id,
        category_id: transactions.category_id, category_source: transactions.category_source,
        needs_review: transactions.needs_review,
      }).from(transactions)
        .where(ne(transactions.type, "transfer"))
        .orderBy(desc(transactions.date), desc(transactions.id));
      const matched = rows.filter((r) => matchRules({
        date: r.date, description: r.description, amountCents: signedAmount(r), accountId: r.account_id,
      }, [rule]) != null);
      res.json({
        count: matched.length,
        sample: matched.slice(0, SAMPLE_MAX).map((r) => ({ ...r, amount_fx: fromCents(r.amount_fx) })),
        ids: matched.slice(0, APPLY_MAX).map((r) => r.id),
      });
    } catch (err) {
      handle(res, err, "Failed to preview rule");
    }
  });

  // POST /api/transaction-rules/from-transaction/:id → an unsaved rule draft
  // from that row: its merchant as desc_contains, its direction and category.
  router.post("/from-transaction/:id", async (req, res) => {
    try {
      const id = parsePositiveId(String(req.params.id));
      if (id === null) bad("id must be a positive integer");
      const [tx] = await db.select({
        description: transactions.description, type: transactions.type, category_id: transactions.category_id,
      }).from(transactions).where(eq(transactions.id, id!));
      if (!tx) return res.status(404).json({ error: "Transaction not found" });
      if (tx.type === "transfer") bad("transfers have no category, so they cannot seed a rule");
      // The merchant key is the descriptor without store numbers, cities,
      // processor prefixes and dates ("SQ *BLUE BOTTLE #12 NY" → "blue
      // bottle"); rule matching compares against that same key.
      const phrase = merchantKey(tx.description) ||
        tx.description.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 60);
      if (!phrase) bad("this transaction has no description to match on");
      const draft: RuleFields = {
        ...EMPTY_RULE,
        name: titleCase(phrase).slice(0, 100),
        desc_contains: phrase.slice(0, TEXT_MAX),
        direction: tx.type === "debit" ? "out" : "in",
        set_category_id: tx.category_id,
      };
      res.json(draft);
    } catch (err) {
      handle(res, err, "Failed to draft a rule");
    }
  });

  // POST /api/transaction-rules { ...rule fields } → 201 rule.
  // Without priority the rule goes last.
  router.post("/", async (req, res) => {
    try {
      const parsed = parseRuleFields(req.body);
      const fields: RuleFields = { ...EMPTY_RULE, ...parsed };
      await validateRule(db, fields);
      if (parsed.priority === undefined) {
        const [m] = await db.select({ p: max(transactionRules.priority) }).from(transactionRules);
        fields.priority = m?.p == null ? 0 : m.p + 1;
      }
      if (!fields.name) fields.name = defaultName(fields);
      const [row] = await db.insert(transactionRules).values(fields).returning();
      res.status(201).json(ruleView(row));
    } catch (err) {
      handle(res, err, "Failed to create rule");
    }
  });

  router.get("/:id", async (req, res) => {
    try {
      const id = parsePositiveId(String(req.params.id));
      if (id === null) bad("id must be a positive integer");
      const row = await findRule(id!);
      if (!row) return res.status(404).json({ error: "Rule not found" });
      res.json(ruleView(row));
    } catch (err) {
      handle(res, err, "Failed to read rule");
    }
  });

  // PATCH /api/transaction-rules/:id { ...fields to change } → rule
  router.patch("/:id", async (req, res) => {
    try {
      const id = parsePositiveId(String(req.params.id));
      if (id === null) bad("id must be a positive integer");
      const row = await findRule(id!);
      if (!row) return res.status(404).json({ error: "Rule not found" });
      const current = Object.fromEntries(RULE_KEYS.map((k) => [k, row[k]])) as RuleFields;
      const merged: RuleFields = { ...current, ...parseRuleFields(req.body) };
      await validateRule(db, merged);
      if (!merged.name) merged.name = defaultName(merged);
      const [updated] = await db.update(transactionRules)
        .set({ ...merged, updated_at: new Date().toISOString() })
        .where(eq(transactionRules.id, id!))
        .returning();
      res.json(ruleView(updated));
    } catch (err) {
      handle(res, err, "Failed to update rule");
    }
  });

  // DELETE /api/transaction-rules/:id → 204
  router.delete("/:id", async (req, res) => {
    try {
      const id = parsePositiveId(String(req.params.id));
      if (id === null) bad("id must be a positive integer");
      const gone = await db.delete(transactionRules)
        .where(eq(transactionRules.id, id!))
        .returning({ id: transactionRules.id });
      if (gone.length === 0) return res.status(404).json({ error: "Rule not found" });
      res.status(204).send();
    } catch (err) {
      handle(res, err, "Failed to delete rule");
    }
  });

  // POST /api/transaction-rules/:id/apply { transactionIds: number[] (1-1000) }
  // → { applied, transaction_ids }. Applies the rule's actions to those rows
  // only, and only to the ones it matches (transfers never). Category gets
  // source 'rule'; labels are added; rename replaces the description. Runs
  // even when the rule is disabled: the person asked for it.
  router.post("/:id/apply", async (req, res) => {
    try {
      const id = parsePositiveId(String(req.params.id));
      if (id === null) bad("id must be a positive integer");
      const row = await findRule(id!);
      if (!row) return res.status(404).json({ error: "Rule not found" });
      const ids = (req.body as { transactionIds?: unknown } | undefined)?.transactionIds;
      if (!Array.isArray(ids)) bad("transactionIds must be an array of 1-1000 transaction ids");
      const rule = toCoreRule(row);
      const changed = await applyRuleToTransactions(db, ids as number[], {
        categoryId: row.set_category_id, labelIds: row.set_label_ids, rename: row.rename,
      }, (t) => matchRules({ date: t.date, description: t.description, amountCents: signedAmount(t), accountId: t.account_id }, [rule]) != null);
      // Ascending ids: the update's row order isn't defined.
      res.json({ applied: changed.length, transaction_ids: [...changed].sort((x, y) => x - y) });
    } catch (err) {
      handle(res, err, "Failed to apply rule");
    }
  });

  return router;
}
