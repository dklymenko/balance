import { eq, inArray, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { DrizzleDB } from "../db/types.js";
import { categories, transactions, transactionSplits } from "../db/schema.js";

// Categorized lines (ported from Balance Cloud's lib/categorizedLines.ts so
// both editions report the same totals): the one place reports learn what
// category money went to. A Split Transaction has no category of its own
// (category_id NULL); its parts carry the categories and their share of
// amount_usd. Joining transactions LEFT JOIN transaction_splits (splitsJoin)
// yields one line per unsplit transaction and one per part of a split one,
// while every transaction-level filter (type, date, account, labels,
// exclusion) still applies to all of a transaction's parts. Totals over the
// lines equal totals over the transactions, because parts sum exactly to
// amount_usd.

// ON clause for .leftJoin(transactionSplits, splitsJoin()).
export const splitsJoin = () => eq(transactionSplits.transaction_id, transactions.id);

// The line's category and USD cents (fresh fragments per call, so the same
// expression can sit in select, group by and where).
export const lineCategoryId = () => sql<number | null>`(CASE WHEN ${transactionSplits.id} IS NULL THEN ${transactions.category_id} ELSE ${transactionSplits.category_id} END)`;
export const lineAmountUsd = () => sql<number>`(CASE WHEN ${transactionSplits.id} IS NULL THEN ${transactions.amount_usd} ELSE ${transactionSplits.amount_usd} END)`;
export const lineIsSplit = () => sql<boolean>`(${transactionSplits.id} IS NOT NULL)`;

// Resolve the two-level tree on read. Changing or reparenting a category
// affects historical reports without editing any transactions.
export function excludedCategoryIds(db: DrizzleDB) {
  const excluded = db.select({ id: categories.id }).from(categories)
    .where(eq(categories.exclude_from_reports, true));
  return db.select({ id: categories.id }).from(categories)
    .where(or(
      eq(categories.exclude_from_reports, true),
      inArray(categories.parent_id, excluded),
    ));
}

// A NULL category is uncategorized and still counts, even if other
// categories have been excluded.
export const reportableLine = (db: DrizzleDB) =>
  sql`${inArray(lineCategoryId(), excludedCategoryIds(db))} IS NOT TRUE`;

// Transaction-level predicates (no join needed) for list filters.
export const isSplitTx = () =>
  sql`EXISTS (SELECT 1 FROM ${transactionSplits} WHERE ${transactionSplits.transaction_id} = ${transactions.id})`;

// A transaction is in these categories when it, or any of its parts, is.
export function inCategories(ids: number[] | SQLWrapper): SQL {
  return or(
    inArray(transactions.category_id, ids as SQLWrapper),
    sql`EXISTS (SELECT 1 FROM ${transactionSplits} WHERE ${transactionSplits.transaction_id} = ${transactions.id} AND ${inArray(transactionSplits.category_id, ids as SQLWrapper)})`,
  )!;
}

// For one-row-per-transaction reads (subscriptions): the category of the
// largest part when split.
export const leadCategoryName = () => sql<string | null>`COALESCE(${categories.name}, (
  SELECT c.name FROM ${transactionSplits} s2 JOIN ${categories} c ON c.id = s2.category_id
  WHERE s2.transaction_id = ${transactions.id}
  ORDER BY s2.amount_fx DESC, s2.position ASC LIMIT 1))`;
