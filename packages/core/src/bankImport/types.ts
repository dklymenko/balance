// Provider-neutral shapes for a bank feed pull. Every provider normalizer
// (SimpleFIN today) produces these; the planner consumes them. Money is signed
// integer cents (negative = money out of the account), dates are calendar
// dates (YYYY-MM-DD) in the caller's time zone.

export type BankProvider = "simplefin";

export interface FeedAccount {
  providerAccountId: string;
  name: string;
  orgName: string;
  // Uppercase ISO-style 3-letter code ("USD"). When the provider sent something
  // that is not a 3-letter code (SimpleFIN allows custom currency URLs), the
  // raw value is kept here and `currencyIsCustom` is true so the caller can
  // decide whether to link the account.
  currency: string;
  currencyIsCustom: boolean;
  balanceCents: number;
  availableBalanceCents: number | null;
  balanceDate: string; // YYYY-MM-DD
  // Whether this account's transaction list could be read: "ok" when the
  // response carried a list, "missing" when it carried none (balances-only,
  // or the bridge could not fetch this account's rows), "invalid" when it was
  // not a list. Only "ok" means the rows below are the bank's full answer.
  transactionsStatus: FeedTransactionsStatus;
  // Rows of this account's list that were dropped as unreadable (no id, bad
  // amount or date, not an object). They are missing from `transactions`,
  // so their absence says nothing about the bank having dropped them.
  skippedTransactions: number;
}

export type FeedTransactionsStatus = "ok" | "missing" | "invalid";

export interface FeedTransaction {
  providerAccountId: string;
  providerTxId: string;
  date: string; // YYYY-MM-DD ledger date (when it happened)
  postedDate: string | null; // YYYY-MM-DD when the bank posted it, null while pending
  amountCents: number; // signed: negative = money out
  description: string;
  payee: string | null;
  notes: string | null;
  pending: boolean;
}

export interface FeedSkip {
  providerAccountId: string;
  reason: string;
}

export interface FeedResult {
  accounts: FeedAccount[];
  transactions: FeedTransaction[];
  providerErrors: string[];
  skipped: FeedSkip[];
}
