import { describe, expect, it } from "vitest";
import { matchRules, type CatTx, type TransactionRule } from "../src/index.js";

const tx = (description: string, amountCents = -1_250, accountId: number | string = 1): CatTx => ({
  date: "2025-03-14",
  description,
  amountCents,
  accountId,
});

describe("matchRules", () => {
  it("picks the lowest priority first, then the lowest id", () => {
    const rules: TransactionRule[] = [
      { id: 7, priority: 10, match: { descriptionContains: "starbucks" }, set: { categoryId: 1 } },
      { id: 3, priority: 10, match: { descriptionContains: "starbucks" }, set: { categoryId: 2 } },
      { id: 9, priority: 5, match: { descriptionContains: "seattle" }, set: { categoryId: 3 } },
    ];
    expect(matchRules(tx("STARBUCKS #123 SEATTLE WA"), rules)?.id).toBe(9);
    expect(matchRules(tx("STARBUCKS #123 PORTLAND OR"), rules)?.id).toBe(3);
    expect(matchRules(tx("DUNKIN #1"), rules)).toBeNull();
  });

  it("matches text case-insensitively on the raw and the normalized descriptor", () => {
    const rule = (match: TransactionRule["match"]): TransactionRule[] => [{ id: 1, priority: 0, match, set: { categoryId: 1 } }];
    expect(matchRules(tx("SQ *BLUE BOTTLE COFFEE Oakland CA"), rule({ descriptionContains: "Blue Bottle" }))).not.toBeNull();
    expect(matchRules(tx("TRADER JOE'S #552 BROOKLYN NY"), rule({ descriptionContains: "trader joes" }))).not.toBeNull();
    expect(matchRules(tx("TRADER JOE'S #552 BROOKLYN NY"), rule({ descriptionContains: "joe's #552" }))).not.toBeNull();
    expect(matchRules(tx("SQ *BLUE BOTTLE COFFEE"), rule({ descriptionStartsWith: "sq *blue" }))).not.toBeNull();
    expect(matchRules(tx("SQ *BLUE BOTTLE COFFEE"), rule({ descriptionStartsWith: "blue bottle" }))).not.toBeNull(); // merchant key
    expect(matchRules(tx("SQ *BLUE BOTTLE COFFEE"), rule({ descriptionStartsWith: "coffee" }))).toBeNull();
    expect(matchRules(tx("NETFLIX.COM 866-579-7172 CA"), rule({ descriptionEquals: "netflix" }))).not.toBeNull();
    expect(matchRules(tx("netflix.com 866-579-7172 ca"), rule({ descriptionEquals: "NETFLIX.COM 866-579-7172 CA" }))).not.toBeNull();
    expect(matchRules(tx("NETFLIX.COM 866-579-7172 CA"), rule({ descriptionEquals: "netflix.com" }))).toBeNull();
  });

  it("checks amount on the absolute value, direction and account, all ANDed", () => {
    const rules: TransactionRule[] = [{
      id: "big-rent",
      priority: 1,
      match: { descriptionContains: "avalon", amountMinCents: 200_000, amountMaxCents: 300_000, direction: "out", accountId: "1" },
      set: { categoryId: 7 },
    }];
    expect(matchRules(tx("AVALON COMMUNITIES DES:RENT", -245_000, 1), rules)?.id).toBe("big-rent");
    expect(matchRules(tx("AVALON COMMUNITIES DES:RENT", 245_000, 1), rules)).toBeNull(); // money in
    expect(matchRules(tx("AVALON COMMUNITIES DES:RENT", -150_000, 1), rules)).toBeNull(); // below min
    expect(matchRules(tx("AVALON COMMUNITIES DES:RENT", -300_001, 1), rules)).toBeNull(); // above max
    expect(matchRules(tx("AVALON COMMUNITIES DES:RENT", -245_000, 2), rules)).toBeNull(); // other account
    expect(matchRules(tx("EQUINOX", -245_000, 1), rules)).toBeNull(); // text
    const incoming: TransactionRule[] = [{ id: 2, priority: 1, match: { direction: "in" }, set: { categoryId: 8 } }];
    expect(matchRules(tx("ANYTHING", 10), incoming)?.id).toBe(2);
    expect(matchRules(tx("ANYTHING", 0), incoming)).toBeNull();
  });

  it("never matches a rule without conditions", () => {
    const rules: TransactionRule[] = [
      { id: 1, priority: 0, match: {}, set: { categoryId: 1 } },
      { id: 2, priority: 0, match: { descriptionContains: "  " }, set: { categoryId: 2 } },
    ];
    expect(matchRules(tx("STARBUCKS"), rules)).toBeNull();
  });
});
