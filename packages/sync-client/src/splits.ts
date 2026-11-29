// Split Transaction parts on a device replica. On the wire a transaction
// carries its parts as `splits: [{ category_uuid, amount_fx }]` ([] = not
// split); locally they live in transaction_splits with integer ids. USD per
// part is derived from the transaction's own amount_usd, exactly as Cloud
// does, so every replica reports the same per-category totals.
import { asc, eq, inArray } from "drizzle-orm";
import { allocateUsdCents, type TransactionSplitData } from "@balance/core";
import { categories, transactionSplits } from "./schema.js";
import type { DbExecutor } from "./types.js";

// A transaction's parts as wire data, in order.
export function splitPartsWire(exec: DbExecutor, transactionId: number): TransactionSplitData[] {
  return exec
    .select({ category_uuid: categories.uuid, amount_fx: transactionSplits.amount_fx })
    .from(transactionSplits)
    .leftJoin(categories, eq(transactionSplits.category_id, categories.id))
    .where(eq(transactionSplits.transaction_id, transactionId))
    .orderBy(asc(transactionSplits.position), asc(transactionSplits.id))
    .all()
    .map((p) => ({ category_uuid: p.category_uuid ?? null, amount_fx: p.amount_fx }));
}

// Replace a transaction's parts with wire parts (none = not split). A part
// whose category is unknown locally keeps its amount with no category,
// mirroring ON DELETE SET NULL.
export function replaceSplitPartsFromWire(
  exec: DbExecutor,
  transactionId: number,
  amountUsd: number,
  parts: readonly TransactionSplitData[],
): void {
  exec.delete(transactionSplits).where(eq(transactionSplits.transaction_id, transactionId)).run();
  if (parts.length === 0) return;
  const uuids = [...new Set(parts.flatMap((p) => (p.category_uuid ? [p.category_uuid] : [])))];
  const idByUuid = new Map(
    uuids.length
      ? exec.select({ id: categories.id, uuid: categories.uuid }).from(categories).where(inArray(categories.uuid, uuids)).all()
          .map((c) => [c.uuid, c.id] as const)
      : [],
  );
  const usd = allocateUsdCents(parts.map((p) => p.amount_fx), amountUsd);
  exec.insert(transactionSplits).values(parts.map((p, i) => ({
    transaction_id: transactionId,
    category_id: p.category_uuid ? (idByUuid.get(p.category_uuid) ?? null) : null,
    amount_fx: p.amount_fx,
    amount_usd: usd[i],
    position: i,
  }))).run();
}
