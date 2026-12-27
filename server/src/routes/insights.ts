import { isSubscriptionCategory, namedService } from "@balance/core";
import { Router } from "express";
import { and, eq, gte, sql, notInArray } from "drizzle-orm";
import type { DrizzleDB } from "../db/types.js";
import { transactions, categories, accounts } from "../db/schema.js";
import { excludedCategoryIds, inCategories, leadCategoryName } from "../lib/categorizedLines.js";
import { fromCents } from "../lib/finance.js";
import { normalizeMerchant } from "../lib/autoCategorize.js";

// Recurring-charge detection is a read-only analysis of the user's own ledger;
// it does not copy or persist transaction data.
//
// Only the latest run matters, so a cancellation doesn't mask a restart.
// Two similar payments suffice for named or explicitly categorized services.
const LOOKBACK_DAYS = 800;
const DAY_MS = 24 * 60 * 60 * 1000;
const gap = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / DAY_MS;

function median(sorted: number[]): number {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

export interface Subscription {
  merchant: string;          // normalized key
  description: string;
  cadence: "monthly" | "yearly";
  category_name: string | null;
  monthly_usd: number;       // monthly equivalent
  last_charge: string;       // YYYY-MM-DD
  charges: number;
}

export function detectSubscriptions(
  rows: { date: string; description: string; amount_usd: number; category_name: string | null }[],
  today?: string,
): Subscription[] {
  const byMerchant = new Map<string, typeof rows>();
  for (const r of rows) {
    if (r.amount_usd <= 0 || (today && r.date > today)) continue;
    const key = namedService(r.description)?.key ?? normalizeMerchant(r.description);
    if (!key) continue;
    const list = byMerchant.get(key);
    if (list) list.push(r); else byMerchant.set(key, [r]);
  }

  const found: Subscription[] = [];
  for (const [merchant, charges] of byMerchant) {
    if (charges.length < 2) continue;
    charges.sort((a, b) => b.date.localeCompare(a.date));
    const latest = charges[0];
    const service = namedService(latest.description);
    const recognized = !!service || isSubscriptionCategory(latest.category_name);
    const firstGap = gap(charges[1].date, latest.date);
    const yearly = recognized && firstGap >= 335 && firstGap <= 395;
    if (today && gap(latest.date, today) > (yearly ? 395 : 50)) continue;
    const run = [latest];
    for (const charge of charges.slice(1)) {
      const days = gap(charge.date, run[run.length - 1].date);
      if (yearly ? days < 335 || days > 395 : days < 24 || days > 38) break;
      run.push(charge);
    }
    if (run.length < (recognized ? 2 : 3)) continue;
    const amounts = run.map((c) => c.amount_usd).sort((a, b) => a - b);
    const mid = median(amounts);
    const tolerance = Math.max(100, Math.round(mid * 0.25));
    if (amounts[amounts.length - 1] - amounts[0] > tolerance) continue;
    found.push({
      merchant,
      description: service?.name ?? latest.description,
      cadence: yearly ? "yearly" : "monthly",
      category_name: latest.category_name,
      monthly_usd: fromCents(yearly ? Math.round(mid / 12) : mid),
      last_charge: latest.date,
      charges: run.length,
    });
  }

  return found.sort((a, b) => b.monthly_usd - a.monthly_usd);
}

export function createInsightsRouter(db: DrizzleDB) {
  const router = Router();

  // GET /api/insights/subscriptions → { subscriptions, total_monthly_usd }
  router.get("/subscriptions", async (req, res) => {
    try {
      const cutoff = new Date(Date.now() - LOOKBACK_DAYS * DAY_MS).toISOString().slice(0, 10);
      const rows = await db
        .select({
          date: transactions.date,
          description: transactions.description,
          amount_usd: transactions.amount_usd,
          // A split charge shows its largest part's category.
          category_name: leadCategoryName(),
        })
        .from(transactions)
        .leftJoin(categories, eq(transactions.category_id, categories.id))
        .where(and(eq(transactions.type, "debit"),
          eq(transactions.exclude_from_reports, false),
          eq(transactions.pending, false),
          sql`${inCategories(excludedCategoryIds(db))} IS NOT TRUE`,
          notInArray(
            transactions.account_id,
            db.select({ id: accounts.id }).from(accounts)
              .where(eq(accounts.exclude_from_reports, true)),
          ),
          gte(transactions.date, cutoff),
        ));

      const subscriptions = detectSubscriptions(rows, new Date().toISOString().slice(0, 10));
      const total = subscriptions.reduce((s, x) => s + x.monthly_usd, 0);
      res.json({ subscriptions, total_monthly_usd: Math.round(total * 100) / 100 });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: "Failed to detect subscriptions" });
    }
  });

  return router;
}

export default createInsightsRouter;
