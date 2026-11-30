import { describe, expect, it } from "vitest";
import {
  ARCHIVE_FORMAT,
  ARCHIVE_VERSION,
  MAX_CENTS,
  computeBalance,
  computeBalanceUsd,
  isStorableCents,
  validateArchive,
  validateEntityData,
  validatePullResponse,
  validatePushResponse,
  validateSnapshotResponse,
} from "../src/index.js";

describe("PostgreSQL-safe cents", () => {
  it("accepts the signed 32-bit storage range and rejects values outside it", () => {
    expect(MAX_CENTS).toBe(2_147_483_647);
    expect(isStorableCents(MAX_CENTS)).toBe(true);
    expect(isStorableCents(-MAX_CENTS)).toBe(true);
    expect(isStorableCents(MAX_CENTS + 1)).toBe(false);
    expect(isStorableCents(1.5)).toBe(false);
  });

  it("sums exactly and rejects an overflowing final balance", () => {
    expect(computeBalance([
      { type: "credit", amount_fx: MAX_CENTS, transfer_direction: null },
      { type: "debit", amount_fx: MAX_CENTS, transfer_direction: null },
    ], [])).toBe(0);
    expect(() => computeBalance([
      { type: "credit", amount_fx: MAX_CENTS, transfer_direction: null },
      { type: "credit", amount_fx: 1, transfer_direction: null },
    ], [])).toThrow(/supported money range/);
  });

  it("guards converted balances", () => {
    expect(computeBalanceUsd(100, 1.25)).toBe(125);
    expect(() => computeBalanceUsd(MAX_CENTS, 2)).toThrow(/supported money range/);
  });
});

function archive() {
  return {
    format: ARCHIVE_FORMAT,
    version: ARCHIVE_VERSION,
    exported_at: "2026-09-14T00:00:00.000Z",
    accounts: [{
      id: 1, uuid: "account-1", name: "Checking", account_type: "Checking",
      base_currency: "USD", liquidity_type: "Liquid", balance: 0,
      exchange_rate: 1, balance_usd: 0, ticker: null, shares_quantity: null,
      current_price_usd: null, sort_order: null, notes: null,
      is_default: true, is_active: true, exclude_from_reports: false,
    }],
    categories: [],
    tags: [],
    transactions: [{
      id: 1, uuid: "transaction-1", account_id: 1, category_id: null,
      date: "2026-09-14", description: "Coffee", amount_fx: 500,
      exchange_rate: 1, amount_usd: 500, type: "debit",
      transfer_group_id: null, transfer_direction: null, exclude_from_reports: false,
    }],
    account_adjustments: [],
    transaction_tags: [],
  };
}

describe("archive integrity", () => {
  it("accepts a consistent archive", () => {
    expect(validateArchive(archive()).transactions).toHaveLength(1);
  });

  it("rejects impossible dates, duplicate identities, and derived-money drift", () => {
    expect(() => validateArchive({ ...archive(), transactions: [{ ...archive().transactions[0], date: "2026-02-30" }] })).toThrow(/real calendar date/);
    expect(() => validateArchive({ ...archive(), accounts: [archive().accounts[0], archive().accounts[0]] })).toThrow(/unique/);
    expect(() => validateArchive({ ...archive(), transactions: [{ ...archive().transactions[0], amount_usd: 501 }] })).toThrow(/must equal/);
  });

  // Both editions build a transfer the same way: the outbound leg derives
  // amount_usd = round(amount_fx x rate), and the other leg carries the same
  // amount_usd with amount_fx = round(amount_usd / its rate). Converting an
  // incoming deposit into a transfer makes the derived leg the outbound one.
  function transferArchive(rate: number, usd: number, derivedLeg: "in" | "out", fxDelta = 0) {
    const base = archive();
    const fx = { ...base.accounts[0], id: 2, uuid: "account-2", name: "Savings GBP", base_currency: "GBP", exchange_rate: rate };
    const leg = {
      category_id: null, date: "2026-09-14", description: "Move", type: "transfer",
      transfer_group_id: "group-fx", exclude_from_reports: false, amount_usd: usd,
    };
    const other = derivedLeg === "in" ? "out" : "in";
    return {
      ...base,
      accounts: [base.accounts[0], fx],
      transactions: [
        { ...leg, id: 1, account_id: 1, amount_fx: usd, exchange_rate: 1, transfer_direction: other },
        { ...leg, id: 2, account_id: 2, amount_fx: Math.round(usd / rate) + fxDelta, exchange_rate: rate, transfer_direction: derivedLeg },
      ],
    };
  }

  it("accepts every transfer leg the editions derive, including rates above 1", () => {
    // USD 1.01 -> GBP round(101 / 1.27) = 80, and round(80 x 1.27) = 102.
    expect(validateArchive(transferArchive(1.27, 101, "in")).transactions).toHaveLength(2);
    for (const rate of [1.27, 1.08, 0.79, 0.0067, 151.3]) {
      for (let usd = 1; usd <= 5_000; usd++) {
        if (Math.round(usd / rate) <= 0) continue;
        for (const derived of ["in", "out"] as const) {
          expect(() => validateArchive(transferArchive(rate, usd, derived)), `${rate} ${usd} ${derived}`).not.toThrow();
        }
      }
    }
  });

  it("rejects transfer legs whose amount_fx matches neither rounding rule", () => {
    expect(() => validateArchive(transferArchive(1.27, 101, "in", 1))).toThrow(/inbound transfer amount is inconsistent/);
    expect(() => validateArchive(transferArchive(1.27, 101, "in", -1))).toThrow(/inbound transfer amount is inconsistent/);
    expect(() => validateArchive(transferArchive(1.27, 101, "out", 1))).toThrow(/outbound transfer amount is inconsistent/);
  });

  it("rejects negative or unrepresentable RSU market values", () => {
    const rsu = (shares_quantity: number, current_price_usd: number) => ({
      ...archive(),
      accounts: [{ ...archive().accounts[0], account_type: "RSU", shares_quantity, current_price_usd }],
    });
    expect(validateArchive(rsu(10, 15_000)).accounts).toHaveLength(1);
    expect(() => validateArchive(rsu(1, -1))).toThrow(/current_price_usd/);
    expect(() => validateArchive(rsu(1_000_000_000, MAX_CENTS))).toThrow(/market value/);
  });

  it("defaults review state and splits for archives written before they existed", () => {
    const parsed = validateArchive(archive());
    expect(parsed.transactions[0]).toMatchObject({ external_id: null, pending: false, needs_review: false, possible_duplicate_of: null });
    expect(parsed.transaction_splits).toEqual([]);
  });

  it("keeps bank-import and review state, and clears a duplicate flag that names no archived transaction", () => {
    const base = archive();
    const first = { ...base.transactions[0], external_id: "sfin-1", pending: true, needs_review: true };
    const second = { ...first, id: 2, uuid: "transaction-2", external_id: "sfin-2", pending: false, possible_duplicate_of: "transaction-1" };
    const third = { ...first, id: 3, uuid: "transaction-3", external_id: null, possible_duplicate_of: "gone" };
    const parsed = validateArchive({ ...base, transactions: [first, second, third] });
    expect(parsed.transactions.map((t) => [t.external_id, t.pending, t.needs_review, t.possible_duplicate_of])).toEqual([
      ["sfin-1", true, true, null], ["sfin-2", false, true, "transaction-1"], [null, true, true, null],
    ]);
    expect(() => validateArchive({ ...base, transactions: [first, { ...second, external_id: "sfin-1" }] })).toThrow(/external_id values must be unique/);
    expect(() => validateArchive({ ...base, transactions: [{ ...first, needs_review: "yes" }] })).toThrow(/needs_review/);
    expect(() => validateArchive({ ...base, transactions: [{ ...first, external_id: "" }] })).toThrow(/external_id/);
  });

  it("validates split parts and returns them in position order", () => {
    const base = archive();
    const withSplits = (parts: Record<string, unknown>[], over: Record<string, unknown> = {}) => ({
      ...base,
      categories: [
        { id: 1, name: "Food", parent_id: null, kind: "expense" },
        { id: 2, name: "Salary", parent_id: null, kind: "income" },
      ],
      transactions: [{ ...base.transactions[0], ...over }],
      transaction_splits: parts,
    });
    const parsed = validateArchive(withSplits([
      { transaction_id: 1, category_id: null, amount_fx: 200, amount_usd: 200, position: 5 },
      { transaction_id: 1, category_id: 1, amount_fx: 300, position: 2 },
    ]));
    expect(parsed.transaction_splits).toEqual([
      { transaction_id: 1, category_id: 1, amount_fx: 300, position: 0 },
      { transaction_id: 1, category_id: null, amount_fx: 200, position: 1 },
    ]);
    const two = (a: number, b: number, category = 1) => [
      { transaction_id: 1, category_id: category, amount_fx: a, position: 0 },
      { transaction_id: 1, category_id: null, amount_fx: b, position: 1 },
    ];
    expect(() => validateArchive(withSplits(two(300, 201)))).toThrow(/add up/);
    expect(() => validateArchive(withSplits(two(300, 200), { category_id: 1 }))).toThrow(/cannot also have a category/);
    expect(() => validateArchive(withSplits(two(300, 200, 2)))).toThrow(/income category/);
    expect(() => validateArchive(withSplits(two(300, 200, 9)))).toThrow(/missing category/);
    expect(() => validateArchive(withSplits([{ transaction_id: 9, category_id: null, amount_fx: 500 }]))).toThrow(/missing transaction/);
  });
});

describe("sync wire validation", () => {
  const account = {
    name: "Checking", account_type: "Checking", base_currency: "USD", liquidity_type: "Liquid",
    exchange_rate: 1, ticker: null, shares_quantity: null, current_price_usd: null,
    sort_order: null, notes: null, is_default: true, is_active: true,
    exclude_from_reports: false, created_at: "2026-09-14T00:00:00.000Z",
    updated_at: "2026-09-14T00:00:00.000Z",
  };

  it("requires complete, storage-safe entity records", () => {
    expect(validateEntityData("account", account)).toBe(account);
    expect(() => validateEntityData("account", { ...account, exchange_rate: 0 })).toThrow(/exchange_rate/);
    expect(() => validateEntityData("transaction", {
      account_uuid: "account-1", category_uuid: null, date: "2026-02-30", description: "Bad",
      amount_fx: 100, exchange_rate: 1, type: "debit", transfer_group_id: null,
      transfer_direction: null, exclude_from_reports: false, tag_uuids: [],
      created_at: "2026-09-14T00:00:00.000Z", updated_at: "2026-09-14T00:00:00.000Z",
    })).toThrow(/transaction payload/);
  });

  it("accepts transactions with or without the optional bank-import fields", () => {
    const tx = {
      account_uuid: "account-1", category_uuid: null, date: "2026-11-02", description: "Coffee",
      amount_fx: 450, exchange_rate: 1, type: "debit", transfer_group_id: null,
      transfer_direction: null, exclude_from_reports: false, tag_uuids: [],
      created_at: "2026-11-02T00:00:00.000Z", updated_at: "2026-11-02T00:00:00.000Z",
    };
    expect(validateEntityData("transaction", tx)).toBe(tx);
    const imported = {
      ...tx, external_id: "simplefin:ACT-1:TRN-1", pending: true, needs_review: true,
      possible_duplicate_of: "5d154555-46b1-48c5-b3fb-e3e3cb5764b0",
    };
    expect(validateEntityData("transaction", imported)).toBe(imported);
    expect(validateEntityData("transaction", { ...tx, external_id: null, possible_duplicate_of: null, pending: false, needs_review: false })).toBeTruthy();
    for (const bad of [
      { external_id: 42 }, { external_id: "" }, { external_id: "x".repeat(201) },
      { pending: "yes" }, { pending: null }, { needs_review: 1 },
      { possible_duplicate_of: "" }, { possible_duplicate_of: 7 }, { possible_duplicate_of: "x".repeat(65) },
    ]) {
      expect(() => validateEntityData("transaction", { ...tx, ...bad })).toThrow(/bank import fields/);
    }
  });

  it("rejects oversized pages and invalid cursors", () => {
    expect(() => validatePullResponse({ cursor: -1, has_more: false, changes: [] })).toThrow(/cursor/);
    expect(() => validatePullResponse({ cursor: 1, has_more: false, changes: [
      { seq: 2, entity: "tag", uuid: "tag-1", op: "delete", actor: null, at: "2026-09-14T00:00:00.000Z" },
    ] })).toThrow(/exceed/);
    expect(() => validatePushResponse({ cursor: 0, results: [
      { op_id: "same", status: "applied" }, { op_id: "same", status: "duplicate" },
    ] })).toThrow(/unique/);
    expect(() => validateSnapshotResponse({
      cursor: 0, accounts: [], categories: [], tags: [],
      transactions: Array.from({ length: 5_001 }, (_, i) => ({ uuid: `tx-${i}` })),
      account_adjustments: [], tx_after: 5_001, has_more_transactions: true,
    })).toThrow(/row limit/);
  });
});
