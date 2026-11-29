import { describe, expect, it } from "vitest";
import { findTransferMatches, looksLikeTransfer, transferPairKey, type TransferMatchRow } from "../src/index.js";

let nextId = 1;
const row = (over: Partial<TransferMatchRow>): TransferMatchRow => ({
  id: nextId++, account_id: 1, account_name: "Everyday Checking", currency: "USD", type: "debit",
  amount_fx: 4210, date: "2026-11-10", description: "", imported: true, split: false, ...over,
});
const pairs = (rows: TransferMatchRow[], opts?: Parameters<typeof findTransferMatches>[1]) =>
  findTransferMatches(rows, opts).map((m) => [m.debit_id, m.credit_id]);

describe("transfer matching", () => {
  it("pairs a checking debit with the card's credit of the same amount", () => {
    const d = row({ description: "CHASE CARD AUTOPAY" });
    const c = row({ account_id: 2, account_name: "Sapphire Card", type: "credit", date: "2026-11-12", description: "PAYMENT THANK YOU" });
    const [m] = findTransferMatches([d, c]);
    expect(m).toMatchObject({ debit_id: d.id, credit_id: c.id, days: 2 });
  });

  it("keeps to ±4 days", () => {
    const d = row({});
    const near = row({ account_id: 2, type: "credit", date: "2026-11-14" });
    const far = row({ account_id: 3, type: "credit", date: "2026-11-15" });
    expect(pairs([d, far])).toEqual([]);
    expect(pairs([d, near])).toEqual([[d.id, near.id]]);
    expect(pairs([d, row({ account_id: 2, type: "credit", date: "2026-11-06" })])).toHaveLength(1);
    expect(pairs([d, row({ account_id: 2, type: "credit", date: "2026-11-05" })])).toEqual([]);
  });

  it("needs equal amounts in the same currency", () => {
    const d = row({});
    expect(pairs([d, row({ account_id: 2, type: "credit", amount_fx: 4211 })])).toEqual([]);
    expect(pairs([d, row({ account_id: 2, type: "credit", currency: "EUR" })])).toEqual([]);
  });

  it("needs opposite directions, different accounts, ordinary unsplit rows, one imported", () => {
    const d = row({});
    expect(pairs([d, row({ account_id: 2, type: "debit" })])).toEqual([]);
    expect(pairs([d, row({ account_id: 1, type: "credit" })])).toEqual([]);
    expect(pairs([d, row({ account_id: 2, type: "transfer" })])).toEqual([]);
    expect(pairs([d, row({ account_id: 2, type: "credit", split: true })])).toEqual([]);
    expect(pairs([row({ imported: false }), row({ account_id: 2, type: "credit", imported: false })])).toEqual([]);
    expect(pairs([row({ imported: false }), row({ account_id: 2, type: "credit" })])).toHaveLength(1);
  });

  it("is one-to-one, best score first", () => {
    const d1 = row({ date: "2026-11-10" });
    const d2 = row({ account_id: 3, date: "2026-11-13" });
    const c = row({ account_id: 2, type: "credit", date: "2026-11-12" });
    // d2 is one day away, d1 two: c goes to d2, d1 gets nothing.
    expect(pairs([d1, d2, c])).toEqual([[d2.id, c.id]]);
    const c2 = row({ account_id: 2, type: "credit", date: "2026-11-10" });
    expect(pairs([d1, d2, c, c2]).sort()).toEqual([[d1.id, c2.id], [d2.id, c.id]].sort());
  });

  it("a transfer-ish description beats a closer date", () => {
    const d = row({ date: "2026-11-10", description: "WEB 8812" });
    const plain = row({ account_id: 3, account_name: "Savings", type: "credit", date: "2026-11-10", description: "REFUND" });
    const card = row({ account_id: 2, account_name: "Sapphire Card", type: "credit", date: "2026-11-12", description: "PAYMENT RECEIVED" });
    expect(pairs([d, plain, card])).toEqual([[d.id, card.id]]);
  });

  it("recognizes transfer words and the other account's name", () => {
    for (const text of ["PAYMENT", "AutoPay", "TRANSFER TO SAV", "XFER 1234", "ONLINE PMT", "THANK YOU"]) {
      expect(looksLikeTransfer(text)).toBe(true);
    }
    expect(looksLikeTransfer("COFFEE ROASTERS")).toBe(false);
    expect(looksLikeTransfer("TO HIGH-YIELD SAVINGS 99", "High-Yield Savings")).toBe(true);
    expect(looksLikeTransfer("GROCER", "GR")).toBe(false);
  });

  it("skips dismissed pairs", () => {
    const d = row({});
    const c = row({ account_id: 2, type: "credit" });
    expect(pairs([d, c], { dismissed: new Set([transferPairKey(c.id, d.id)]) })).toEqual([]);
  });
});
