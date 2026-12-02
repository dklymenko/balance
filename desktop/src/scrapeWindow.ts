import type { AmazonOrder, ScrapeTarget, ScrapeWindow } from "./types";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

const MAX_TARGETS = 2_000;

function parseTargets(raw: unknown): ScrapeTarget[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_TARGETS) return null;
  const out: ScrapeTarget[] = [];
  for (const t of raw) {
    if (typeof t !== "object" || t === null) return null;
    const { date, amount_usd, whole_foods, credit } = t as Record<string, unknown>;
    if (!isCalendarDate(date) || typeof amount_usd !== "number" || !Number.isFinite(amount_usd) ||
        amount_usd < 0 || typeof whole_foods !== "boolean" ||
        (credit !== undefined && typeof credit !== "boolean")) return null;
    out.push({ date, amount_usd, whole_foods, ...(credit ? { credit: true } : {}) });
  }
  return out;
}

export function parseScrapeWindow(raw: unknown): ScrapeWindow | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { oldestIso, newestIso, targets } = raw as Record<string, unknown>;
  if (!isCalendarDate(oldestIso) || !isCalendarDate(newestIso)) return null;
  if (oldestIso > newestIso) return null;
  if (targets === undefined) return { oldestIso, newestIso };
  const parsed = parseTargets(targets);
  return parsed ? { oldestIso, newestIso, targets: parsed } : null;
}

// Same date windows as the server's matching: an Amazon order within 60 days
// of its charge (routes/imports.ts), a Whole Foods order within 3 days
// (lib/wholeFoods.ts).
const AMAZON_MATCH_DAYS = 60;
const WHOLE_FOODS_MATCH_DAYS = 3;

const cents = (usd: number) => Math.round(usd * 100);
const dayDiff = (a: string, b: string) =>
  Math.abs(Date.parse(a + "T00:00:00Z") - Date.parse(b + "T00:00:00Z")) / 86_400_000;

// The targets still without their own scraped order of the same amount within
// the matching window (each order serves one target). Charges and orders are
// taken in the server's order (oldest first, then smallest), so for Amazon
// charges this is exactly the set routes/imports.ts leaves unmatched.
export function uncoveredTargets(targets: readonly ScrapeTarget[], orders: readonly AmazonOrder[]): ScrapeTarget[] {
  const used = new Set<number>();
  const missing: ScrapeTarget[] = [];
  const sorted = [...targets].sort((a, b) => a.date.localeCompare(b.date) || a.amount_usd - b.amount_usd);
  const pool = [...orders].sort((a, b) => a.order_date.localeCompare(b.order_date) || a.amount_usd - b.amount_usd);
  for (const t of sorted) {
    const days = t.whole_foods ? WHOLE_FOODS_MATCH_DAYS : AMAZON_MATCH_DAYS;
    const hit = pool.findIndex((o, i) =>
      !used.has(i) && !o.needs_total && !!o.whole_foods === t.whole_foods &&
      cents(o.amount_usd) === cents(t.amount_usd) && dayDiff(o.order_date, t.date) <= days);
    if (hit < 0) missing.push(t);
    else used.add(hit);
  }
  return missing;
}

// True when every target has its own scraped order of the same amount within
// the matching window, so later (older) pages cannot add a match.
export function allTargetsCovered(targets: readonly ScrapeTarget[], orders: readonly AmazonOrder[]): boolean {
  return uncoveredTargets(targets, orders).length === 0;
}

const matchDays = (t: ScrapeTarget) => (t.whole_foods ? WHOLE_FOODS_MATCH_DAYS : AMAZON_MATCH_DAYS);
const shiftIso = (iso: string, days: number) =>
  new Date(Date.parse(iso + "T00:00:00Z") + days * 86_400_000).toISOString().slice(0, 10);

// With targets, nothing older than the oldest charge's own matching window can
// match: 3 days back for a Whole Foods charge, 60 for an Amazon one. The
// window the app sends is wider (90 days before the oldest charge), so tighten
// it here.
export function effectiveOldestIso(w: ScrapeWindow): string {
  if (!w.targets?.length) return w.oldestIso;
  const reach = w.targets.map(t => shiftIso(t.date, -matchDays(t))).sort()[0];
  return reach > w.oldestIso ? reach : w.oldestIso;
}

// Pages are newest-first. Paging is done once every charge either has its
// order or lies so far after `oldestSeen` that older pages can't hold one
// (e.g. an in-store Whole Foods purchase that never shows up on Amazon).
export function pagingDone(
  targets: readonly ScrapeTarget[], orders: readonly AmazonOrder[], oldestSeen: string,
): boolean {
  return uncoveredTargets(targets, orders).every(t => shiftIso(t.date, -matchDays(t)) > oldestSeen);
}

// A Whole Foods order is worth opening (its invoice for the total, its details
// page for the items) only when a Whole Foods charge is near its date and,
// once the total is known, of the same amount.
export function couldMatchWholeFoods(order: AmazonOrder, targets: readonly ScrapeTarget[]): boolean {
  return targets.some(t =>
    t.whole_foods && dayDiff(order.order_date, t.date) <= WHOLE_FOODS_MATCH_DAYS &&
    (order.needs_total || cents(order.amount_usd) === cents(t.amount_usd)));
}
