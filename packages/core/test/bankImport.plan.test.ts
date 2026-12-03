import { describe, expect, it } from "vitest";
import {
  deriveTransactionUuid,
  externalIdFor,
  planAccountImport,
  type ExistingRow,
  type FeedTransaction,
} from "../src/index.js";

const ACCOUNT = "ACT-chk-0001";

function feed(id: string, date: string, amountCents: number, opts: Partial<FeedTransaction> = {}): FeedTransaction {
  const pending = opts.pending ?? false;
  return {
    providerAccountId: ACCOUNT, providerTxId: id, date, postedDate: pending ? null : date,
    amountCents, description: "THE BISTRO", payee: null, notes: null, pending, ...opts,
  };
}

const uuidOf = (id: string) => deriveTransactionUuid("simplefin", ACCOUNT, id);

// A row this account already has from an earlier pull.
function imported(id: string, date: string, amountCents: number, opts: Partial<ExistingRow> = {}): ExistingRow {
  return {
    uuid: uuidOf(id), date, amountCents, description: "THE BISTRO",
    externalId: externalIdFor("simplefin", ACCOUNT, id), imported: true, pending: false, ...opts,
  };
}

function manual(uuid: string, date: string, amountCents: number, description = "Bistro dinner"): ExistingRow {
  return { uuid, date, amountCents, description, externalId: null, imported: false, pending: false };
}

const plan = (fetched: FeedTransaction[], existing: ExistingRow[], fetchSucceeded = true) =>
  planAccountImport({ provider: "simplefin", fetched, existing, fetchSucceeded });

describe("planAccountImport", () => {
  it("inserts new rows with derived ids", () => {
    const p = plan([feed("T1", "2026-11-20", -3329)], []);
    expect(p).toEqual({
      inserts: [{
        uuid: uuidOf("T1"), externalId: "simplefin:ACT-chk-0001:T1",
        tx: feed("T1", "2026-11-20", -3329), possibleDuplicateOf: null,
      }],
      settle: [], redate: [], removePending: [], unchanged: 0,
    });
  });

  it("restaurant tip: pending $50 disappears, posted $60 arrives under a new id", () => {
    const p = plan(
      [feed("POSTED-9", "2026-11-21", -6000)],
      [imported("PEND-1", "2026-11-20", -5000, { pending: true })],
    );
    expect(p.removePending).toEqual([uuidOf("PEND-1")]);
    expect(p.inserts.map((i) => [i.tx.providerTxId, i.tx.amountCents, i.possibleDuplicateOf])).toEqual([
      ["POSTED-9", -6000, null],
    ]);
    expect(p.settle).toEqual([]);
  });


  it("hold applied twice, then one dropped", () => {
    const first = plan(
      [feed("HOLD-A", "2026-11-20", -10000, { pending: true }), feed("HOLD-B", "2026-11-20", -10000, { pending: true })],
      [],
    );
    expect(first.inserts.map((i) => i.tx.providerTxId)).toEqual(["HOLD-A", "HOLD-B"]);
    // Pending rows are flagged only against non-imported rows.
    expect(first.inserts.map((i) => i.possibleDuplicateOf)).toEqual([null, null]);

    const second = plan(
      [feed("HOLD-A", "2026-11-20", -10000, { pending: true })],
      [
        imported("HOLD-A", "2026-11-20", -10000, { pending: true }),
        imported("HOLD-B", "2026-11-20", -10000, { pending: true }),
      ],
    );
    expect(second).toEqual({ inserts: [], settle: [], redate: [], removePending: [uuidOf("HOLD-B")], unchanged: 1 });
  });

  it("settles a pending row in place when the same bank id posts", () => {
    const posted = feed("T1", "2026-11-20", -5250);
    const p = plan([posted], [imported("T1", "2026-11-20", -5000, { pending: true })]);
    expect(p).toEqual({ inserts: [], settle: [{ uuid: uuidOf("T1"), tx: posted }], redate: [], removePending: [], unchanged: 0 });
  });

  it("leaves already-known rows alone", () => {
    const p = plan(
      [feed("T1", "2026-11-20", -100), feed("T2", "2026-11-21", -200, { pending: true }), feed("T3", "2026-11-19", -300, { pending: true })],
      [imported("T1", "2026-11-20", -100), imported("T2", "2026-11-21", -200, { pending: true }), imported("T3", "2026-11-19", -300)],
    );
    expect(p).toEqual({ inserts: [], settle: [], redate: [], removePending: [], unchanged: 3 });
  });

  it("a failed fetch changes nothing", () => {
    const p = plan(
      [feed("NEW", "2026-11-21", -6000), feed("T1", "2026-11-20", -5000)],
      [imported("T1", "2026-11-20", -5000, { pending: true }), imported("GONE", "2026-11-19", -100, { pending: true })],
      false,
    );
    expect(p).toEqual({ inserts: [], settle: [], redate: [], removePending: [], unchanged: 0 });
  });

  it("an empty successful pull removes every imported pending row", () => {
    const p = plan([], [imported("P2", "2026-11-21", -1, { pending: true }), imported("P1", "2026-11-20", -1, { pending: true })]);
    expect(p.removePending).toEqual([uuidOf("P1"), uuidOf("P2")]);
  });

  it("allowRemovals: false keeps inserts and settles but removes no pending row", () => {
    const existing = [
      imported("SETTLES", "2026-11-19", -100, { pending: true }),
      imported("ABSENT", "2026-11-18", -200, { pending: true }),
    ];
    const fetched = [feed("SETTLES", "2026-11-19", -100), feed("NEW", "2026-11-20", -300)];
    const p = planAccountImport({ provider: "simplefin", fetched, existing, fetchSucceeded: true, allowRemovals: false });
    expect(p.inserts.map((i) => i.uuid)).toEqual([uuidOf("NEW")]);
    expect(p.settle.map((s) => s.uuid)).toEqual([uuidOf("SETTLES")]);
    expect(p.removePending).toEqual([]);
    // The default still mirrors the bank.
    expect(plan(fetched, existing).removePending).toEqual([uuidOf("ABSENT")]);
  });

  it("never touches manual rows, but flags the new bank row as their possible duplicate", () => {
    const manualPending: ExistingRow = { ...manual("m-2", "2026-11-18", -999), pending: true };
    // A manual row that happens to carry the same uuid and external id as a
    // pending bank row must still never be settled or removed.
    const lookalike: ExistingRow = { ...manual(uuidOf("T9"), "2026-11-18", -700), pending: true, externalId: externalIdFor("simplefin", ACCOUNT, "T9") };
    const p = plan(
      [feed("T1", "2026-11-21", -6000), feed("T9", "2026-11-18", -700)],
      [manual("m-1", "2026-11-20", -6000), manualPending, lookalike],
    );
    expect(p.removePending).toEqual([]);
    expect(p.settle).toEqual([]);
    expect(p.unchanged).toBe(1);
    expect(p.inserts).toEqual([
      expect.objectContaining({ uuid: uuidOf("T1"), possibleDuplicateOf: "m-1" }),
    ]);
  });

  it("defensively ignores non-imported rows for settle and removal even if they look pending", () => {
    const rows: ExistingRow[] = [
      { ...manual("m-1", "2026-11-20", -100), pending: true },
      { ...manual("m-2", "2026-11-20", -100), pending: true, externalId: "simplefin:ACT-chk-0001:X" },
    ];
    const p = plan([], rows);
    expect(p.removePending).toEqual([]);
    const referenced = new Set([...p.removePending, ...p.settle.map((s) => s.uuid)]);
    for (const row of rows) expect(referenced.has(row.uuid)).toBe(false);
  });

  it("flags pending rows against manual rows too", () => {
    const p = plan([feed("P1", "2026-11-22", -4500, { pending: true })], [manual("m-1", "2026-11-19", -4500)]);
    expect(p.inserts[0].possibleDuplicateOf).toBe("m-1");
  });

  it("does not flag outside ±3 days or for a different amount", () => {
    const p = plan(
      [feed("T1", "2026-11-24", -4500), feed("T2", "2026-11-20", -4501)],
      [manual("m-1", "2026-11-20", -4500)],
    );
    expect(p.inserts.map((i) => i.possibleDuplicateOf)).toEqual([null, null]);
  });

  it("flags a re-issued bank id with the same description against the earlier import", () => {
    const p = plan(
      [feed("NEW-ID", "2026-11-21", -2500, { description: "the   bistro" })],
      [imported("OLD-ID", "2026-11-20", -2500), imported("OTHER", "2026-11-20", -2500, { description: "Somewhere else" })],
    );
    expect(p.inserts[0].possibleDuplicateOf).toBe(uuidOf("OLD-ID"));
  });

  it("does not flag by description against an imported pending row", () => {
    const p = plan(
      [feed("P1", "2026-11-20", -2500, { pending: true }), feed("NEW", "2026-11-21", -2500)],
      [imported("P1", "2026-11-20", -2500, { pending: true })],
    );
    expect(p.inserts).toEqual([expect.objectContaining({ uuid: uuidOf("NEW"), possibleDuplicateOf: null })]);
  });

  it("two identical coffees: one manual entry backs only one flag, the second is matched by description", () => {
    const coffee = { description: "COFFEE ROASTERS #12" };
    const p = plan(
      [feed("C2", "2026-11-20", -450, coffee), feed("C1", "2026-11-20", -450, coffee)],
      [manual("m-coffee", "2026-11-20", -450, "Coffee")],
    );
    expect(p.inserts.map((i) => [i.tx.providerTxId, i.possibleDuplicateOf])).toEqual([
      ["C1", "m-coffee"],
      ["C2", uuidOf("C1")],
    ]);
  });

  it("two identical coffees with no manual entry: the second is flagged against the first", () => {
    const coffee = { description: "COFFEE ROASTERS #12" };
    const p = plan([feed("C1", "2026-11-20", -450, coffee), feed("C2", "2026-11-20", -450, coffee)], []);
    expect(p.inserts.map((i) => i.possibleDuplicateOf)).toEqual([null, uuidOf("C1")]);
  });

  it("compares the bank's description, not the payee, since that is what the ledger stores", () => {
    const tx = { description: "SQ *BISTRO 0042", payee: "The Bistro" };
    const same = plan(
      [feed("NEW", "2026-11-21", -2500, tx)],
      [imported("OLD", "2026-11-20", -2500, { description: "SQ *BISTRO 0042" })],
    );
    expect(same.inserts[0].possibleDuplicateOf).toBe(uuidOf("OLD"));
    const payeeOnly = plan(
      [feed("NEW", "2026-11-21", -2500, tx)],
      [imported("OLD", "2026-11-20", -2500, { description: "The Bistro" })],
    );
    expect(payeeOnly.inserts[0].possibleDuplicateOf).toBeNull();
  });

  it("produces the same order regardless of input order", () => {
    const rows = [
      feed("B", "2026-11-21", -1), feed("A", "2026-11-21", -2), feed("Z", "2026-11-19", -3),
      feed("S2", "2026-11-22", -4), feed("S1", "2026-11-20", -5),
    ];
    const existing = [
      imported("S2", "2026-11-22", -4, { pending: true }), imported("S1", "2026-11-20", -5, { pending: true }),
      imported("R2", "2026-11-23", -6, { pending: true }), imported("R1", "2026-11-18", -7, { pending: true }),
    ];
    const forward = plan(rows, existing);
    const backward = plan([...rows].reverse(), [...existing].reverse());
    expect(backward).toEqual(forward);
    expect(forward.inserts.map((i) => i.tx.providerTxId)).toEqual(["Z", "A", "B"]);
    expect(forward.settle.map((s) => s.tx.providerTxId)).toEqual(["S1", "S2"]);
    expect(forward.removePending).toEqual([uuidOf("R1"), uuidOf("R2")]);
  });

  describe("posted under a new bank id", () => {
    const pend = (id: string, date: string, amountCents: number, opts: Partial<ExistingRow> = {}) =>
      imported(id, date, amountCents, { pending: true, ...opts });
    const rekey = (pendingId: string, tx: FeedTransaction) =>
      ({ uuid: uuidOf(pendingId), tx, newExternalId: externalIdFor("simplefin", ACCOUNT, tx.providerTxId) });

    it("settles the pending twin in place and re-keys it: no insert, no removal", () => {
      const posted = feed("POSTED-9", "2026-11-21", -5000);
      const p = plan([posted], [pend("PEND-1", "2026-11-20", -5000)]);
      expect(p).toEqual({ inserts: [], settle: [rekey("PEND-1", posted)], redate: [], removePending: [], unchanged: 0 });
    });

    it("pairs even when removals are not allowed", () => {
      const posted = feed("POSTED-9", "2026-11-27", -5000);
      const p = planAccountImport({
        provider: "simplefin", fetched: [posted], existing: [pend("PEND-1", "2026-11-26", -5000)],
        fetchSucceeded: true, allowRemovals: false,
      });
      expect(p).toEqual({ inserts: [], settle: [rekey("PEND-1", posted)], redate: [], removePending: [], unchanged: 0 });
    });

    it("pairs on the same day and up to 7 days later, never 8 days later or earlier than the pending row", () => {
      for (const [date, pairs] of [
        ["2026-11-20", true], ["2026-11-27", true], ["2026-11-28", false], ["2026-11-19", false],
      ] as const) {
        const p = plan([feed("POSTED", date, -5000)], [pend("PEND", "2026-11-20", -5000)]);
        expect(p.settle.length, date).toBe(pairs ? 1 : 0);
        expect(p.inserts.length, date).toBe(pairs ? 0 : 1);
        expect(p.removePending, date).toEqual(pairs ? [] : [uuidOf("PEND")]);
      }
    });

    it("does not pair while the feed still lists the pending row under its own id", () => {
      const p = plan(
        [feed("PEND-1", "2026-11-20", -5000, { pending: true }), feed("POSTED-9", "2026-11-21", -5000)],
        [pend("PEND-1", "2026-11-20", -5000)],
      );
      expect(p.settle).toEqual([]);
      expect(p.removePending).toEqual([]);
      expect(p.inserts.map((i) => i.uuid)).toEqual([uuidOf("POSTED-9")]);
      expect(p.unchanged).toBe(1);
    });

    it("does not pair when the amount differs by a cent or the direction differs", () => {
      for (const amount of [-5001, -4999, 5000]) {
        const p = plan([feed("POSTED-9", "2026-11-21", amount)], [pend("PEND-1", "2026-11-20", -5000)]);
        expect(p.settle, String(amount)).toEqual([]);
        expect(p.inserts.map((i) => i.uuid), String(amount)).toEqual([uuidOf("POSTED-9")]);
        expect(p.removePending, String(amount)).toEqual([uuidOf("PEND-1")]);
      }
    });

    it("a new pending row never pairs", () => {
      const p = plan([feed("PEND-2", "2026-11-21", -5000, { pending: true })], [pend("PEND-1", "2026-11-20", -5000)]);
      expect(p.settle).toEqual([]);
      expect(p.inserts.map((i) => i.uuid)).toEqual([uuidOf("PEND-2")]);
    });

    it("two identical pending charges and two posted rows pair one-to-one, closest date first", () => {
      const a = feed("POST-A", "2026-11-28", -1299);
      const b = feed("POST-B", "2026-11-29", -1299);
      const existing = [pend("PEND-1", "2026-11-26", -1299), pend("PEND-2", "2026-11-28", -1299)];
      const p = plan([b, a], existing);
      // POST-A/PEND-2 is 0 days apart, so it goes first; POST-B takes PEND-1.
      expect(p).toEqual({
        inserts: [], settle: [rekey("PEND-2", a), rekey("PEND-1", b)], redate: [], removePending: [], unchanged: 0,
      });
      expect(plan([a, b], [...existing].reverse())).toEqual(p);
    });

    it("identical pending charges on one day pair earliest first, and an extra posted row is a new insert", () => {
      const rows = [feed("POST-B", "2026-11-28", -1299), feed("POST-A", "2026-11-28", -1299), feed("POST-C", "2026-11-28", -1299)];
      const p = plan(rows, [pend("PEND-2", "2026-11-27", -1299), pend("PEND-1", "2026-11-27", -1299)]);
      expect(p.settle.map((s) => [s.uuid, s.tx.providerTxId])).toEqual([
        [uuidOf("PEND-1"), "POST-A"], [uuidOf("PEND-2"), "POST-B"],
      ]);
      expect(p.inserts.map((i) => i.uuid)).toEqual([uuidOf("POST-C")]);
      expect(p.removePending).toEqual([]);
    });

    it("never pairs a manual row, nor a posted imported row", () => {
      const manualPending: ExistingRow = { ...manual("m-1", "2026-11-20", -5000), pending: true };
      const p = plan(
        [feed("POSTED-9", "2026-11-21", -5000)],
        [manualPending, imported("OLD-POSTED", "2026-11-20", -5000, { description: "Other" })],
      );
      expect(p.settle).toEqual([]);
      expect(p.inserts).toEqual([expect.objectContaining({ uuid: uuidOf("POSTED-9"), possibleDuplicateOf: "m-1" })]);
    });

    it("a later pull reporting the new id finds the re-keyed row: unchanged, or redated", () => {
      // After the re-keyed settle the row keeps PEND-1's uuid and carries
      // POSTED-9's external id.
      const rekeyed = imported("PEND-1", "2026-11-21", -5000, { externalId: externalIdFor("simplefin", ACCOUNT, "POSTED-9") });
      expect(plan([feed("POSTED-9", "2026-11-21", -5000)], [rekeyed]))
        .toEqual({ inserts: [], settle: [], redate: [], removePending: [], unchanged: 1 });
      const moved = feed("POSTED-9", "2026-11-22", -5000);
      expect(plan([moved], [rekeyed]))
        .toEqual({ inserts: [], settle: [], redate: [{ uuid: uuidOf("PEND-1"), tx: moved }], removePending: [], unchanged: 0 });
    });

    it("a re-keyed row reported under both ids counts once", () => {
      const rekeyed = imported("PEND-1", "2026-11-21", -5000, { externalId: externalIdFor("simplefin", ACCOUNT, "POSTED-9") });
      const p = plan([feed("PEND-1", "2026-11-20", -5000, { pending: true }), feed("POSTED-9", "2026-11-21", -5000)], [rekeyed]);
      expect(p).toEqual({ inserts: [], settle: [], redate: [], removePending: [], unchanged: 2 });
    });

    it("a re-keyed settle is a posted candidate for possible duplicates under its new external id", () => {
      // A second posted row with the same description two days later is
      // flagged against the re-keyed row, as it would be against any posted
      // import.
      const p = plan(
        [feed("POSTED-9", "2026-11-21", -5000), feed("REISSUED", "2026-11-23", -5000)],
        [pend("PEND-1", "2026-11-20", -5000)],
      );
      expect(p.settle).toEqual([rekey("PEND-1", feed("POSTED-9", "2026-11-21", -5000))]);
      expect(p.inserts).toEqual([expect.objectContaining({ uuid: uuidOf("REISSUED"), possibleDuplicateOf: uuidOf("PEND-1") })]);
    });
  });

  describe("redate", () => {
    it("redates an imported posted row the feed now reports under another date", () => {
      // Stored a day early from a midnight-UTC date read in a western zone.
      const corrected = feed("T1", "2026-12-01", -4200);
      const p = plan([corrected], [imported("T1", "2026-11-30", -4200)]);
      expect(p).toEqual({ inserts: [], settle: [], redate: [{ uuid: uuidOf("T1"), tx: corrected }], removePending: [], unchanged: 0 });
    });

    it("leaves an imported posted row with the same date unchanged", () => {
      const p = plan([feed("T1", "2026-12-01", -4200)], [imported("T1", "2026-12-01", -4200)]);
      expect(p).toEqual({ inserts: [], settle: [], redate: [], removePending: [], unchanged: 1 });
    });

    it("never redates a manual row, even one carrying the bank row's uuid", () => {
      const lookalike: ExistingRow = { ...manual(uuidOf("T1"), "2026-11-30", -4200), externalId: externalIdFor("simplefin", ACCOUNT, "T1") };
      const p = plan([feed("T1", "2026-12-01", -4200)], [lookalike, manual("m-1", "2026-11-30", -4200)]);
      expect(p.redate).toEqual([]);
      expect(p.settle).toEqual([]);
      expect(p.unchanged).toBe(1);
    });

    it("a pending row that posts under another date is settled, not redated", () => {
      const posted = feed("T1", "2026-12-01", -4200);
      const p = plan([posted], [imported("T1", "2026-11-30", -4200, { pending: true })]);
      expect(p.settle).toEqual([{ uuid: uuidOf("T1"), tx: posted }]);
      expect(p.redate).toEqual([]);
    });

    it("leaves pending rows to settle: still pending in the feed, or posted in the ledger but pending in the feed", () => {
      const p = plan(
        [feed("P1", "2026-12-01", -100, { pending: true }), feed("P2", "2026-12-01", -200, { pending: true })],
        [imported("P1", "2026-11-30", -100, { pending: true }), imported("P2", "2026-11-30", -200)],
      );
      expect(p).toEqual({ inserts: [], settle: [], redate: [], removePending: [], unchanged: 2 });
    });

    it("compares possible duplicates at the corrected date", () => {
      // Stored Nov 26, really Nov 29: a re-issued id on Dec 2 is within 3 days
      // of the corrected date only.
      const p = plan(
        [feed("OLD", "2026-11-29", -2500), feed("NEW", "2026-12-02", -2500)],
        [imported("OLD", "2026-11-26", -2500)],
      );
      expect(p.redate.map((r) => r.uuid)).toEqual([uuidOf("OLD")]);
      expect(p.inserts).toEqual([expect.objectContaining({ uuid: uuidOf("NEW"), possibleDuplicateOf: uuidOf("OLD") })]);
      // Without the correction it would be 6 days away: no flag.
      const stale = plan([feed("NEW", "2026-12-02", -2500)], [imported("OLD", "2026-11-26", -2500)]);
      expect(stale.inserts[0].possibleDuplicateOf).toBeNull();
    });

    it("orders redates by date then bank id regardless of input order", () => {
      const rows = [feed("B", "2026-12-02", -1), feed("A", "2026-12-02", -2), feed("C", "2026-12-01", -3)];
      const existing = [imported("A", "2026-12-01", -2), imported("B", "2026-12-01", -1), imported("C", "2026-11-30", -3)];
      const forward = plan(rows, existing);
      expect(plan([...rows].reverse(), [...existing].reverse())).toEqual(forward);
      expect(forward.redate.map((r) => r.tx.providerTxId)).toEqual(["C", "A", "B"]);
    });

    it("a failed fetch redates nothing", () => {
      const p = plan([feed("T1", "2026-12-01", -4200)], [imported("T1", "2026-11-30", -4200)], false);
      expect(p.redate).toEqual([]);
    });
  });

  it("refuses rows from more than one account", () => {
    expect(() => plan([feed("A", "2026-11-20", -1), { ...feed("B", "2026-11-20", -1), providerAccountId: "OTHER" }], []))
      .toThrow(/one account/);
  });
});
