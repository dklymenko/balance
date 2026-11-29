// Split Transactions: one transaction's amount divided across categories.
// Shared by every edition so the parts' rules and their USD derivation
// never drift. All money is integer cents.
import { isStorableCents, type TransactionType } from "./finance.js";

export const MIN_SPLIT_PARTS = 2;
export const MAX_SPLIT_PARTS = 50;

// Structural rules for a split of a transaction (`amountFx` cents, `type`):
// 2..MAX_SPLIT_PARTS positive integer-cent parts summing exactly to the
// amount, never on a transfer. Category rules (ownership, income vs
// expense) are the caller's. Returns an error message or null.
export function splitPartsError(
  amountFx: number,
  type: TransactionType,
  parts: readonly { amount_fx: number }[],
): string | null {
  if (type === "transfer") return "Transfers can't be split.";
  if (parts.length < MIN_SPLIT_PARTS) return `A split needs at least ${MIN_SPLIT_PARTS} parts.`;
  if (parts.length > MAX_SPLIT_PARTS) return `A split has at most ${MAX_SPLIT_PARTS} parts.`;
  let sum = 0;
  for (const p of parts) {
    if (!isStorableCents(p.amount_fx) || p.amount_fx <= 0) return "Each part must be a positive amount.";
    sum += p.amount_fx;
  }
  if (sum !== amountFx) return "The parts must add up exactly to the transaction amount.";
  return null;
}

// Each part's share of `totalUsd` (the transaction's stored amount_usd),
// by largest remainder: proportional to the parts' amount_fx, floored, with
// the leftover cents going to the largest fractional remainders (earlier
// parts win ties). The result always sums exactly to totalUsd.
export function allocateUsdCents(partsFx: readonly number[], totalUsd: number): number[] {
  const totalFx = partsFx.reduce((s, x) => s + x, 0);
  if (partsFx.length === 0) return [];
  if (totalFx <= 0) return partsFx.map((_, i) => (i === 0 ? totalUsd : 0));
  const T = BigInt(totalUsd);
  const F = BigInt(totalFx);
  const base: number[] = [];
  const rem: { i: number; r: bigint }[] = [];
  let allocated = 0;
  partsFx.forEach((fx, i) => {
    const num = T * BigInt(fx);
    const q = num / F;
    base.push(Number(q));
    allocated += Number(q);
    rem.push({ i, r: num % F });
  });
  rem.sort((a, b) => (a.r === b.r ? a.i - b.i : a.r > b.r ? -1 : 1));
  for (let k = 0; k < totalUsd - allocated; k++) base[rem[k % rem.length].i] += 1;
  return base;
}
