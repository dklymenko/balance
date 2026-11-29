// Transfer matching: find pairs of ordinary rows that look like the two sides
// of one transfer between the household's own accounts (a card payment
// imported once from checking as a debit and once from the card as a
// credit). Suggestions only: nothing here links anything. Pure and
// dependency-free so devices can run the same rules.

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
// nor split, at least one imported, not dismissed. Each row is used at most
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
      if (!d.imported && !c.imported) continue;
      if (opts.dismissed?.has(transferPairKey(d.id, c.id))) continue;
      const days = daysBetween(d.date, c.date);
      if (!(days <= windowDays)) continue;
      const keyword = looksLikeTransfer(d.description, c.account_name) || looksLikeTransfer(c.description, d.account_name);
      candidates.push({ debit_id: d.id, credit_id: c.id, days, score: windowDays + 1 - days + (keyword ? TRANSFER_KEYWORD_BONUS : 0) });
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
