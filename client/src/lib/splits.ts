import { parseAmountInput } from "@/lib/calc";

// Split Transactions: one transaction shared across categories. Parts are
// category + amount (dollars, positive, the transaction's own currency) and
// add up exactly to the transaction's amount. All math here is in cents.
// Ported from Balance Cloud's client/src/lib/splits.ts; Desktop saves a split
// through PATCH /api/transactions/:id { splits } so it syncs like any edit.

export interface SplitPart {
  category_id: number | null;
  category_name: string | null;
  amount: number;
  amount_usd: number;
}

// What PATCH { splits } takes.
export interface SplitPartInput {
  category_id: number;
  amount: number;
}

export interface SplitSuggestion {
  category_ids: number[];
}

export const MAX_SPLIT_PARTS = 50;

export const toCents = (dollars: number) => Math.round(dollars * 100);

// A part's amount field -> cents, using the transaction form's parser (plain
// number or "12+3" expression, optional matching currency symbol). Blank or
// invalid -> null.
export function partCents(raw: string, currency: string): number | null {
  if (!raw.trim()) return null;
  const { value } = parseAmountInput(raw, currency);
  return value === null || !Number.isFinite(value) ? null : toCents(value);
}

// Cents still to assign: total - the parts entered so far (blank or invalid
// amounts count as 0). Negative = over.
export function remainingCents(totalCents: number, amounts: string[], currency: string): number {
  return amounts.reduce((left, raw) => left - (partCents(raw, currency) ?? 0), totalCents);
}

export interface DraftPart {
  category_id: number | null;
  amount: string;
}

// Save is allowed only for at least 2 parts (and at most 50), each with a
// category and a positive amount, that add up exactly to the total.
export function canSaveSplit(totalCents: number, parts: DraftPart[], currency: string): boolean {
  if (parts.length < 2 || parts.length > MAX_SPLIT_PARTS) return false;
  for (const p of parts) {
    if (p.category_id == null) return false;
    const c = partCents(p.amount, currency);
    if (c === null || c <= 0) return false;
  }
  return remainingCents(totalCents, parts.map((p) => p.amount), currency) === 0;
}

export function draftToInput(parts: DraftPart[], currency: string): SplitPartInput[] {
  return parts.map((p) => ({ category_id: p.category_id as number, amount: (partCents(p.amount, currency) ?? 0) / 100 }));
}

// Cents as an editable amount string ("12.5" -> "12.50").
export const centsToInput = (cents: number) => (cents / 100).toFixed(2);

// The part rows a dialog opens with: an existing split as it is; else the
// suggested categories (most used first) with blank amounts; else two empty
// parts, the first in the transaction's current category.
export function initialDraft(splits: SplitPart[] | undefined, suggestion: number[] | null | undefined, currentCategoryId: number | null): DraftPart[] {
  if (splits && splits.length > 0) {
    return splits.map((p) => ({ category_id: p.category_id, amount: centsToInput(toCents(p.amount)) }));
  }
  const suggested = [...new Set(suggestion ?? [])];
  if (suggested.length > 0) {
    const rows = suggested.slice(0, MAX_SPLIT_PARTS).map((id) => ({ category_id: id as number | null, amount: "" }));
    while (rows.length < 2) rows.push({ category_id: null, amount: "" });
    return rows;
  }
  return [{ category_id: currentCategoryId, amount: "" }, { category_id: null, amount: "" }];
}

// The part to suggest when unsplitting: the largest (first on a tie).
export function largestPartCategory(splits: SplitPart[]): number | null {
  let best: SplitPart | null = null;
  for (const p of splits) if (!best || p.amount > best.amount) best = p;
  return best?.category_id ?? null;
}

// The row as PATCH /api/transactions/:id needs it (amounts in dollars).
export interface SplitRow {
  id: number;
  account_id: number;
  date: string;
  description: string;
  amount_fx: number;
  exchange_rate: number;
  type: "debit" | "credit" | "transfer";
  exclude_from_reports?: boolean;
}

async function patchRow<T>(row: SplitRow, change: { category_id: number | null; splits: SplitPartInput[] }, fallback: string): Promise<T> {
  const res = await fetch(`/api/transactions/${row.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      account_id: row.account_id, date: row.date, description: row.description, amount_fx: row.amount_fx,
      exchange_rate: row.exchange_rate, type: row.type, exclude_from_reports: row.exclude_from_reports ?? false,
      ...change,
    }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { error?: unknown }));
    throw new Error(typeof body?.error === "string" ? body.error : fallback);
  }
  return res.json();
}

// Split (or re-split) a row -> the transaction with its splits.
export function saveSplit<T = unknown>(row: SplitRow, parts: SplitPartInput[]): Promise<T> {
  return patchRow<T>(row, { category_id: null, splits: parts }, "Couldn't split the transaction");
}

// Back to one category (null = none) -> the transaction.
export function removeSplit<T = unknown>(row: SplitRow, categoryId: number | null): Promise<T> {
  return patchRow<T>(row, { category_id: categoryId, splits: [] }, "Couldn't unsplit the transaction");
}
