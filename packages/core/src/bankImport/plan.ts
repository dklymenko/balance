// Pure import planner for ONE linked account: given this pull's rows and the
// ledger rows already there, decide what to insert, settle, redate and
// remove.
//
// Product rules (do not loosen without a decision record):
// - Only rows the bank feed created (`imported === true`) may ever be settled,
//   redated or removed. Manual, CSV and pre-sync rows are never edited, removed,
//   merged or re-linked; at most a NEW row is flagged as their possible
//   duplicate, and the user decides.
// - Pending rows mirror the bank: an imported pending row the bank no longer
//   reports is removed.
// - Some banks (Chase via MX) give the POSTED transaction a new bank ID. A new
//   posted row is the posted version of an imported pending row of the same
//   account when the pending row has exactly the same signed amount, is dated
//   on or up to REKEY_WINDOW_DAYS before it, and the bank no longer reports
//   the pending row under its own ID. Then the pending row is settled in
//   place and re-keyed to the new bank ID (its uuid, the sync identity, stays),
//   so everything the person set on it survives. Pairs are one-to-one,
//   closest date first, then earliest. A different amount (a tip, a hotel
//   hold) never pairs: that pending row is removed and the posted row is new.
// - An existing row is recognised by its uuid or by its external id (a
//   re-keyed row's external id no longer derives its uuid).
// - An imported row's date is the bank's: when a posted row's date in the
//   feed differs from the one stored (e.g. a date-only value once read a day
//   early), the row is redated to the feed's date. Nothing else changes.
// - A failed pull changes nothing. A pull whose rows may be incomplete
//   (allowRemovals: false) adds and settles but never removes.

import { dayNumber } from "./dates.js";
import { deriveTransactionUuid, externalIdFor } from "./ids.js";
import type { BankProvider, FeedTransaction } from "./types.js";

export interface ExistingRow {
  uuid: string;
  date: string; // YYYY-MM-DD
  amountCents: number; // signed: negative = money out
  description: string;
  externalId: string | null;
  imported: boolean;
  pending: boolean;
}

export interface PlannedInsert {
  uuid: string;
  externalId: string;
  tx: FeedTransaction;
  possibleDuplicateOf: string | null;
}

export interface PlannedSettle {
  uuid: string;
  tx: FeedTransaction;
  // Set when the bank posted the pending row under a new bank ID: the row
  // keeps its uuid and its external id becomes this (the posted row's).
  newExternalId?: string;
}

// An imported posted row whose stored date differs from the feed's date:
// update the date only.
export interface PlannedRedate {
  uuid: string;
  tx: FeedTransaction;
}

export interface ImportPlan {
  inserts: PlannedInsert[];
  settle: PlannedSettle[]; // imported pending row now posted (same bank ID, or re-keyed to a new one): update in place
  redate: PlannedRedate[]; // imported posted row, same bank ID, posted in the feed under another date
  removePending: string[]; // uuids of imported pending rows the bank no longer reports
  unchanged: number;
}

export interface PlanAccountImportInput {
  provider: BankProvider;
  fetched: FeedTransaction[];
  fetchSucceeded: boolean;
  existing: ExistingRow[];
  // False when `fetched` may be incomplete even though the fetch succeeded
  // (the provider reported errors, or some of this account's rows could not
  // be read): new rows are still inserted and pending rows still settle, but
  // no pending row is removed for being absent. Default true.
  allowRemovals?: boolean;
}

export const DUPLICATE_WINDOW_DAYS = 3;
// How many days a pending row may be dated before the posted row that
// replaces it under a new bank ID.
export const REKEY_WINDOW_DAYS = 7;

// The description a ledger row gets from a feed row: the bank's own
// description, cleaned of whitespace, never the provider's shortened payee
// ("FIDELITY HSA CLAIM 0412", not "Fidelity"). The full text is what the person
// recognises and what categorization learns merchants from. Writers must use
// this so the planner's description comparison sees what is actually stored.
export function ledgerDescription(tx: FeedTransaction): string {
  return tx.description;
}

export function normalizeDescription(s: string): string {
  return s.toLowerCase().replace(/\s+/g, " ").trim();
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const byTx = (a: FeedTransaction, b: FeedTransaction) =>
  cmp(a.date, b.date) || cmp(a.providerTxId, b.providerTxId);

interface Candidate {
  uuid: string;
  day: number;
  date: string;
  amountCents: number;
  description: string; // normalized
  externalId: string | null;
  imported: boolean;
  pending: boolean;
}

export function planAccountImport(input: PlanAccountImportInput): ImportPlan {
  const { provider, fetched, fetchSucceeded, existing } = input;
  const allowRemovals = input.allowRemovals !== false;
  if (!fetchSucceeded) return { inserts: [], settle: [], redate: [], removePending: [], unchanged: 0 };

  const accountIds = new Set(fetched.map((t) => t.providerAccountId));
  if (accountIds.size > 1) throw new Error("planAccountImport takes one account's rows at a time");

  // Same bank row twice in one pull: keep one, preferring the posted copy.
  const fetchedByUuid = new Map<string, FeedTransaction>();
  for (const tx of [...fetched].sort(byTx)) {
    const uuid = deriveTransactionUuid(provider, tx.providerAccountId, tx.providerTxId);
    const prior = fetchedByUuid.get(uuid);
    if (!prior || (prior.pending && !tx.pending)) fetchedByUuid.set(uuid, tx);
  }

  // A fetched row is an existing row when it derives that row's uuid or
  // carries its external id (a row re-keyed to a new bank ID keeps its old
  // uuid).
  const existingByUuid = new Map<string, ExistingRow>();
  const existingByExternalId = new Map<string, ExistingRow>();
  for (const row of existing) {
    existingByUuid.set(row.uuid, row);
    if (row.externalId !== null && (!existingByExternalId.has(row.externalId) || row.imported === true)) {
      existingByExternalId.set(row.externalId, row);
    }
  }
  // HARD RULE, enforced here and nowhere else: settle/redate/remove only ever
  // look at rows the bank feed created.
  const importedByUuid = new Map<string, ExistingRow>();
  for (const row of existing) if (row.imported === true) importedByUuid.set(row.uuid, row);

  let newTxs: { uuid: string; tx: FeedTransaction }[] = [];
  const settle: PlannedSettle[] = [];
  const redate: PlannedRedate[] = [];
  const reported = new Set<string>(); // uuids of existing rows this pull reports
  let unchanged = 0;
  for (const [uuid, tx] of fetchedByUuid) {
    const row = existingByUuid.get(uuid) ??
      existingByExternalId.get(externalIdFor(provider, tx.providerAccountId, tx.providerTxId));
    if (!row) {
      newTxs.push({ uuid, tx });
      continue;
    }
    // A re-keyed row can be reported under both its old and its new bank ID:
    // the first (in feed order) speaks for it.
    if (reported.has(row.uuid)) { unchanged++; continue; }
    reported.add(row.uuid);
    const mine = importedByUuid.get(row.uuid);
    if (mine && mine.pending && !tx.pending) settle.push({ uuid: mine.uuid, tx }); // a settle writes the date too
    else if (mine && !mine.pending && !tx.pending && mine.date !== tx.date) redate.push({ uuid: mine.uuid, tx });
    else unchanged++;
  }

  // Posted under a new bank ID: pair new posted rows with imported pending
  // rows the bank no longer reports (same signed amount, pending dated on or
  // up to REKEY_WINDOW_DAYS before the posted row). One-to-one, closest date
  // first, then earliest.
  const pairs: { uuid: string; tx: FeedTransaction; row: ExistingRow; gap: number }[] = [];
  for (const { uuid, tx } of newTxs) {
    if (tx.pending) continue;
    for (const row of importedByUuid.values()) {
      if (!row.pending || reported.has(row.uuid) || row.amountCents !== tx.amountCents) continue;
      const gap = dayNumber(tx.date) - dayNumber(row.date);
      if (gap >= 0 && gap <= REKEY_WINDOW_DAYS) pairs.push({ uuid, tx, row, gap });
    }
  }
  pairs.sort((a, b) => a.gap - b.gap || cmp(a.row.date, b.row.date) || byTx(a.tx, b.tx) || cmp(a.row.uuid, b.row.uuid));
  const pairedTxs = new Set<string>();
  for (const { uuid, tx, row } of pairs) {
    if (pairedTxs.has(uuid) || reported.has(row.uuid)) continue;
    pairedTxs.add(uuid);
    reported.add(row.uuid);
    settle.push({ uuid: row.uuid, tx, newExternalId: externalIdFor(provider, tx.providerAccountId, tx.providerTxId) });
  }
  newTxs = newTxs.filter((n) => !pairedTxs.has(n.uuid));

  const removePending = !allowRemovals ? [] : [...importedByUuid.values()]
    .filter((row) => row.pending && !reported.has(row.uuid))
    .sort((a, b) => cmp(a.date, b.date) || cmp(a.uuid, b.uuid))
    .map((row) => row.uuid);
  const removed = new Set(removePending);

  // Possible-duplicate candidates: the ledger as it will look after this
  // plan's settles, redates and removals, plus inserts planned earlier in
  // this pass.
  const settledByUuid = new Map(settle.map((s) => [s.uuid, s]));
  const redatedByUuid = new Map(redate.map((r) => [r.uuid, r.tx.date]));
  const candidates: Candidate[] = [];
  for (const row of existing) {
    if (removed.has(row.uuid)) continue;
    const settled = row.imported ? settledByUuid.get(row.uuid) : undefined;
    const redated = row.imported ? redatedByUuid.get(row.uuid) : undefined;
    const date = settled ? settled.tx.date : redated ?? row.date;
    candidates.push({
      uuid: row.uuid,
      day: dayNumber(date),
      date,
      amountCents: settled ? settled.tx.amountCents : row.amountCents,
      description: normalizeDescription(row.description),
      externalId: settled?.newExternalId ?? row.externalId,
      imported: row.imported === true,
      pending: settled ? false : row.pending,
    });
  }

  // Each non-imported row backs at most one flag under rule (a), so two new
  // identical charges against one manual entry flag only the first (closest
  // date, then earliest in plan order); the second can still be flagged by
  // rule (b). Rule (b) only applies to new POSTED rows: a pending row is
  // still settling and matching it by description would flag every
  // routine repeat purchase while it waits.
  const claimedManual = new Set<string>();
  const inserts: PlannedInsert[] = [];
  for (const { uuid, tx } of newTxs.sort((a, b) => byTx(a.tx, b.tx))) {
    const externalId = externalIdFor(provider, tx.providerAccountId, tx.providerTxId);
    const day = dayNumber(tx.date);
    const near = candidates.filter(
      (c) => c.amountCents === tx.amountCents && Math.abs(c.day - day) <= DUPLICATE_WINDOW_DAYS,
    );
    const closest = (list: Candidate[]) =>
      list.sort((a, b) => Math.abs(a.day - day) - Math.abs(b.day - day) || cmp(a.date, b.date) || cmp(a.uuid, b.uuid))[0];

    let match = closest(near.filter((c) => !c.imported && !claimedManual.has(c.uuid)));
    if (match) claimedManual.add(match.uuid);
    else if (!tx.pending) {
      const description = normalizeDescription(ledgerDescription(tx));
      match = closest(near.filter(
        (c) => c.imported && !c.pending && c.externalId !== externalId && c.description === description,
      ));
    }

    inserts.push({ uuid, externalId, tx, possibleDuplicateOf: match ? match.uuid : null });
    candidates.push({
      uuid,
      day,
      date: tx.date,
      amountCents: tx.amountCents,
      description: normalizeDescription(ledgerDescription(tx)),
      externalId,
      imported: true,
      pending: tx.pending,
    });
  }

  settle.sort((a, b) => byTx(a.tx, b.tx));
  redate.sort((a, b) => byTx(a.tx, b.tx));
  return { inserts, settle, redate, removePending, unchanged };
}
