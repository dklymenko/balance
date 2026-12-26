import { describe, expect, it } from "vitest";
import { predictTransferDirections, findTransferMatches, looksLikeTransfer, transferPairKey, type TransferMatchRow } from "../src/index.js";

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

describe("learned transfer directions", () => {
  const pair = (group: string, from: number, to: number, description = "Chase autopay") => [
    { transfer_group_id: group, transfer_direction: "out" as const, account_id: from, description },
    { transfer_group_id: group, transfer_direction: "in" as const, account_id: to, description: "Payment received" },
  ];

  it("learns separate incoming and outgoing routes and ranks only valid matches", () => {
    const history = [
      ...pair("a", 1, 2), ...pair("b", 1, 2),
      ...pair("c", 2, 3, "Amazon Mktplace"), ...pair("d", 2, 3, "Amazon Mktplace"),
    ];
    const payment = row({ description: "Chase autopay 53670" });
    const alternate = row({ account_id: 3, type: "credit", description: "Payment" });
    const card = row({ account_id: 2, type: "credit", date: "2026-11-12", description: "Payment received" });
    const amazon = row({ account_id: 2, description: "AMAZON MKTPLACE *1043" });
    const coffee = row({ account_id: 2, description: "Coffee" });
    const directions = predictTransferDirections(history, [payment, alternate, card, amazon, coffee]);
    expect(directions).toEqual(new Map([[payment.id, 2], [alternate.id, 2], [card.id, 1], [amazon.id, 3]]));
    expect(pairs([payment, alternate, card], { directions })).toEqual([[payment.id, card.id]]);
    expect(pairs([payment, { ...card, amount_fx: 1 }], { directions })).toEqual([]);
    expect(pairs([payment, card], { directions, dismissed: new Set([transferPairKey(card.id, payment.id)]) })).toEqual([]);
  });

  it("ignores incomplete, sparse or conflicting evidence", () => {
    const rows = [row({ description: "Chase autopay" })];
    const one = pair("a", 1, 2);
    expect(predictTransferDirections([...one, pair("b", 1, 2)[0]], rows).size).toBe(0);
    expect(predictTransferDirections([...one, ...pair("b", 1, 2), ...pair("c", 1, 3)], rows).size).toBe(0);
  });

  it("prefers a payment on both sides over a same-day refund of the same amount", () => {
    const debit = row({ description: "Online Banking payment to CRD 2", amount_fx: 5820 });
    const manual = row({ type: "credit", account_id: 2, description: "Card payment", amount_fx: 5820, imported: false });
    const refund = row({ type: "credit", account_id: 3, description: "Refund", amount_fx: 5820 });
    const payment = row({ type: "credit", account_id: 2, description: "PENDING PAYMENT", amount_fx: 5820 });
    expect(pairs([debit, manual, refund, payment])).toEqual([[debit.id, payment.id]]);
  });
});
