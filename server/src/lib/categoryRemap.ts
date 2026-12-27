import { createHash, randomUUID } from "node:crypto";
import { and, countDistinct, eq, inArray, ne, sql } from "drizzle-orm";
import { categories, transactions, transactionSplits } from "../db/schema.js";
import type { DrizzleDB } from "../db/types.js";
import { lineCategoryId, splitsJoin } from "../lib/categorizedLines.js";
import { runTransaction } from "../db/tx.js";
import { recordChange } from "./ledgerHooks.js";
import { markCategorizationDirty } from "./categorization.js";

function fail(message: string, status = 400): never {
  throw Object.assign(new Error(message), { status });
}

// Count a transaction once per category even if several of its parts share
// that category. Parents count their own lines, never a child's lines.
export async function categoryUsage(db: DrizzleDB) {
  const since = new Date(Date.now() - 364 * 86400000).toISOString().slice(0, 10);
  const today = new Date().toISOString().slice(0, 10);
  const rows = await db.select({
    id: lineCategoryId(),
    total: countDistinct(transactions.id),
    recent: countDistinct(sql`CASE WHEN ${transactions.date} BETWEEN ${since} AND ${today} THEN ${transactions.id} END`),
  }).from(transactions).leftJoin(transactionSplits, splitsJoin())
    .where(and(ne(transactions.type, "transfer")))
    .groupBy(lineCategoryId());
  return { since, rows };
}

function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export async function remapCategory(
  db: DrizzleDB,
  from: number, to: number,
  action: { mode: "preview" } | { mode: "apply"; version: string },
) {
  if (from === to) fail("Choose a different destination category.");
  return runTransaction(db, async (tx) => {
    const cats = await tx.select().from(categories)
      .where(and(inArray(categories.id, [from, to]))).orderBy(categories.id);
    const source = cats.find(c => c.id === from);
    const target = cats.find(c => c.id === to);
    if (!source || !target) fail("Category no longer available. Refresh and try again.", 404);

    // Existing split edits lock/update their parent. Lock those parents in
    // stable order before comparing the preview and writing its exact ids.
    const lines = await tx.select({
      id: transactions.id, uuid: transactions.uuid, type: transactions.type,
      date: transactions.date, updated: transactions.updated_at,
      review: transactions.needs_review, amount: transactions.amount_fx,
      part: transactionSplits.id, position: transactionSplits.position, partAmount: transactionSplits.amount_fx,
    }).from(transactions).leftJoin(transactionSplits, splitsJoin())
      .where(and(ne(transactions.type, "transfer"), eq(lineCategoryId(), from)))
      .orderBy(transactions.id, transactionSplits.position);
    if (!lines.length) fail("No matching transactions. Refresh and try again.", 409);
    if (target.kind === "income" && lines.some(line => line.type === "debit")) {
      fail("An income-only category cannot receive expenses. Choose an expense or dual-purpose category.");
    }
    const groups = new Map<number, typeof lines>();
    for (const line of lines) {
      if (!groups.has(line.id)) groups.set(line.id, []);
      groups.get(line.id)!.push(line);
    }
    const partIds = lines.flatMap(line => line.part == null ? [] : [line.part]);
    const summary = {
      version: fingerprint([cats, lines]), count: groups.size, parts: partIds.length,
      unreviewed: [...groups.values()].filter(([line]) => line.review).length,
      source: source.name, target: target.name,
    };
    if (action.mode === "preview") return summary;
    if (action.mode === "apply" && action.version !== summary.version) {
      fail("The categories or matching transactions changed. Preview again before moving them.", 409);
    }
    const changedAt = new Date().toISOString();
    const ids = [...groups.keys()];
    for (let i = 0; i < partIds.length; i += 500) {
      await tx.update(transactionSplits).set({ category_id: to })
        .where(and(inArray(transactionSplits.id, partIds.slice(i, i + 500)), eq(transactionSplits.category_id, from)));
    }
    for (let i = 0; i < ids.length; i += 500) {
      await tx.update(transactions).set({
        // The parent of a split remains uncategorized.
        category_id: sql`CASE WHEN ${transactions.category_id} = ${from} THEN ${to} ELSE ${transactions.category_id} END`,
        category_source: "user", updated_at: changedAt,
      }).where(and(inArray(transactions.id, ids.slice(i, i + 500))));
    }
    for (const group of groups.values()) {
      recordChange({
        entity: "transaction", entityUuid: group[0].uuid, op: "upsert",
        remap: {
          type: "category_remap", op_id: randomUUID(), uuid: group[0].uuid,
          source_uuid: source.uuid, target_uuid: target.uuid, version: matchVersion(group),
        },
      });
    }
    markCategorizationDirty(tx, groups.size);
    return summary;
  });
}

// A device sends intent per row, never a replacement copy of a bank row.
// Fingerprint only portable fields, since local ids and timestamps differ.
function matchVersion(lines: { type: string; amount: number; position: number | null; partAmount: number | null }[]) {
  return fingerprint(lines.map(l => [l.type, l.amount, l.position, l.partAmount]));
}
