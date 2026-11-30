import { apiFetch, requireOk } from "@/lib/api";

// Automatic categorization on this Mac: Transaction Rules, suggestions and
// model quality (server: lib/categorization.ts and routes/categorization.ts).
// Rules and the model are local; on a Synced Desktop they stay on this Mac.

export type CategorySource = "user" | "rule" | "merchant" | "model";
export type RuleDirection = "out" | "in";

export interface RuleFields {
  name: string;
  priority: number;
  enabled: boolean;
  desc_contains: string | null;
  desc_starts_with: string | null;
  desc_equals: string | null;
  amount_min_cents: number | null;
  amount_max_cents: number | null;
  direction: RuleDirection | null;
  account_id: number | null;
  set_category_id: number | null;
  set_label_ids: number[];
  rename: string | null;
}

export interface TransactionRule extends RuleFields {
  id: number;
  uuid: string;
  created_at: string;
  updated_at: string;
}

export interface PreviewRow {
  id: number;
  date: string;
  description: string;
  amount_fx: number;
  type: "debit" | "credit";
  account_id: number;
  category_id: number | null;
}

export interface RulePreview {
  count: number;
  sample: PreviewRow[];
  ids: number[];
}

export interface Alternative {
  category_id: number;
  p: number;
}

export interface Prediction {
  category_id: number | null;
  source: Exclude<CategorySource, "user"> | null;
  confidence: number;
  rule_id: number | null;
  alternatives: Alternative[];
}

export interface SourceQuality {
  coverage: number;
  precision: number;
  recall: number;
}

export interface Quality {
  trained_at: string | null;
  rows_used: number;
  threshold: number | null;
  model_active: boolean;
  target_precision: number;
  sources: Partial<Record<"rule" | "merchant" | "model" | "combined", SourceQuality>>;
  status: "untrained" | "trained" | "error";
  last_error: string | null;
}

// The model needs this many categorized transactions before it is used.
export const MODEL_MIN_ROWS = 100;

const json = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

export async function fetchRules(): Promise<TransactionRule[]> {
  const res = await requireOk(await apiFetch("/api/transaction-rules"), "Couldn't load rules.");
  const rows = await res.json();
  if (!Array.isArray(rows)) throw new Error("The server returned invalid rules.");
  return rows;
}

export async function previewRule(fields: Partial<RuleFields>, signal?: AbortSignal): Promise<RulePreview> {
  const res = await requireOk(await apiFetch("/api/transaction-rules/preview", { ...json(fields), signal }), "Couldn't check matches.");
  const d = await res.json();
  return { count: d.count ?? 0, sample: d.sample ?? [], ids: d.ids ?? (d.sample ?? []).map((r: PreviewRow) => r.id) };
}

export async function draftRuleFromTransaction(id: number): Promise<RuleFields> {
  const res = await requireOk(await apiFetch(`/api/transaction-rules/from-transaction/${id}`, { method: "POST" }), "Couldn't start a rule from this transaction.");
  return res.json();
}

export async function saveRule(fields: Partial<RuleFields>, id?: number): Promise<TransactionRule> {
  const res = await requireOk(
    await apiFetch(id ? `/api/transaction-rules/${id}` : "/api/transaction-rules", {
      ...json(fields), method: id ? "PATCH" : "POST",
    }),
    "Couldn't save the rule.",
  );
  return res.json();
}

export async function deleteRule(id: number): Promise<void> {
  await requireOk(await apiFetch(`/api/transaction-rules/${id}`, { method: "DELETE" }), "Couldn't delete the rule.");
}

export async function reorderRules(ids: number[]): Promise<TransactionRule[]> {
  const res = await requireOk(await apiFetch("/api/transaction-rules/order", { ...json({ ids }), method: "PUT" }), "Couldn't reorder the rules.");
  return res.json();
}

export async function applyRule(id: number, transactionIds: number[]): Promise<number> {
  const res = await requireOk(await apiFetch(`/api/transaction-rules/${id}/apply`, json({ transactionIds })), "Couldn't apply the rule.");
  const d = await res.json();
  return Number.isInteger(d?.applied) ? d.applied : 0;
}

export interface SuggestInput {
  description: string;
  amount_cents: number;
  type: "debit" | "credit";
  date?: string;
}

// One suggestion for manual entry. Best-effort: null on any failure.
export async function suggestOne(input: SuggestInput & { account_id?: number }, signal?: AbortSignal): Promise<Prediction | null> {
  try {
    const res = await apiFetch("/api/categorize/suggest", { ...json(input), signal });
    if (!res.ok) return null;
    const d = await res.json();
    if (!d?.prediction) return null;
    return { ...d.prediction, alternatives: Array.isArray(d.alternatives) ? d.alternatives : [] };
  } catch {
    return null;
  }
}

// Suggestions for many rows in one request. Best-effort: nulls on failure.
export async function suggestMany(rows: SuggestInput[], accountId?: number): Promise<(Prediction | null)[]> {
  if (rows.length === 0) return [];
  try {
    const res = await apiFetch("/api/transactions/suggest-categories", json({ rows, ...(accountId ? { account_id: accountId } : {}) }));
    if (!res.ok) return rows.map(() => null);
    const d = await res.json();
    return Array.isArray(d?.predictions) && d.predictions.length === rows.length ? d.predictions : rows.map(() => null);
  } catch {
    return rows.map(() => null);
  }
}

export async function fetchQuality(): Promise<Quality> {
  const res = await requireOk(await apiFetch("/api/categorization/quality"), "Couldn't load categorization quality.");
  return res.json();
}

export class RetrainThrottled extends Error {
  constructor(public retryAfterSeconds: number) {
    super("Retrained recently.");
  }
}

export async function retrain(): Promise<Quality> {
  const res = await apiFetch("/api/categorization/retrain", { method: "POST" });
  if (res.status === 429) {
    const d = await res.json().catch(() => ({}));
    const header = Number(res.headers?.get?.("Retry-After"));
    throw new RetrainThrottled(Number.isFinite(d?.retry_after_seconds) ? d.retry_after_seconds : Number.isFinite(header) ? header : 600);
  }
  await requireOk(res, "Couldn't retrain.");
  return res.json();
}

// Dollars typed in a field → cents (null when blank or not a number ≥ 0).
export function dollarsToCents(value: string): number | null {
  const v = value.trim().replace(/[$,\s]/g, "");
  if (v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : null;
}

export function centsToDollars(cents: number | null): string {
  return cents == null ? "" : (cents / 100).toFixed(2).replace(/\.00$/, "");
}

export function percent(x: number | null | undefined): string {
  return x == null || !Number.isFinite(x) ? "—" : `${Math.round(x * 100)}%`;
}

// "Why this category" text for a machine-chosen category.
export function sourceHint(source: string | null | undefined, categoryName: string | null, confidence?: number | null): string | null {
  if (!categoryName) return null;
  if (source === "rule") return `Rule: ${categoryName}`;
  if (source === "merchant") return `Usually ${categoryName} here`;
  if (source === "model") return confidence != null ? `Suggested · ${percent(confidence)}` : "Suggested";
  return null;
}

// Plain description of a rule's conditions ("Description contains "rent" · Money out").
export function describeConditions(r: RuleFields, accountName?: (id: number) => string | undefined): string {
  const parts: string[] = [];
  if (r.desc_contains) parts.push(`contains "${r.desc_contains}"`);
  if (r.desc_starts_with) parts.push(`starts with "${r.desc_starts_with}"`);
  if (r.desc_equals) parts.push(`is "${r.desc_equals}"`);
  const min = r.amount_min_cents, max = r.amount_max_cents;
  if (min != null && max != null) parts.push(min === max ? `$${centsToDollars(min)}` : `$${centsToDollars(min)}–$${centsToDollars(max)}`);
  else if (min != null) parts.push(`$${centsToDollars(min)} or more`);
  else if (max != null) parts.push(`up to $${centsToDollars(max)}`);
  if (r.direction === "out") parts.push("money out");
  if (r.direction === "in") parts.push("money in");
  if (r.account_id != null) parts.push(accountName?.(r.account_id) ?? "one account");
  return parts.join(" · ");
}
