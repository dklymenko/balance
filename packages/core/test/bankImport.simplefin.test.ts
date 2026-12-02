import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MAX_CENTS, SimpleFinError, bankDate, cleanText, normalizeSimpleFin, parseDecimalCents } from "../src/index.js";

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/simplefin/${name}`, import.meta.url), "utf8"));

describe("parseDecimalCents", () => {
  it("parses exact decimal strings without floating point", () => {
    expect(parseDecimalCents("100.23")).toEqual({ cents: 10023 });
    expect(parseDecimalCents("-33.29")).toEqual({ cents: -3329 });
    expect(parseDecimalCents("+15")).toEqual({ cents: 1500 });
    expect(parseDecimalCents("-12.5")).toEqual({ cents: -1250 });
    expect(parseDecimalCents(".05")).toEqual({ cents: 5 });
    expect(parseDecimalCents("0.10")).toEqual({ cents: 10 });
    expect(parseDecimalCents("-0.00")).toEqual({ cents: 0 });
    expect(parseDecimalCents("1.230")).toEqual({ cents: 123 });
    expect(parseDecimalCents(" 0019.99 ")).toEqual({ cents: 1999 });
    expect(parseDecimalCents(33.29)).toEqual({ cents: 3329 });
  });

  it("rejects malformed, over-precise and out-of-range amounts", () => {
    for (const bad of ["12.345", "abc", "", "-", ".", "1,000.00", "1e3", "--1", null, undefined, {}, Number.NaN]) {
      expect(parseDecimalCents(bad)).toHaveProperty("error");
    }
    expect(parseDecimalCents("21474836.47")).toEqual({ cents: MAX_CENTS });
    expect(parseDecimalCents("-21474836.47")).toEqual({ cents: -MAX_CENTS });
    expect(parseDecimalCents("21474836.48")).toHaveProperty("error");
    expect(parseDecimalCents("99999999999999999999")).toHaveProperty("error");
  });
});

describe("cleanText", () => {
  it("strips tags, decodes common entities and collapses whitespace", () => {
    expect(cleanText("<b>AMAZON</b>&amp; MKTP<br/>US*AB12")).toBe("AMAZON & MKTP US*AB12");
    expect(cleanText("  A\n\t B&nbsp;C &#39;D&#x27; ")).toBe("A B C 'D'");
    expect(cleanText(undefined)).toBe("");
  });
});

describe("normalizeSimpleFin", () => {
  const result = normalizeSimpleFin(fixture("account-set.json"));
  const tx = (id: string) => result.transactions.find((t) => t.providerTxId === id);

  it("normalizes accounts, including custom currencies", () => {
    expect(result.accounts).toEqual([
      {
        providerAccountId: "ACT-chk-0001", name: "Everyday Checking", orgName: "Example Credit Union",
        currency: "USD", currencyIsCustom: false, balanceCents: 152307, availableBalanceCents: 149807,
        balanceDate: "2026-11-26", transactionsStatus: "ok", skippedTransactions: 5,
      },
      {
        providerAccountId: "ACT-cc-0002", name: "Rewards Card", orgName: "card.example.test",
        currency: "USD", currencyIsCustom: false, balanceCents: -84210, availableBalanceCents: null,
        balanceDate: "2026-11-26", transactionsStatus: "ok", skippedTransactions: 0,
      },
      {
        providerAccountId: "ACT-pts-0003", name: "Points", orgName: "Example Rewards",
        currency: "https://rewards.example.test/points", currencyIsCustom: true, balanceCents: 120000,
        availableBalanceCents: null, balanceDate: "2026-11-26", transactionsStatus: "ok", skippedTransactions: 0,
      },
    ]);
    expect(result.providerErrors).toEqual([]);
  });

  it("normalizes posted rows", () => {
    expect(tx("TRN-1001")).toEqual({
      providerAccountId: "ACT-chk-0001", providerTxId: "TRN-1001", date: "2026-11-20", postedDate: "2026-11-20",
      amountCents: -3329, description: "COFFEE ROASTERS #12", payee: "Coffee Roasters", notes: null, pending: false,
    });
    expect(tx("TRN-1002")).toMatchObject({ amountCents: 250000, description: "PAYROLL ACME INC", payee: null });
  });

  it("uses transacted_at for the ledger date and keeps the posted date separately", () => {
    expect(tx("TRN-1010")).toMatchObject({ date: "2026-11-19", postedDate: "2026-11-20", amountCents: 1500 });
  });

  it("normalizes a pending row with posted = 0", () => {
    expect(tx("TRN-1003")).toMatchObject({ date: "2026-11-22", postedDate: null, pending: true, amountCents: -5000 });
    expect(tx("TRN-2001")).toMatchObject({ providerAccountId: "ACT-cc-0002", pending: true, postedDate: null });
  });

  it("treats posted = 0 as pending even without the optional flag", () => {
    const r = normalizeSimpleFin({ errors: [], accounts: [{
      id: "A", name: "A", currency: "USD", balance: "0", "balance-date": 1795672800,
      transactions: [{ id: "T", posted: 0, transacted_at: 1795672800, amount: "-1.00", description: "X" }],
    }] });
    expect(r.transactions[0]).toMatchObject({ pending: true, postedDate: null, date: "2026-11-26" });
  });

  it("converts dates in the caller's time zone", () => {
    const ny = normalizeSimpleFin(fixture("account-set.json"), { timeZone: "America/New_York" });
    // 2026-11-22 03:30 UTC is still the evening of the 21st in New York.
    expect(ny.transactions.find((t) => t.providerTxId === "TRN-1003")?.date).toBe("2026-11-21");
    expect(() => normalizeSimpleFin(fixture("account-set.json"), { timeZone: "Mars/Olympus" })).toThrow(RangeError);
  });

  it("cleans HTML out of descriptions and falls back when empty", () => {
    expect(tx("TRN-1004")).toMatchObject({ description: "AMAZON & MKTP US*AB12", amountCents: -1250 });
    expect(tx("TRN-1006")).toMatchObject({ description: "Bank transaction", notes: "Memo: ATM fee" });
  });

  it("turns memo and check number into notes", () => {
    expect(tx("TRN-1005")?.notes).toBe("Memo: Rent November\nCheck: 1043");
  });

  it("skips rows without an id, with bad amounts or without dates, and says why", () => {
    expect(result.transactions.map((t) => t.providerTxId)).toEqual([
      "TRN-1001", "TRN-1002", "TRN-1003", "TRN-1004", "TRN-1005", "TRN-1006", "TRN-1010", "TRN-2001",
    ]);
    expect(result.skipped).toEqual([
      { providerAccountId: "ACT-chk-0001", reason: "Transaction #7 has no id" },
      { providerAccountId: "ACT-chk-0001", reason: "Transaction #8 has no id" },
      { providerAccountId: "ACT-chk-0001", reason: 'Transaction "TRN-1008": amount "-12.345" has more than 2 decimal places' },
      { providerAccountId: "ACT-chk-0001", reason: 'Transaction "TRN-1009": amount is outside the supported money range' },
      { providerAccountId: "ACT-chk-0001", reason: 'Transaction "TRN-1011": has neither a transacted_at nor a posted date' },
    ]);
  });

  it("passes provider errors through as strings", () => {
    const r = normalizeSimpleFin(fixture("errors.json"));
    expect(r.providerErrors).toEqual(["Connection to Example Credit Union may need attention. Visit SimpleFIN to fix it."]);
    expect(r.transactions).toHaveLength(1);
  });

  it("handles a balances-only response", () => {
    const r = normalizeSimpleFin(fixture("balances-only.json"));
    expect(r.transactions).toEqual([]);
    expect(r.skipped).toEqual([]);
    expect(r.accounts.map((a) => [a.providerAccountId, a.balanceCents, a.currency])).toEqual([
      ["ACT-chk-0001", 152307, "USD"],
      ["ACT-cc-0002", -84210, "USD"],
    ]);
  });

  it("reports per account whether its transaction list was read and how many rows were unreadable", () => {
    const base = { name: "A", currency: "USD", balance: "0", "balance-date": 1795672800 };
    const r = normalizeSimpleFin({ errors: [], accounts: [
      { ...base, id: "OK", transactions: [
        { id: "T1", posted: 1795672800, amount: "-1.00", description: "x" },
        { id: "T2", posted: 1795672800, amount: "oops", description: "x" },
        { id: "T1", posted: 1795672800, amount: "-1.00", description: "x" }, // duplicate: kept one, nothing lost
      ] },
      { ...base, id: "MISSING" },
      { ...base, id: "NULL", transactions: null },
      { ...base, id: "BAD", transactions: { not: "a list" } },
      { ...base, id: "EMPTY", transactions: [] },
    ] });
    expect(r.accounts.map((a) => [a.providerAccountId, a.transactionsStatus, a.skippedTransactions])).toEqual([
      ["OK", "ok", 1],
      ["MISSING", "missing", 0],
      ["NULL", "missing", 0],
      ["BAD", "invalid", 0],
      ["EMPTY", "ok", 0],
    ]);
    expect(r.transactions.map((t) => t.providerTxId)).toEqual(["T1"]);
  });

  it("skips an account whose balance cannot be read, together with its rows", () => {
    const r = normalizeSimpleFin({ errors: [], accounts: [
      { id: "A", name: "A", currency: "USD", balance: "n/a", "balance-date": 1795672800, transactions: [] },
      { name: "no id", balance: "1", "balance-date": 1795672800 },
    ] });
    expect(r.accounts).toEqual([]);
    expect(r.skipped.map((s) => s.reason)).toEqual([
      'Account skipped: balance amount "n/a" is not a decimal number',
      "Account #2 has no id",
    ]);
  });

  it("keeps one row when the same bank ID appears twice, preferring the posted copy", () => {
    const r = normalizeSimpleFin({ errors: [], accounts: [{
      id: "A", name: "A", currency: "USD", balance: "0", "balance-date": 1795672800,
      transactions: [
        { id: "T", posted: 0, transacted_at: 1795176000, amount: "-1.00", description: "X", pending: true },
        { id: "T", posted: 1795275000, transacted_at: 1795176000, amount: "-1.00", description: "X" },
      ],
    }] });
    expect(r.transactions).toHaveLength(1);
    expect(r.transactions[0]).toMatchObject({ pending: false, postedDate: "2026-11-21" });
  });

  it("throws bad_response for input that is not an Account Set", () => {
    for (const bad of [null, "nope", 42, [], {}, { accounts: {} }, { accounts: [], errors: "x" }]) {
      try {
        normalizeSimpleFin(bad);
        expect.unreachable();
      } catch (e) {
        expect(e).toBeInstanceOf(SimpleFinError);
        expect((e as SimpleFinError).kind).toBe("bad_response");
      }
    }
  });
});

describe("bankDate", () => {
  const unix = (iso: string) => Date.parse(iso) / 1000;

  it("takes a timestamp at exactly midnight UTC as a date-only value, whatever the zone", () => {
    const dec1 = unix("2026-12-01T00:00:00Z"); // 16:00 on Nov 30 in Los Angeles
    expect(bankDate(dec1, "America/Los_Angeles")).toBe("2026-12-01");
    expect(bankDate(dec1, "Asia/Tokyo")).toBe("2026-12-01");
    expect(bankDate(dec1, "UTC")).toBe("2026-12-01");
    // Summer (daylight saving time) too.
    const jul15 = unix("2026-07-15T00:00:00Z");
    expect(bankDate(jul15, "America/Los_Angeles")).toBe("2026-07-15");
    expect(bankDate(jul15, "Asia/Tokyo")).toBe("2026-07-15");
  });

  it("converts any other instant in the zone", () => {
    expect(bankDate(unix("2026-12-01T06:30:00Z"), "America/Los_Angeles")).toBe("2026-11-30");
    expect(bankDate(unix("2026-12-01T06:30:00Z"), "Asia/Tokyo")).toBe("2026-12-01");
    expect(bankDate(unix("2026-11-30T20:00:00Z"), "Asia/Tokyo")).toBe("2026-12-01");
    expect(bankDate(unix("2026-12-01T00:00:01Z"), "America/Los_Angeles")).toBe("2026-11-30");
    expect(bankDate(unix("2026-07-15T06:30:00Z"), "America/Los_Angeles")).toBe("2026-07-14"); // PDT
  });

  it("rejects what unixToDate rejects", () => {
    for (const bad of [0, -86400, Number.NaN, 253_402_387_200]) expect(bankDate(bad, "UTC")).toBeNull();
  });

  it("is what normalizeSimpleFin dates transactions and balances with", () => {
    const dec1 = unix("2026-12-01T00:00:00Z");
    const r = normalizeSimpleFin({ errors: [], accounts: [{
      id: "A", name: "A", currency: "USD", balance: "0", "balance-date": dec1,
      transactions: [
        { id: "DEBIT", posted: dec1, amount: "-42.00", description: "DIRECT DEBIT" },
        { id: "CARD", posted: dec1, transacted_at: unix("2026-11-30T05:00:00Z"), amount: "-5.00", description: "CARD" },
        { id: "BOTH", posted: unix("2026-12-02T00:00:00Z"), transacted_at: dec1, amount: "-1.00", description: "X" },
      ],
    }] }, { timeZone: "America/Los_Angeles" });
    expect(r.accounts[0].balanceDate).toBe("2026-12-01");
    expect(r.transactions.map((t) => [t.providerTxId, t.date, t.postedDate])).toEqual([
      ["DEBIT", "2026-12-01", "2026-12-01"],
      ["CARD", "2026-11-29", "2026-12-01"], // 21:00 on Nov 29 in Los Angeles
      ["BOTH", "2026-12-01", "2026-12-02"],
    ]);
  });
});
