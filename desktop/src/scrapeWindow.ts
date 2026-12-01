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
    const { date, amount_usd, whole_foods } = t as Record<string, unknown>;
    if (!isCalendarDate(date) || typeof amount_usd !== "number" || !Number.isFinite(amount_usd) ||
        amount_usd < 0 || typeof whole_foods !== "boolean") return null;
    out.push({ date, amount_usd, whole_foods });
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

// True when every target has its own scraped order of the same amount within
// the matching window, so later (older) pages cannot add a match.
export function allTargetsCovered(targets: readonly ScrapeTarget[], orders: readonly AmazonOrder[]): boolean {
  const used = new Set<number>();
  const sorted = [...targets].sort((a, b) => a.date.localeCompare(b.date) || a.amount_usd - b.amount_usd);
  for (const t of sorted) {
    const days = t.whole_foods ? WHOLE_FOODS_MATCH_DAYS : AMAZON_MATCH_DAYS;
    const hit = orders.findIndex((o, i) =>
      !used.has(i) && !o.needs_total && !!o.whole_foods === t.whole_foods &&
      cents(o.amount_usd) === cents(t.amount_usd) && dayDiff(o.order_date, t.date) <= days);
    if (hit < 0) return false;
    used.add(hit);
  }
  return true;
}
