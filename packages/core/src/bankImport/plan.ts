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
//   reports is removed. A posted row with a different bank ID from a pending
//   one is a brand-new row; nothing is carried over from the pending one.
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
}

// An imported posted row whose stored date differs from the feed's date:
// update the date only.
export interface PlannedRedate {
  uuid: string;
  tx: FeedTransaction;
}

export interface ImportPlan {
  inserts: PlannedInsert[];
  settle: PlannedSettle[]; // imported pending row, same bank ID now posted: update in place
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

  const existingByUuid = new Map<string, ExistingRow>();
  for (const row of existing) existingByUuid.set(row.uuid, row);
  // HARD RULE, enforced here and nowhere else: settle/redate/remove only ever
  // look at rows the bank feed created.
  const importedByUuid = new Map<string, ExistingRow>();
  for (const row of existing) if (row.imported === true) importedByUuid.set(row.uuid, row);

  const newTxs: { uuid: string; tx: FeedTransaction }[] = [];
  const settle: PlannedSettle[] = [];
  const redate: PlannedRedate[] = [];
  let unchanged = 0;
  for (const [uuid, tx] of fetchedByUuid) {
    if (!existingByUuid.has(uuid)) {
      newTxs.push({ uuid, tx });
      continue;
    }
    const mine = importedByUuid.get(uuid);
    if (mine && mine.pending && !tx.pending) settle.push({ uuid, tx }); // a settle writes the date too
    else if (mine && !mine.pending && !tx.pending && mine.date !== tx.date) redate.push({ uuid, tx });
    else unchanged++;
  }

  const removePending = !allowRemovals ? [] : [...importedByUuid.values()]
    .filter((row) => row.pending && !fetchedByUuid.has(row.uuid))
    .sort((a, b) => cmp(a.date, b.date) || cmp(a.uuid, b.uuid))
    .map((row) => row.uuid);
  const removed = new Set(removePending);

  // Possible-duplicate candidates: the ledger as it will look after this
  // plan's settles, redates and removals, plus inserts planned earlier in
  // this pass.
  const settledByUuid = new Map(settle.map((s) => [s.uuid, s.tx]));
  const redatedByUuid = new Map(redate.map((r) => [r.uuid, r.tx.date]));
  const candidates: Candidate[] = [];
  for (const row of existing) {
    if (removed.has(row.uuid)) continue;
    const settled = row.imported ? settledByUuid.get(row.uuid) : undefined;
    const redated = row.imported ? redatedByUuid.get(row.uuid) : undefined;
    const date = settled ? settled.date : redated ?? row.date;
    candidates.push({
      uuid: row.uuid,
      day: dayNumber(date),
      date,
      amountCents: settled ? settled.amountCents : row.amountCents,
      description: normalizeDescription(row.description),
      externalId: row.externalId,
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
