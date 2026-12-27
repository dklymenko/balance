// Transfer matching: find pairs of ordinary rows that look like the two sides
// of one transfer between the household's own accounts (a card payment
// imported once from checking as a debit and once from the card as a
// credit). Suggestions only: nothing here links anything. Pure and
// dependency-free so devices can run the same rules.

import { merchantKey } from "./categorize/merchantKey.js";
import type { TransactionType } from "./finance.js";

export interface TransferMatchRow {
  id: number;
  account_id: number;
  account_name?: string | null;
  currency: string; // the account's currency
  type: TransactionType;
  amount_fx: number; // cents, positive, in the account's currency
  date: string; // YYYY-MM-DD
  description: string;
  imported: boolean;
  split: boolean;
}

export interface TransferMatch {
  debit_id: number;
  credit_id: number;
  days: number;
  score: number;
}

export interface TransferMatchOptions {
  // Pair keys (transferPairKey) the household said are not transfers.
  dismissed?: ReadonlySet<string>;
  windowDays?: number;
  // Transaction id -> likely other account, predicted from confirmed pairs.
  directions?: ReadonlyMap<number, number>;
}

export interface TransferHistoryLeg {
  account_id: number;
  description: string;
  transfer_group_id: string | null;
  transfer_direction: "in" | "out" | null;
}

// A household-local categorical model, rebuilt from the ledger so undoing
// a transfer or syncing a correction immediately changes the training set.
// Learn the other account separately for money in and money out. A specific
// merchant takes precedence over the account-wide payment pattern.
export function predictTransferDirections(
  history: readonly TransferHistoryLeg[],
  rows: readonly TransferMatchRow[],
): Map<number, number> {
  const groups = new Map<string, TransferHistoryLeg[]>();
  for (const leg of history) {
    if (!leg.transfer_group_id) continue;
    const legs = groups.get(leg.transfer_group_id) ?? [];
    legs.push(leg);
    groups.set(leg.transfer_group_id, legs);
  }
  const votes = new Map<string, Map<number, number>>();
  const key = (id: number, direction: string, description: string) =>
    `${id}:${direction}:${merchantKey(description)}`;
  function train(leg: TransferHistoryLeg, other: number) {
    const prefix = key(leg.account_id, leg.transfer_direction!, "");
    const merchant = key(leg.account_id, leg.transfer_direction!, leg.description);
    for (const k of new Set([prefix, merchant])) {
      const counts = votes.get(k) ?? new Map<number, number>();
      counts.set(other, (counts.get(other) ?? 0) + 1);
      votes.set(k, counts);
    }
  }
  for (const legs of groups.values()) {
    if (legs.length !== 2) continue;
    const [a, b] = legs;
    if (!a.transfer_direction || !b.transfer_direction || a.transfer_direction === b.transfer_direction ||
        a.account_id === b.account_id) continue;
    train(a, b.account_id);
    train(b, a.account_id);
  }

  const predictions = new Map<number, number>();
  for (const row of rows) {
    if (row.split || row.type === "transfer") continue;
    const direction = row.type === "debit" ? "out" : "in";
    const prefix = key(row.account_id, direction, "");
    const merchant = key(row.account_id, direction, row.description);
    // Don't predict a transfer for an unrelated purchase just because its
    // account makes regular card payments. Only payment-like rows back off.
    const counts = (merchant !== prefix ? votes.get(merchant) : undefined)
      ?? (looksLikeTransfer(row.description) ? votes.get(prefix) : undefined);
    if (!counts) continue;
    const total = [...counts.values()].reduce((a, b) => a + b, 0);
    for (const [account, n] of counts) {
      if (n >= 2 && n / total >= 0.75) predictions.set(row.id, account);
    }
  }
  return predictions;
}

export const TRANSFER_MATCH_WINDOW_DAYS = 4;
// A description naming the payment beats one day of date distance... three times.
export const TRANSFER_KEYWORD_BONUS = 3;

const TRANSFER_WORDS = /\b(PAYMENT|AUTOPAY|AUTO PAY|TRANSFER|XFER|ONLINE PMT|THANK YOU)\b/i;

// Order-independent key of a pair of transaction ids.
export function transferPairKey(a: number, b: number): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

function normalize(text: string): string {
  return text.toUpperCase().replace(/[^A-Z0-9]+/g, " ").trim();
}

// True when a description reads like a transfer: a payment/transfer word, or
// the name of the other account.
export function looksLikeTransfer(description: string, otherAccountName?: string | null): boolean {
  if (TRANSFER_WORDS.test(description)) return true;
  const other = otherAccountName ? normalize(otherAccountName) : "";
  return other.length >= 3 && ` ${normalize(description)} `.includes(` ${other} `);
}

export function daysBetween(a: string, b: string): number {
  return Math.round(Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000);
}

// Candidate pairs: different accounts, one debit and one credit, the same
// amount in the same currency, dates within ±windowDays, neither a transfer
// nor split, imported or a learned direction, not dismissed. Each row is used at most
// once: pairs are taken best score first (closer dates, then a transfer-ish
// description), ties broken by date distance and ids for a stable result.
export function findTransferMatches(rows: readonly TransferMatchRow[], opts: TransferMatchOptions = {}): TransferMatch[] {
  const windowDays = opts.windowDays ?? TRANSFER_MATCH_WINDOW_DAYS;
  const eligible = (r: TransferMatchRow) => (r.type === "debit" || r.type === "credit") && !r.split && r.amount_fx > 0;
  const debits = rows.filter((r) => r.type === "debit" && eligible(r));
  const creditsByKey = new Map<string, TransferMatchRow[]>();
  for (const r of rows) {
    if (r.type !== "credit" || !eligible(r)) continue;
    const key = `${r.currency}:${r.amount_fx}`;
    const list = creditsByKey.get(key) ?? [];
    list.push(r);
    creditsByKey.set(key, list);
  }
  const candidates: TransferMatch[] = [];
  for (const d of debits) {
    for (const c of creditsByKey.get(`${d.currency}:${d.amount_fx}`) ?? []) {
      if (c.account_id === d.account_id || c.id === d.id) continue;
      const learned = opts.directions?.get(d.id) === c.account_id || opts.directions?.get(c.id) === d.account_id;
      if (!d.imported && !c.imported && !learned) continue;
      if (opts.dismissed?.has(transferPairKey(d.id, c.id))) continue;
      const days = daysBetween(d.date, c.date);
      if (!(days <= windowDays)) continue;
      // A pair of payment descriptions outranks a payment paired with a
      // same-amount refund. A familiar route outweighs small posting delays.
      const keywords = Number(looksLikeTransfer(d.description, c.account_name)) +
        Number(looksLikeTransfer(c.description, d.account_name));
      // Break otherwise identical ties in favor of two bank rows rather
      // than pairing one with an older manual copy flagged as a duplicate.
      const bankPair = d.imported && c.imported ? 0.5 : 0;
      const score = windowDays + 1 - days + keywords * TRANSFER_KEYWORD_BONUS +
        (learned ? windowDays + 1 : 0) + bankPair;
      candidates.push({ debit_id: d.id, credit_id: c.id, days, score });
    }
  }
  candidates.sort((a, b) => b.score - a.score || a.days - b.days || a.debit_id - b.debit_id || a.credit_id - b.credit_id);
  const used = new Set<number>();
  const out: TransferMatch[] = [];
  for (const m of candidates) {
    if (used.has(m.debit_id) || used.has(m.credit_id)) continue;
    used.add(m.debit_id);
    used.add(m.credit_id);
    out.push(m);
  }
  return out;
}
