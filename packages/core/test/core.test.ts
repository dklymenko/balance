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
