// SimpleFIN Protocol "Account Set" → provider-neutral FeedResult.
//
// Pure and total over well-formed-ish input: a bad row is skipped and listed
// in `skipped` with a reason (never repaired by guessing, and never given an
// invented ID); only a response that is not an Account Set at all throws.

import { MAX_CENTS } from "../finance.js";
import { SimpleFinError } from "./errors.js";
import { bankDate, isValidTimeZone } from "./dates.js";
import type { FeedAccount, FeedResult, FeedSkip, FeedTransaction } from "./types.js";

export interface NormalizeOptions {
  // IANA zone used to turn Unix timestamps into calendar dates. Default "UTC".
  // A timestamp at exactly midnight UTC is a date-only value and keeps its
  // UTC date whatever the zone (see bankDate).
  timeZone?: string;
}

export const FALLBACK_DESCRIPTION = "Bank transaction";
export const FALLBACK_ACCOUNT_NAME = "Bank account";

const MAX_PROVIDER_ERROR_LENGTH = 500;

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

// Exact decimal-string → integer cents. Accepts an optional sign (+ or -),
// digits, and up to two decimals ("100", "-33.2", "+0.05", ".5"). More than
// two decimals is rejected unless the extra digits are all zero ("1.230"):
// rounding a bank amount would silently change money, so the row is skipped
// instead. A JSON number is accepted via its shortest round-trip string
// (33.29 → "33.29"), which is exact for any amount a bank can send.
export function parseDecimalCents(raw: unknown): { cents: number } | { error: string } {
  let s: string;
  if (typeof raw === "string") s = raw.trim();
  else if (typeof raw === "number" && Number.isFinite(raw)) s = String(raw);
  else return { error: "amount is missing or not a string" };

  const m = /^([+-])?(\d*)(?:\.(\d*))?$/.exec(s);
  if (!m || (m[2] === "" && (m[3] ?? "") === "")) return { error: `amount "${s.slice(0, 40)}" is not a decimal number` };
  const intPart = m[2].replace(/^0+(?=\d)/, "") || "0";
  let frac = m[3] ?? "";
  if (frac.length > 2) {
    if (!/^0*$/.test(frac.slice(2))) return { error: `amount "${s.slice(0, 40)}" has more than 2 decimal places` };
    frac = frac.slice(0, 2);
  }
  // 11 integer digits already exceed the 32-bit cents limit; checking length
  // first keeps the arithmetic below in exact safe-integer range.
  if (intPart.length > 11) return { error: "amount is outside the supported money range" };
  const magnitude = Number(intPart) * 100 + Number(frac.padEnd(2, "0"));
  if (magnitude > MAX_CENTS) return { error: "amount is outside the supported money range" };
  const cents = m[1] === "-" ? -magnitude : magnitude;
  return { cents: cents === 0 ? 0 : cents }; // no -0
}

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'",
};

// Strip HTML tags, decode the common entities, collapse whitespace, trim.
export function cleanText(raw: unknown): string {
  if (typeof raw !== "string" && typeof raw !== "number") return "";
  return String(raw)
    .replace(/<[^>]*>/g, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, ent: string) => {
      const lower = ent.toLowerCase();
      if (lower in ENTITIES) return ENTITIES[lower];
      if (lower.startsWith("#")) {
        const code = lower.startsWith("#x") ? parseInt(lower.slice(2), 16) : parseInt(lower.slice(1), 10);
        if (code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) return String.fromCodePoint(code);
      }
      return whole;
    })
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function idOf(raw: unknown): string {
  if (typeof raw === "string") return raw.trim();
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
  return "";
}

function unixOf(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) return Number(raw.trim());
  return null;
}

function normalizeCurrency(raw: unknown): { currency: string; custom: boolean } {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) return { currency: "USD", custom: false };
  if (/^[A-Za-z]{3}$/.test(s)) return { currency: s.toUpperCase(), custom: false };
  return { currency: s, custom: true };
}

function notesOf(tx: Obj): string | null {
  const extra = isObj(tx.extra) ? tx.extra : {};
  const memo = cleanText(tx.memo) || cleanText(extra.memo);
  const check = cleanText(extra.check_number);
  const lines: string[] = [];
  if (memo) lines.push(`Memo: ${memo}`);
  if (check) lines.push(`Check: ${check}`);
  return lines.length ? lines.join("\n") : null;
}

export function normalizeSimpleFin(input: unknown, opts: NormalizeOptions = {}): FeedResult {
  const timeZone = opts.timeZone ?? "UTC";
  if (!isValidTimeZone(timeZone)) throw new RangeError(`Unknown time zone: ${timeZone}`);
  if (!isObj(input) || !Array.isArray(input.accounts)) throw new SimpleFinError("bad_response");
  if (input.errors !== undefined && input.errors !== null && !Array.isArray(input.errors)) {
    throw new SimpleFinError("bad_response");
  }

  const providerErrors = ((input.errors as unknown[] | undefined) ?? [])
    .filter((e): e is string => typeof e === "string")
    .map((e) => cleanText(e).slice(0, MAX_PROVIDER_ERROR_LENGTH))
    .filter((e) => e !== "");

  const accounts: FeedAccount[] = [];
  const transactions: FeedTransaction[] = [];
  const skipped: FeedSkip[] = [];
  const seenAccounts = new Set<string>();

  input.accounts.forEach((rawAccount, index) => {
    if (!isObj(rawAccount)) {
      skipped.push({ providerAccountId: "", reason: `Account #${index + 1} is not an object` });
      return;
    }
    const providerAccountId = idOf(rawAccount.id);
    if (!providerAccountId) {
      skipped.push({ providerAccountId: "", reason: `Account #${index + 1} has no id` });
      return;
    }
    if (seenAccounts.has(providerAccountId)) {
      skipped.push({ providerAccountId, reason: "Account is listed more than once; kept the first" });
      return;
    }
    seenAccounts.add(providerAccountId);

    // The balance is the reason an account exists in the feed; an account
    // whose balance can't be read is skipped whole (with its transactions)
    // rather than linked with a wrong number.
    const balance = parseDecimalCents(rawAccount.balance);
    if ("error" in balance) {
      skipped.push({ providerAccountId, reason: `Account skipped: balance ${balance.error}` });
      return;
    }
    const balanceUnix = unixOf(rawAccount["balance-date"]);
    const balanceDate = balanceUnix === null ? null : bankDate(balanceUnix, timeZone);
    if (!balanceDate) {
      skipped.push({ providerAccountId, reason: "Account skipped: balance-date is missing or invalid" });
      return;
    }
    const available = rawAccount["available-balance"];
    const availableParsed = available === undefined || available === null || available === ""
      ? null
      : parseDecimalCents(available);
    const org = isObj(rawAccount.org) ? rawAccount.org : {};
    const { currency, custom } = normalizeCurrency(rawAccount.currency);

    const rawTxs = rawAccount.transactions;
    const transactionsStatus = rawTxs === undefined || rawTxs === null ? "missing" : Array.isArray(rawTxs) ? "ok" : "invalid";
    const account: FeedAccount = {
      providerAccountId,
      name: cleanText(rawAccount.name) || FALLBACK_ACCOUNT_NAME,
      orgName: cleanText(org.name) || cleanText(org.domain),
      currency,
      currencyIsCustom: custom,
      balanceCents: balance.cents,
      availableBalanceCents: availableParsed && "cents" in availableParsed ? availableParsed.cents : null,
      balanceDate,
      transactionsStatus,
      skippedTransactions: 0,
    };
    accounts.push(account);

    if (transactionsStatus === "missing") return; // balances-only, or not fetched
    if (!Array.isArray(rawTxs)) {
      skipped.push({ providerAccountId, reason: "Account transactions is not a list" });
      return;
    }
    // An unreadable row is counted against its account: callers must not
    // read its absence as "the bank no longer reports it".
    const skipRow = (reason: string) => {
      account.skippedTransactions++;
      skipped.push({ providerAccountId, reason });
    };

    const byId = new Map<string, number>(); // providerTxId → index in `transactions`
    rawTxs.forEach((rawTx, txIndex) => {
      const where = `Transaction #${txIndex + 1}`;
      if (!isObj(rawTx)) {
        skipRow(`${where} is not an object`);
        return;
      }
      const providerTxId = idOf(rawTx.id);
      if (!providerTxId) {
        skipRow(`${where} has no id`);
        return;
      }
      const label = `Transaction "${providerTxId.slice(0, 80)}"`;
      const amount = parseDecimalCents(rawTx.amount);
      if ("error" in amount) {
        skipRow(`${label}: ${amount.error}`);
        return;
      }
      const postedUnix = unixOf(rawTx.posted);
      const transactedUnix = unixOf(rawTx.transacted_at);
      const postedDate = postedUnix ? bankDate(postedUnix, timeZone) : null;
      const transactedDate = transactedUnix ? bankDate(transactedUnix, timeZone) : null;
      if (postedUnix && !postedDate) {
        skipRow(`${label}: posted date is invalid`);
        return;
      }
      const date = transactedDate ?? postedDate;
      if (!date) {
        skipRow(`${label}: has neither a transacted_at nor a posted date`);
        return;
      }

      const tx: FeedTransaction = {
        providerAccountId,
        providerTxId,
        date,
        postedDate,
        amountCents: amount.cents,
        description: cleanText(rawTx.description) || FALLBACK_DESCRIPTION,
        payee: cleanText(rawTx.payee) || null,
        notes: notesOf(rawTx),
        // The protocol marks pending rows with posted = 0 as well as with the
        // optional flag; either one means "not posted yet".
        pending: rawTx.pending === true || postedDate === null,
      };

      const prior = byId.get(providerTxId);
      if (prior !== undefined) {
        // Same bank ID twice in one response: keep one row. A posted copy
        // beats a pending one; otherwise the first wins.
        if (transactions[prior].pending && !tx.pending) transactions[prior] = tx;
        skipped.push({ providerAccountId, reason: `${label}: listed more than once; kept one` });
        return;
      }
      byId.set(providerTxId, transactions.length);
      transactions.push(tx);
    });
  });

  return { accounts, transactions, providerErrors, skipped };
}
