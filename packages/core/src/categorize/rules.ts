// Transaction Rules: conditions the user wrote. They always win over learned
// sources. Pure matching only; storing and editing rules is the editions' job.
import { merchantKey } from "./merchantKey.js";
import type { CatTx } from "./types.js";

export interface RuleMatch {
  descriptionContains?: string;
  descriptionStartsWith?: string;
  descriptionEquals?: string;
  amountMinCents?: number; // on the absolute amount, inclusive
  amountMaxCents?: number; // on the absolute amount, inclusive
  direction?: "out" | "in"; // out: amount < 0, in: amount > 0
  accountId?: number | string;
}

export interface RuleSet {
  categoryId?: number;
  labelIds?: number[];
  rename?: string;
}

export interface TransactionRule {
  id: string | number;
  priority: number; // lower runs first
  match: RuleMatch;
  set: RuleSet;
}

// Lowercase, punctuation to single spaces: the form both a rule's text and a
// descriptor are compared in, besides plain lowercase and the merchant key.
function loose(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

interface Texts {
  lower: string;
  loose: string;
  key: string;
}

type TextTest = (text: string, needle: string) => boolean;

function textMatches(t: Texts, needle: string, test: TextTest): boolean {
  const lowerNeedle = needle.toLowerCase().trim();
  const looseNeedle = loose(needle);
  return (
    test(t.lower, lowerNeedle)
    || (looseNeedle !== "" && (test(t.loose, looseNeedle) || test(t.key, looseNeedle)))
  );
}

const contains: TextTest = (text, needle) => text.includes(needle);
const startsWith: TextTest = (text, needle) => text.startsWith(needle);
const equals: TextTest = (text, needle) => text === needle;

function present(s: string | undefined): s is string {
  return typeof s === "string" && s.trim() !== "";
}

function hasConditions(m: RuleMatch): boolean {
  return (
    present(m.descriptionContains)
    || present(m.descriptionStartsWith)
    || present(m.descriptionEquals)
    || m.amountMinCents != null
    || m.amountMaxCents != null
    || m.direction != null
    || m.accountId != null
  );
}

function ruleMatches(tx: CatTx, m: RuleMatch, texts: () => Texts): boolean {
  if (!hasConditions(m)) return false; // an empty rule would match everything
  if (m.direction === "out" && !(tx.amountCents < 0)) return false;
  if (m.direction === "in" && !(tx.amountCents > 0)) return false;
  const abs = Math.abs(tx.amountCents);
  if (m.amountMinCents != null && abs < m.amountMinCents) return false;
  if (m.amountMaxCents != null && abs > m.amountMaxCents) return false;
  if (m.accountId != null && String(m.accountId) !== String(tx.accountId)) return false;
  if (present(m.descriptionContains) && !textMatches(texts(), m.descriptionContains, contains)) return false;
  if (present(m.descriptionStartsWith) && !textMatches(texts(), m.descriptionStartsWith, startsWith)) return false;
  if (present(m.descriptionEquals) && !textMatches(texts(), m.descriptionEquals, equals)) return false;
  return true;
}

function byPriority(a: TransactionRule, b: TransactionRule): number {
  if (a.priority !== b.priority) return a.priority - b.priority;
  if (typeof a.id === "number" && typeof b.id === "number") return a.id - b.id;
  const x = String(a.id);
  const y = String(b.id);
  return x < y ? -1 : x > y ? 1 : 0;
}

// The first rule that matches, by ascending priority (ties by id), or null.
// Text conditions are case-insensitive and are tried against the raw
// descriptor, its punctuation-free form and its merchant key, so "Blue
// Bottle" matches "SQ *BLUE BOTTLE COFFEE" and "trader joes" matches
// "TRADER JOE'S #552".
export function matchRules(tx: CatTx, rules: readonly TransactionRule[]): TransactionRule | null {
  let cached: Texts | null = null;
  const texts = (): Texts => {
    if (!cached) {
      const lower = tx.description.toLowerCase().replace(/\s+/g, " ").trim();
      cached = { lower, loose: loose(tx.description), key: merchantKey(tx.description) };
    }
    return cached;
  };
  const ordered = rules.slice().sort(byPriority);
  for (const rule of ordered) {
    if (ruleMatches(tx, rule.match, texts)) return rule;
  }
  return null;
}
