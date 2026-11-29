import { asc, inArray, isNotNull, ne, and, or } from "drizzle-orm";
import { buildMerchantMemory, merchantKey, memorySplitSuggestion, type CatTx } from "@balance/core";
import type { DrizzleDB } from "../db/types.js";
import { categories, transactions, transactionSplits } from "../db/schema.js";
import { isSplitTx } from "./categorizedLines.js";

// "Usually split": the Split Transactions suggestion Balance Cloud puts on
// review rows, computed here from the local ledger with the shared core
// rule (memorySplitSuggestion: a merchant split at least
// USUALLY_SPLIT_SHARE of the time and at least USUALLY_SPLIT_MIN_COUNT
// times), so Standalone and Synced Desktop give the same answer offline.

type Exec = Pick<DrizzleDB, "select">;

export interface SuggestionRow {
  id: number;
  description: string;
  amount_fx: number; // cents
  type: string;
  category_id: number | null;
  needs_review?: boolean;
  splits: readonly unknown[];
}

// Rows that get a suggestion: not a transfer, not split, and Unreviewed or
// uncategorized (Cloud's review rows).
export function isReviewRow(r: SuggestionRow): boolean {
  return r.type !== "transfer" && r.splits.length === 0 && (r.needs_review === true || r.category_id == null);
}

const signed = (r: { amount_fx: number; type: string }) => (r.type === "debit" ? -r.amount_fx : r.amount_fx);

// What teaches the memory, per row (Cloud's trainingExample): categorized or
// split non-transfers. A categorized row still awaiting review is a machine
// guess from Cloud's categorizer (choosing a category reviews a row), so it
// is left out, as Cloud leaves out unreviewed machine labels. Reviewed
// imports weigh 2.
async function trainingSet(exec: Exec, keys: Set<string>): Promise<CatTx[]> {
  const rows = await exec.select({
    id: transactions.id, date: transactions.date, description: transactions.description,
    amount_fx: transactions.amount_fx, type: transactions.type, account_id: transactions.account_id,
    category_id: transactions.category_id, needs_review: transactions.needs_review,
    external_id: transactions.external_id,
  }).from(transactions)
    .where(and(ne(transactions.type, "transfer"), or(isNotNull(transactions.category_id), isSplitTx())))
    .orderBy(asc(transactions.date), asc(transactions.id));
  const relevant = rows.filter((r) => keys.has(merchantKey(r.description)));
  const splitIds = relevant.filter((r) => r.category_id == null).map((r) => r.id);
  const parts = new Map<number, { categoryId: number | null; amountCents: number }[]>();
  for (let i = 0; i < splitIds.length; i += 500) {
    const chunk = await exec.select({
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
  return relevant.flatMap((r): CatTx[] => {
    const weight = r.external_id != null && !r.needs_review ? 2 : 1;
    const base = { date: r.date, description: r.description, amountCents: signed(r), accountId: r.account_id, weight };
    const split = parts.get(r.id);
    if (split?.length) return [{ ...base, categoryId: null, splits: split }];
    if (r.category_id == null || r.needs_review) return [];
    return [{ ...base, categoryId: r.category_id }];
  });
}

// split_suggestion per review row id ({ category_ids }, most used first);
// rows without one are absent. Categories are limited to the row's
// direction (no income category on money out).
export async function splitSuggestionsFor(exec: Exec, rows: readonly SuggestionRow[], today = new Date().toISOString().slice(0, 10)) {
  const out = new Map<number, { category_ids: number[] }>();
  const review = rows.filter(isReviewRow);
  const keys = new Set(review.map((r) => merchantKey(r.description)).filter((k) => k !== ""));
  if (keys.size === 0) return out;
  const memory = buildMerchantMemory(await trainingSet(exec, keys), { asOf: today });
  const cats = await exec.select({ id: categories.id, kind: categories.kind }).from(categories);
  const all = cats.map((c) => c.id);
  const debit = cats.filter((c) => c.kind !== "income").map((c) => c.id);
  for (const r of review) {
    const s = memorySplitSuggestion({ description: r.description }, memory, signed(r) < 0 ? debit : all);
    if (s) out.set(r.id, { category_ids: s.categories });
  }
  return out;
}
