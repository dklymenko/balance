import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, TrendingDown, TrendingUp, X, Tags, BarChart3, GitCompare, type LucideIcon, Repeat } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import ReportFilterBar, { ReportFilterSummary, type ReportFilterState, type ReportTag } from "@/components/ReportFilterPanel";
import { useMediaQuery, usePhoneLayout } from "@/lib/useMediaQuery";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  ResponsiveContainer, BarChart, Bar, LineChart, Line, ComposedChart, Cell, LabelList,
  XAxis, YAxis, CartesianGrid, Tooltip, ReferenceLine, ReferenceDot,
} from "recharts";
import { categoryColor } from "@/lib/categoryColors";
import PageContainer from "@/components/PageContainer";
import SubscriptionsReport from "@/components/SubscriptionsReport";
import CategoryDrillDown, { type DrillDownTarget } from "@/components/CategoryDrillDown";
import { simplifyCategoryTree } from "@/lib/categoryTree";
import { Skeleton } from "@/components/ui/skeleton";
import { markReportViewed } from "@/lib/onboarding";
import { useT } from "@/lib/i18n";
import { buildCategoryTree, netIncomeTrend, reportMonths, type SpendRow } from "@/lib/reportHelpers";

// Shared dark/light-aware tooltip style for every chart.
const TOOLTIP_STYLE = {
  fontSize: 13, borderRadius: 8, background: "var(--bg-surface)",
  border: "1px solid var(--border-subtle)", color: "var(--text-primary)",
  boxShadow: "0 4px 12px rgba(0,0,0,0.25)",
} as const;

// ─── Types ───────────────────────────────────────────────────────────────────

interface Account {
  id: number;
  name: string;
  liquidity_type: "Liquid" | "Invested" | "Locked";
  account_type: string;
  is_active?: boolean;
}

interface Category {
  id: number;
  name: string;
  parent_id: number | null;
}

type ReportId = "spend-by-category" | "spend-over-time" | "income-spend-savings" | "period-comparison" | "subscriptions";

const REPORTS: { id: ReportId; label: string; icon: LucideIcon }[] = [
  { id: "spend-by-category",    label: "Spend by Category", icon: Tags },
  { id: "income-spend-savings", label: "Income vs Spend",   icon: TrendingUp },
  { id: "spend-over-time",      label: "Spend Over Time",   icon: BarChart3 },
  { id: "period-comparison",    label: "Period Comparison", icon: GitCompare },
  { id: "subscriptions",        label: "Subscriptions",     icon: Repeat },
];

// ─── Helpers ─────────────────────────────────────────────────────────────────

const USD = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });

// Compact axis ticks ($75K, not $75,000) -- only for chart axes, never for
// totals, which stay full-precision via USD above.
function compactUSD(v: number): string {
  const sign = v < 0 ? "-" : "";
  const abs = Math.abs(v);
  return abs >= 1000 ? `${sign}$${Math.round(abs / 1000)}K` : `${sign}$${abs}`;
}

// Strip focus/selection affordances from a chart region: recharts marks SVG
// groups focusable, and the browser draws a focus ring on click.
const CHART_WRAPPER_CLASS = "select-none [-webkit-tap-highlight-color:transparent] [&_*]:outline-none [&_*]:focus:outline-none [&_*]:focus-visible:outline-none";

// Recharts v3 only populates the click payload's active index while some
// <Tooltip> is mounted; this one tracks clicks and renders nothing.
function AxisClickTracker() {
  return <Tooltip content={() => null} cursor={false} trigger="click" />;
}

function ym(d: Date) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function qs(params: Record<string, string>) {
  return "?" + Object.entries(params).filter(([, v]) => v).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
}

async function fetchJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`Request failed (${response.status})`);
  return response.json() as Promise<T>;
}

function ReportLoadError({ message }: { message: string }) {
  return (
    <p role="alert" className="rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/30 dark:text-red-300">
      {message}
    </p>
  );
}

function formatPeriod(p: string) {
  if (p.length === 4) return p;
  const [y, m] = p.split("-");
  return new Date(Number(y), Number(m) - 1).toLocaleString("en-US", { month: "short", year: "2-digit" });
}

// "YYYY-MM" → "Jun 2026"; "YYYY" → "2026".
function monthLabel(p: string) {
  if (p.length === 4) return p;
  const [y, m] = p.split("-").map(Number);
  return new Date(y, m - 1).toLocaleString("en-US", { month: "short", year: "numeric" });
}

// Headline range caption, e.g. "Jun 2026" or "Jan 2026 – Jun 2026".
function rangeLabel(start: string, end: string) {
  return start === end ? monthLabel(start) : `${monthLabel(start)} – ${monthLabel(end)}`;
}

// Short month label for a bar -- every bar shows its 3-letter month (the year
// lives in the headline caption), so January reads "Jan", not "2026".
function barLabel(ym: string): string {
  const m = Number(ym.split("-")[1]);
  return new Date(2000, m - 1).toLocaleString("en-US", { month: "short" });
}

// "YYYY-MM" date math for the Period-comparison report.
function shiftYm(ym: string, n: number): string {
  const [y, m] = ym.split("-").map(Number);
  const d = new Date(y, m - 1 + n, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}
function monthSpan(start: string, end: string): number {
  const [ys, ms] = start.split("-").map(Number);
  const [ye, me] = end.split("-").map(Number);
  return (ye - ys) * 12 + (me - ms) + 1;
}

function firstDay(ym: string): string { return `${ym}-01`; }
function lastDay(ym: string): string {
  const [y, m] = ym.split("-").map(Number);
  return `${ym}-${String(new Date(y, m, 0).getDate()).padStart(2, "0")}`;
}

// Whole-month span of a [start, end] "YYYY-MM" range, inclusive.
function monthsInRange(start: string, end: string): number {
  const [sy, sm] = start.split("-").map(Number);
  const [ey, em] = end.split("-").map(Number);
  if (![sy, sm, ey, em].every(Number.isFinite)) return 1;
  return Math.max(1, (ey - sy) * 12 + (em - sm) + 1);
}

// ─── Period selector (Spend by Category) ─────────────────────────────────────

type Period = "this-month" | "last-month" | "3m" | "6m" | "1y" | "3y" | "this-year" | "last-year" | "all" | "custom";

// Period labels are translated at the call site via t(`period.${p}`).

// Which period chips each report offers.
const PERIOD_OPTIONS: Record<ReportId, Period[]> = {
  "income-spend-savings": ["this-month", "last-month", "3m", "6m", "this-year", "last-year"],
  "spend-by-category":    ["this-month", "last-month", "3m", "6m", "this-year", "last-year"],
  "spend-over-time":      ["this-month", "last-month", "3m", "6m", "this-year", "last-year"],
  "period-comparison":    ["this-month", "last-month", "3m", "1y", "custom"],
  // Subscriptions is periodless: detection always scans the whole ledger.
  "subscriptions":        [],
};

export function periodToRange(p: Exclude<Period, "custom">): { start: string; end: string } {
  const now = new Date();
  const thisMonth = ym(now);
  // Month math on "YYYY-MM" strings. Date#setMonth overflows late in the
  // month (on Oct 31, "one month back" is Sep 31, i.e. Oct 1), which made
  // "Last" show this month again on every 29th-31st.
  const offset = (n: number) => shiftYm(thisMonth, n);

  switch (p) {
    case "this-month": return { start: thisMonth, end: thisMonth };
    case "last-month": return { start: offset(-1), end: offset(-1) };
    case "3m":         return { start: offset(-2),  end: thisMonth };
    case "6m":         return { start: offset(-5),  end: thisMonth };
    case "1y":         return { start: offset(-11), end: thisMonth };
    case "3y":         return { start: offset(-35), end: thisMonth };
    case "this-year":  return { start: `${now.getFullYear()}-01`,     end: thisMonth };
    case "last-year":  return { start: `${now.getFullYear() - 1}-01`, end: `${now.getFullYear() - 1}-12` };
    case "all":        return { start: "2000-01",   end: thisMonth };
  }
}

// ─── MonthYearPicker (Custom period) ─────────────────────────────────────────

const MONTH_LABELS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];

function MonthYearPicker({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [open, setOpen] = useState(false);
  const [selY, selM] = value.split("-").map(Number);
  const [viewYear, setViewYear] = useState<number>(Number.isFinite(selY) ? selY : new Date().getFullYear());

  const label = Number.isFinite(selY) && Number.isFinite(selM)
    ? new Date(selY, selM - 1).toLocaleString("en-US", { month: "short", year: "numeric" })
    : "Pick month";

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" className="h-8 justify-between gap-2 font-normal">
          <span>{label}</span>
          <ChevronDown className="h-3.5 w-3.5 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-56 p-3" align="start">
        <div className="mb-2 flex items-center justify-between">
          <Button aria-label="Previous year" variant="ghost" size="icon" className="h-7 w-7" onClick={() => setViewYear(y => y - 1)}>
            <ChevronLeft className="h-4 w-4" />
          </Button>
          <span className="text-sm font-medium tabular-nums">{viewYear}</span>
          <Button aria-label="Next year" variant="ghost" size="icon" className="h-7 w-7" onClick={() => setViewYear(y => y + 1)}>
            <ChevronRight className="h-4 w-4" />
          </Button>
        </div>
        <div className="grid grid-cols-3 gap-1">
          {MONTH_LABELS.map((m, i) => {
            const monthNum = i + 1;
            const isSelected = viewYear === selY && monthNum === selM;
            return (
              <button key={m}
                onClick={() => { onChange(`${viewYear}-${String(monthNum).padStart(2, "0")}`); setOpen(false); }}
                className={cn("rounded-md py-1.5 text-sm transition-colors", isSelected ? "bg-primary text-primary-foreground" : "hover:bg-muted")}>
                {m}
              </button>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}

// ─── Spend by Category ───────────────────────────────────────────────────────

function SpendByCategory({ start, end, accountIds, tagIds, rangeLabel, categories, filterSummary }: {
  start: string; end: string; accountIds: Set<number>; tagIds: Set<number>; rangeLabel: string; categories: Category[];
  filterSummary?: ReactNode;
}) {
  const t = useT();
  const [rows, setRows] = useState<SpendRow[]>([]);
  const [expanded, setExpanded] = useState<Set<number | null>>(new Set());
  // Tapping a category opens its transactions, grouped by sub-category.
  const [drill, setDrill] = useState<DrillDownTarget | null>(null);
  const [view, setView] = useState<"chart" | "table">("chart");
  const [amountMode, setAmountMode] = useState<"total" | "average">("total");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    const params = qs({ start, end, account_ids: [...accountIds].join(","), tag_ids: [...tagIds].join(",") });
    void fetchJson<unknown>(`/api/reports/spend-by-category${params}`, controller.signal)
      .then((data) => {
        if (!Array.isArray(data)) throw new Error("Invalid report response");
        setRows(data);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError("Couldn't load spending report.");
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [start, end, accountIds, tagIds]);

  // Empty sub-categories are hidden and a lone spending sub-category stands
  // in for its parent (see simplifyCategoryTree).
  const tree = useMemo(() => simplifyCategoryTree(buildCategoryTree(rows, categories)), [rows, categories]);
  const grandTotal = tree.reduce((s, n) => s + n.total, 0);

  // Total vs. average-per-month. The toggle only makes sense across >1 month; a
  // uniform divisor keeps every share-of-total percentage unchanged.
  const months = monthsInRange(start, end);
  const divisor = amountMode === "average" && months > 1 ? months : 1;
  const fmt = (v: number) => USD.format(v / divisor);

  // Stable colour per top-level category (by spend rank).
  const colored = tree.map((node, i) => ({ node, color: categoryColor(i) }));

  function toggle(id: number | null) {
    setExpanded(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  if (error) return <ReportLoadError message={error} />;

  return (
    <div className="space-y-4">
      {/* Headline, with the active filters in the free space to its right */}
      <div className="flex items-start justify-between gap-3">
        <div className="shrink-0">
          {loading ? (
            <Skeleton className="h-9 w-40" />
          ) : (
            <p className="text-3xl font-bold leading-tight tabular-nums">{fmt(grandTotal)}</p>
          )}
          <p className="text-sm text-muted-foreground">
            {rangeLabel}{amountMode === "average" && months > 1 ? " · average / month" : ""}
          </p>
        </div>
        {filterSummary}
      </div>

      {/* View switch + Total/Average toggle (average only when spanning >1 month) */}
      <div className="flex flex-wrap items-center gap-2">
        <div role="radiogroup" aria-label="View" className="inline-flex rounded-lg border border-border p-0.5 text-sm">
          {(["chart", "table"] as const).map(v => (
            <button key={v} role="radio" aria-checked={view === v} onClick={() => setView(v)}
              className={cn("rounded-md px-3 py-1 transition-colors",
                view === v ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground")}>
              {v === "chart" ? t("reports.chart") : t("reports.table")}
            </button>
          ))}
        </div>
        {months > 1 && (
          <div role="radiogroup" aria-label="Amount mode" className="inline-flex rounded-lg border border-border p-0.5 text-sm">
            {(["total", "average"] as const).map(m => (
              <button key={m} role="radio" aria-checked={amountMode === m} onClick={() => setAmountMode(m)}
                className={cn("rounded-md px-3 py-1 transition-colors",
                  amountMode === m ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground")}>
                {t(`reports.${m}`)}
              </button>
            ))}
          </div>
        )}
      </div>

      {loading ? (
        <div className="h-44 animate-pulse rounded-lg bg-secondary" />
      ) : !tree.length ? (
        <div className="rounded-lg border border-border p-8 text-center text-sm text-muted-foreground">
          {t("reports.noSpend")}
        </div>
      ) : view === "chart" ? (
        // Capped so each amount stays near its category on a wide window.
        <div className="max-w-5xl space-y-2">
          <p className="text-xs text-muted-foreground">Click a category to see its transactions.</p>
          {/* Ranked category list with proportional bars (single column;
              the grand total is already the headline above, so no donut) */}
          <div className="space-y-1">
            {colored.map(({ node, color }) => {
              const pct = grandTotal ? (node.total / grandTotal) * 100 : 0;
              const hasChildren = node.children.length > 0;
              const isExpanded = expanded.has(node.id);
              return (
                <div key={node.id} className="flex items-start gap-1">
                  <div className="min-w-0 flex-1">
                  <button onClick={() => setDrill({ id: node.id, name: node.name })}
                    className="w-full rounded-lg px-2 py-2 text-left hover:bg-secondary">
                    <div className="flex items-center gap-3">
                      <span className="h-3 w-3 shrink-0 rounded-full" style={{ background: color }} />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-sm font-medium">{node.name}</span>
                          <span className="shrink-0 text-sm tabular-nums">{fmt(node.total)}</span>
                        </div>
                        <div className="mt-1.5 flex items-center gap-2">
                          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-secondary">
                            <div className="h-full rounded-full" style={{ width: `${pct}%`, background: color }} />
                          </div>
                          <span className="w-9 shrink-0 text-right text-xs tabular-nums text-muted-foreground">{pct.toFixed(0)}%</span>
                        </div>
                      </div>
                    </div>
                  </button>
                  {hasChildren && isExpanded && (
                    <div className="ml-6 space-y-0.5 border-l border-border">
                      {node.children.map(child => {
                        const cpct = grandTotal ? (child.total / grandTotal) * 100 : 0;
                        // Same two-line layout as the parent row (amount on
                        // top, bar + % below) so every amount and % lines up
                        // on the same right edge.
                        return (
                          <button key={child.id} onClick={() => setDrill({ id: child.id, name: child.name })}
                            className="w-full rounded-lg py-1.5 pl-3 pr-2 text-left hover:bg-secondary">
                            <div className="flex items-center justify-between gap-2">
                              <span className="truncate text-sm text-muted-foreground">{child.name}</span>
                              <span className="shrink-0 text-sm tabular-nums text-muted-foreground">{fmt(child.total)}</span>
                            </div>
                            <div className="mt-1 flex items-center gap-2">
                              <div className="h-1 flex-1 overflow-hidden rounded-full bg-secondary">
                                <div className="h-full rounded-full opacity-60" style={{ width: `${cpct}%`, background: color }} />
                              </div>
                              <span className="w-9 shrink-0 text-right text-xs tabular-nums text-muted-foreground">{cpct.toFixed(0)}%</span>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}
                  </div>
                  {/* Expand in place without opening the transactions. */}
                  {hasChildren ? (
                    <button onClick={() => toggle(node.id)} aria-expanded={isExpanded}
                      aria-label={`${isExpanded ? "Collapse" : "Expand"} ${node.name}`}
                      className="mt-1.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground">
                      {isExpanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                    </button>
                  ) : <span className="w-8 shrink-0" />}
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        /* Table view -- the raw numbers, for power users and screen readers. */
        <div className="max-w-5xl overflow-hidden rounded-lg border border-border">
          {/* Fixed column widths so every row's amount and % share one right edge. */}
          <table className="w-full table-fixed text-sm">
            <colgroup>
              <col />
              <col className="w-28" />
              <col className="w-20" />
            </colgroup>
            <thead className="bg-secondary">
              <tr>
                <th className="px-4 py-2 text-left font-medium">Category</th>
                <th className="px-4 py-2 text-right font-medium">Amount</th>
                <th className="px-4 py-2 text-right font-medium text-muted-foreground">%</th>
              </tr>
            </thead>
            <tbody>
              {tree.map(node => {
                const isExpanded = expanded.has(node.id);
                const hasChildren = node.children.length > 0;
                return [
                  <tr key={`p-${node.id}`}
                    className="cursor-pointer border-t border-border hover:bg-secondary"
                    onClick={() => setDrill({ id: node.id, name: node.name })}>
                    <td className="px-4 py-2 font-medium">
                      <div className="flex min-w-0 items-center gap-1.5">
                        {hasChildren
                          ? (
                            <button onClick={(e) => { e.stopPropagation(); toggle(node.id); }} aria-expanded={isExpanded}
                              aria-label={`${isExpanded ? "Collapse" : "Expand"} ${node.name}`} className="-m-1 shrink-0 rounded p-1 hover:bg-muted">
                              {isExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                            </button>
                          )
                          : <span className="w-3.5 shrink-0" />}
                        <span className="truncate">{node.name}</span>
                      </div>
                    </td>
                    <td className="px-4 py-2 text-right tabular-nums">{fmt(node.total)}</td>
                    <td className="px-4 py-2 text-right tabular-nums text-muted-foreground">
                      {grandTotal ? `${((node.total / grandTotal) * 100).toFixed(1)}%` : "--"}
                    </td>
                  </tr>,
                  ...(isExpanded ? node.children.map(child => (
                    <tr key={`c-${child.id}`} className="cursor-pointer border-t border-border bg-secondary/40 hover:bg-secondary"
                      onClick={() => setDrill({ id: child.id, name: child.name })}>
                      <td className="truncate px-4 py-2 pl-10 text-muted-foreground">{child.name}</td>
                      <td className="px-4 py-2 text-right tabular-nums">{fmt(child.total)}</td>
                      <td className="px-4 py-2 text-right tabular-nums text-muted-foreground">
                        {grandTotal ? `${((child.total / grandTotal) * 100).toFixed(1)}%` : "--"}
                      </td>
                    </tr>
                  )) : []),
                ];
              })}
              <tr className="border-t border-border bg-secondary font-semibold">
                <td className="px-4 py-2">Total</td>
                <td className="px-4 py-2 text-right tabular-nums">{fmt(grandTotal)}</td>
                <td className="px-4 py-2 text-right text-muted-foreground">100%</td>
              </tr>
            </tbody>
          </table>
        </div>
      )}

      <CategoryDrillDown target={drill} onClose={() => setDrill(null)} start={start} end={end}
        accountIds={accountIds} tagIds={tagIds} categories={categories} rangeLabel={rangeLabel} />
    </div>
  );
}

// ─── Spend Over Time ─────────────────────────────────────────────────────────

// On-bar data labels: a bit more precision than the axis ticks ($1.2K, not
// $1K) while still fitting above a narrow mobile bar.
function barValueLabel(v: unknown): string {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n) || n === 0) return "";
  const abs = Math.abs(n);
  if (abs < 1000) return `$${Math.round(abs)}`;
  if (abs < 10000) return `$${(abs / 1000).toFixed(1).replace(/\.0$/, "")}K`;
  return `$${Math.round(abs / 1000)}K`;
}

// Recharts v3 click payloads differ per element; accept any shape that
// carries an index (falls back to the tooltip index for empty-column taps).
function chartIndex(state: unknown): number | null {
  const st = state as { activeTooltipIndex?: number | string; activeIndex?: number | string } | null;
  const raw = st?.activeIndex ?? st?.activeTooltipIndex;
  const idx = typeof raw === "string" ? Number(raw) : raw;
  return typeof idx === "number" && Number.isFinite(idx) ? idx : null;
}

// On-chart value labels can be switched off; the choice is shared by every
// chart on the page and remembered across sessions.
const REPORTS_LABELS_KEY = "balance-reports-labels";
function useChartLabels(): [boolean, (v: boolean) => void] {
  const [show, setShow] = useState(() => {
    try { return localStorage.getItem(REPORTS_LABELS_KEY) !== "off"; } catch { return true; }
  });
  const update = (v: boolean) => {
    setShow(v);
    try { localStorage.setItem(REPORTS_LABELS_KEY, v ? "on" : "off"); } catch { /* storage unavailable */ }
  };
  return [show, update];
}

function LabelsToggle({ show, onChange }: { show: boolean; onChange: (v: boolean) => void }) {
  return (
    <button type="button" aria-pressed={show} aria-label="Show values on chart" onClick={() => onChange(!show)}
      className={cn("rounded-full px-3 py-1 text-sm transition-colors", show ? "bg-secondary font-medium text-foreground" : "text-muted-foreground hover:text-foreground")}>
      Values
    </button>
  );
}

function SpendOverTime({ start, end, accountIds, categoryIds, tagIds, filterSummary }: {
  start: string; end: string; accountIds: Set<number>; categoryIds: Set<number>; tagIds: Set<number>;
  filterSummary?: ReactNode;
}) {
  const isDesktop = useMediaQuery("(min-width: 1024px)");
  const [showLabels, setShowLabels] = useChartLabels();
  const [data, setData] = useState<{ period: string; total_usd: number }[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Clicking a bar inspects that one month; the headline keeps the period's
  // total. Tap the same bar again (or ×) to clear.
  const [selected, setSelected] = useState<number | null>(null);

  // The chart shows the selected period itself once it spans 6+ months.
  // Shorter periods sit at the end of a 12-month context window (earlier
  // months drawn lighter), so one month never renders as one lonely bar.
  const span = monthSpan(start, end);
  const windowMonths = useMemo(() => reportMonths(shiftYm(end, -((span >= 6 ? span : 12) - 1)), end), [end, span]);
  const winStart = windowMonths[0];
  const winEnd = windowMonths[windowMonths.length - 1];

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setSelected(null); // the window shifted; a stale index would point at the wrong month
    const params = qs({
      start: winStart, end: winEnd,
      account_ids: [...accountIds].join(","), category_ids: [...categoryIds].join(","), tag_ids: [...tagIds].join(","),
    });
    void fetchJson<unknown>(`/api/reports/spend-over-time${params}`, controller.signal)
      .then((result) => {
        if (!Array.isArray(result)) throw new Error("Invalid report response");
        setData(result);
      })
      .catch(() => { if (!controller.signal.aborted) setError("Couldn't load spending over time."); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [winStart, winEnd, accountIds, categoryIds, tagIds]);

  const byPeriod = new Map(data.map(d => [d.period, Math.round(d.total_usd)]));
  const bars = windowMonths.map(m => ({ period: m, value: byPeriod.get(m) ?? 0, inRange: m >= start && m <= end }));
  const total = bars.reduce((s, b) => s + (b.inRange ? b.value : 0), 0);
  const avg = span > 1 ? Math.round(total / span) : 0;
  const sel = selected != null ? bars[selected] : undefined;
  const selVsAvg = sel && avg > 0 ? Math.round(((sel.value - avg) / avg) * 100) : null;
  const hasContext = bars.some(b => !b.inRange);
  const inRangeBars = bars.filter(b => b.inRange);

  if (error) return <ReportLoadError message={error} />;

  return (
    <div className="space-y-4">
      {/* Headline: the selected period's total and its monthly average. */}
      <div>
        <div className="flex flex-wrap items-end gap-x-8 gap-y-2">
          <div>
            <p className="text-xs font-medium uppercase tracking-widest text-muted-foreground">Total</p>
            {loading ? <Skeleton className="h-9 w-40" /> : <p className="text-3xl font-bold leading-tight tabular-nums">{USD.format(total)}</p>}
          </div>
          {span > 1 && (
            <div>
              <p className="text-xs font-medium uppercase tracking-widest text-muted-foreground">Avg / month</p>
              {loading ? <Skeleton className="h-7 w-28" /> : <p className="text-xl font-semibold leading-tight tabular-nums">{USD.format(avg)}</p>}
            </div>
          )}
        </div>
        {/* Total + Avg fill the top row on a narrow window, so the active
            filters share the date line instead. */}
        <div className="mt-1 flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
          <p className="text-sm text-muted-foreground">{rangeLabel(start, end)}</p>
          {filterSummary}
        </div>
      </div>

      {loading ? (
        <div className="h-56 animate-pulse rounded-lg bg-secondary lg:h-72" />
      ) : bars.every(b => b.value === 0) ? (
        <div className="rounded-lg border border-border p-8 text-center text-sm text-muted-foreground">
          No spending matches these filters in {rangeLabel(winStart, winEnd)}.
        </div>
      ) : (
        <>
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
              {hasContext && <>
                <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm" style={{ background: "var(--chart-selected)", opacity: 0.75 }} />Selected period</span>
                <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm" style={{ background: "var(--chart-bar)" }} />Earlier</span>
              </>}
              {avg > 0 && <span className="flex items-center gap-1.5"><span className="w-3 border-t-2 border-dashed" style={{ borderColor: "var(--text-tertiary)" }} />Avg / month</span>}
            </span>
            <LabelsToggle show={showLabels} onChange={setShowLabels} />
          </div>
          <div className={cn("h-56 w-full lg:h-72", CHART_WRAPPER_CLASS)}>
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={bars} margin={{ top: showLabels ? 20 : 8, right: 4, left: 0, bottom: 0 }} barCategoryGap="18%"
                onClick={(state: unknown) => { const i = chartIndex(state); if (i != null) setSelected(prev => (prev === i ? null : i)); }}
                accessibilityLayer={false}>
                <AxisClickTracker />
                <CartesianGrid horizontal vertical={false} stroke="var(--border-subtle)" />
                <XAxis dataKey="period" tickFormatter={barLabel} tick={{ fontSize: 12, fill: "var(--text-secondary)" }} axisLine={false} tickLine={false}
                  interval={bars.length > 12 ? "preserveStartEnd" : 0} />
                <YAxis hide={!isDesktop} tick={{ fontSize: 11, fill: "var(--text-tertiary)" }} axisLine={false} tickLine={false} width={44}
                  tickFormatter={compactUSD} />
                {/* The average spans only the months it averages. */}
                {avg > 0 && (
                  <ReferenceLine stroke="var(--text-tertiary)" strokeWidth={1.5} strokeDasharray="4 3" ifOverflow="extendDomain"
                    segment={[{ x: inRangeBars[0].period, y: avg }, { x: inRangeBars[inRangeBars.length - 1].period, y: avg }]} />
                )}
                <Bar dataKey="value" radius={[4, 4, 0, 0]} maxBarSize={40} isAnimationActive={false}>
                  {bars.map((b, i) => (
                    <Cell key={b.period}
                      fill={b.inRange || i === selected ? "var(--chart-selected)" : "var(--chart-bar)"}
                      fillOpacity={i === selected ? 1 : b.inRange ? (selected == null ? 0.75 : 0.45) : 1} />
                  ))}
                  {showLabels && <LabelList dataKey="value" position="top" formatter={barValueLabel} fontSize={10} fill="var(--text-secondary)" />}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>

          {/* Selected-month readout -- persistent, replaces a floating tooltip. */}
          {sel ? (
            <div className="flex items-center justify-between gap-3 rounded-lg border border-border px-4 py-2.5 text-sm">
              <span className="text-muted-foreground">{monthLabel(sel.period)}</span>
              <span className="flex items-center gap-3">
                <span className="font-semibold tabular-nums">{USD.format(sel.value)}</span>
                {selVsAvg != null && (
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {selVsAvg === 0 ? "at avg" : `${selVsAvg > 0 ? "+" : "−"}${Math.abs(selVsAvg)}% vs avg`}
                  </span>
                )}
                <button type="button" onClick={() => setSelected(null)} aria-label="Clear selected month"
                  className="flex h-6 w-6 items-center justify-center rounded-full text-muted-foreground hover:bg-secondary hover:text-foreground">
                  <X className="h-3.5 w-3.5" />
                </button>
              </span>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">Tap a bar to inspect that month.</p>
          )}
        </>
      )}
    </div>
  );
}

// ─── Income vs Spend vs Savings ──────────────────────────────────────────────

interface ISSRow { period: string; income: number; spend: number; savings: number }

// A thin full-width comparison track for income and spending.
function CompareBar({ label, amount, fraction, color, rightAlign = false }: {
  label: string; amount: string; fraction: number; color: string; rightAlign?: boolean;
}) {
  const pct = Math.max(0, Math.min(100, fraction * 100));
  return (
    <div>
      <div className="flex items-baseline justify-between">
        <span className="text-sm">{label}</span>
        <span className="text-sm font-medium tabular-nums">{amount}</span>
      </div>
      <div className={cn("mt-2 flex h-1.5 w-full overflow-hidden rounded-full bg-secondary", rightAlign && "justify-end")}>
        <div className="h-full rounded-full" style={{ width: `${pct}%`, background: color }} />
      </div>
    </div>
  );
}

function LegendRow({ color, label, value, bar = false }: { color: string; label: string; value: string; bar?: boolean }) {
  return (
    <div className="flex items-center gap-2">
      {bar
        ? <span className="h-3 w-2.5 rounded-sm" style={{ background: color }} />
        : <span className="h-0.5 w-4 rounded" style={{ background: color }} />}
      <span className="text-muted-foreground">{label}</span>
      <span className="font-medium tabular-nums" style={{ color }}>{value}</span>
    </div>
  );
}

const NET_TEAL = "#3E8E86";

// The Net-income trend: Income/Spending lines on top, Net-income bars + EMA below,
// with ITS OWN period control (6m/1y/3y/All time), independent of the report
// period -- it always runs through the current month, so picking "Last year"
// above never drops the latest buckets from the trend.
function NetIncomeTrend({ accountIds }: { accountIds: Set<number> }) {
  const [tp, setTp] = useState<"6m" | "1y" | "3y" | "all">("6m");
  const [showLabels, setShowLabels] = useChartLabels();
  const end = ym(new Date());
  const [data, setData] = useState<ISSRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const tStart = tp === "all" ? "2000-01" : shiftYm(end, tp === "6m" ? -5 : tp === "1y" ? -11 : -35);
  // Long ranges group per YEAR -- monthly points (36+) are unreadable.
  const groupBy = tp === "3y" || tp === "all" ? "year" : "month";

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    void fetchJson<unknown>(`/api/reports/income-spend-savings${qs({ start: tStart, end, account_ids: [...accountIds].join(","), group_by: groupBy })}`, controller.signal)
      .then((d) => {
        if (!Array.isArray(d)) throw new Error("Invalid report response");
        setData(d);
      })
      .catch(() => { if (!controller.signal.aborted) setError("Couldn't load the net income trend."); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [tStart, end, groupBy, accountIds]);

  // Yearly buckets fold the running month into the current year; say so.
  const rows = data.map(d => ({ label: groupBy === "year" && d.period === end.slice(0, 4) ? `${d.period} YTD` : formatPeriod(d.period), income: Math.round(d.income), spend: Math.round(d.spend), net: Math.round(d.income - d.spend) }));
  let emaAcc = 0;
  const chart = rows.map((r, i) => { emaAcc = i === 0 ? r.net : 0.5 * r.net + 0.5 * emaAcc; return { ...r, ema: Math.round(emaAcc) }; });
  const last = chart[chart.length - 1];
  const lastLabel = last?.label;
  const trend = last && chart.length >= 2 ? netIncomeTrend(chart[0].net, last.net) : null;
  const improving = trend?.direction === "up";
  const TrendIcon = improving ? TrendingUp : TrendingDown;

  return (
    <div className="space-y-4 border-t border-border pt-5">
      <h2 className="text-base font-semibold">Net income trend</h2>
      {error ? (
        <ReportLoadError message={error} />
      ) : loading ? (
        <div className="h-72 animate-pulse rounded-lg bg-secondary" />
      ) : chart.length < 2 || !last ? (
        <div className="rounded-lg border border-border p-8 text-center text-sm text-muted-foreground">Not enough data for a trend.</div>
      ) : (
        <>
          <div className="flex items-center gap-3 rounded-xl border border-border p-4">
            <span className={cn("flex h-9 w-9 shrink-0 items-center justify-center rounded-full", improving ? "bg-surface-tint-income" : "bg-secondary")}>
              <TrendIcon className={cn("h-5 w-5", improving ? "text-income" : "text-negative")} />
            </span>
            <p className="text-sm">{trend?.message}</p>
          </div>

          {/* Top panel: Income + Spending lines */}
          <ResponsiveContainer width="100%" height={170}>
            <LineChart data={chart} margin={{ top: 24, right: showLabels ? 56 : 8, left: 0, bottom: 0 }}>
              <CartesianGrid horizontal={false} vertical stroke="var(--border-subtle)" />
              <XAxis dataKey="label" tick={{ fontSize: 12, fill: "var(--text-secondary)" }} axisLine={false} tickLine={false} interval="preserveStartEnd" />
              <YAxis hide domain={[0, "dataMax"]} />
              <ReferenceLine y={0} stroke="var(--text-secondary)" strokeWidth={2} />
              <ReferenceLine x={lastLabel} stroke="var(--text-tertiary)" strokeDasharray="3 3" />
              <Tooltip formatter={(v, n) => [USD.format(Number(v)), String(n)]} contentStyle={TOOLTIP_STYLE} />
              <Line dataKey="income" name="Income" stroke="var(--color-income)" strokeWidth={2.5} dot={false} isAnimationActive={false} />
              <Line dataKey="spend" name="Spending" stroke="var(--color-neutral-bar)" strokeWidth={2.5} dot={false} isAnimationActive={false} />
              <ReferenceDot x={lastLabel} y={last.income} r={4} fill="var(--color-income)" stroke="none" label={showLabels ? { value: USD.format(last.income), position: "right", fill: "var(--color-income)", fontSize: 12, fontWeight: 600 } : undefined} />
              <ReferenceDot x={lastLabel} y={last.spend} r={4} fill="var(--color-neutral-bar)" stroke="none" label={showLabels ? { value: USD.format(last.spend), position: "right", fill: "var(--text-primary)", fontSize: 12, fontWeight: 600 } : undefined} />
            </LineChart>
          </ResponsiveContainer>

          {/* Bottom panel: Net-income bars (teal/orange) + EMA line */}
          <ResponsiveContainer width="100%" height={140}>
            <ComposedChart data={chart} margin={{ top: 24, right: showLabels ? 56 : 8, left: 0, bottom: 0 }}>
              <XAxis dataKey="label" hide />
              <YAxis hide domain={[(min: number) => Math.min(0, min), (max: number) => Math.max(0, max)]} />
              <ReferenceLine y={0} stroke="var(--text-secondary)" strokeWidth={2} />
              <ReferenceLine x={lastLabel} stroke="var(--text-tertiary)" strokeDasharray="3 3" />
              <Tooltip formatter={(v, n) => [USD.format(Number(v)), String(n)]} contentStyle={TOOLTIP_STYLE} />
              <Bar dataKey="net" name="Net income" maxBarSize={26} isAnimationActive={false}>
                {chart.map((d, i) => <Cell key={i} fill={d.net >= 0 ? NET_TEAL : "var(--color-negative)"} />)}
              </Bar>
              <Line dataKey="ema" name="Trend (EMA)" stroke="var(--color-confirm)" strokeWidth={2} dot={false} isAnimationActive={false} />
              <ReferenceDot x={lastLabel} y={last.net} r={4} fill={last.net >= 0 ? NET_TEAL : "var(--color-negative)"} stroke="none" label={showLabels ? { value: USD.format(last.net), position: "top", fill: last.net >= 0 ? NET_TEAL : "var(--color-negative)", fontSize: 12, fontWeight: 600 } : undefined} />
            </ComposedChart>
          </ResponsiveContainer>

          {/* The trend's own period control + labels toggle */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <div className="flex gap-1">
              {(["6m", "1y", "3y", "all"] as const).map(v => (
                <button key={v} onClick={() => setTp(v)}
                  className={cn("rounded-full px-3 py-1 transition-colors", tp === v ? "bg-secondary font-medium text-foreground" : "text-muted-foreground hover:text-foreground")}>
                  {v === "all" ? "All time" : v}
                </button>
              ))}
            </div>
            <LabelsToggle show={showLabels} onChange={setShowLabels} />
          </div>
          <p className="text-xs text-muted-foreground">Includes {monthLabel(end)} so far.</p>

          {/* Legend (4 series) */}
          <div className="space-y-1.5 text-sm">
            <LegendRow color="var(--color-income)" label="Income" value={USD.format(last.income)} />
            <LegendRow color="var(--color-neutral-bar)" label="Spending" value={USD.format(last.spend)} />
            <LegendRow color="var(--color-confirm)" label="Trend (EMA)" value={USD.format(last.ema)} />
            <LegendRow color={NET_TEAL} label="Net income" value={USD.format(last.net)} bar />
          </div>
        </>
      )}
    </div>
  );
}

function IncomeSpendSavings({ start, end, accountIds, rangeLabel }: {
  start: string; end: string; accountIds: Set<number>; rangeLabel: string;
}) {
  const [data, setData] = useState<ISSRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    void fetchJson<unknown>(`/api/reports/income-spend-savings${qs({ start, end, account_ids: [...accountIds].join(",") })}`, controller.signal)
      .then((d) => {
        if (!Array.isArray(d)) throw new Error("Invalid report response");
        setData(d);
      })
      .catch(() => { if (!controller.signal.aborted) setError("Couldn't load income and spending."); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [start, end, accountIds]);

  const totals = data.reduce((a, d) => ({ income: a.income + d.income, spend: a.spend + d.spend }), { income: 0, spend: 0 });
  const net = totals.income - totals.spend;
  const sharePct = totals.income > 0 ? Math.round((totals.spend / totals.income) * 100) : 0;
  const cmpMax = Math.max(totals.income, totals.spend, Math.abs(net), 1);

  if (error) return <ReportLoadError message={error} />;

  return (
    <div className="space-y-6">
      {/* Share of spending + comparison bars (report period) */}
      {!loading && (
        <div className="space-y-4">
          <div>
            <p className="text-sm text-muted-foreground">Share of spending</p>
            <p className="text-3xl font-bold leading-tight tabular-nums">{totals.income > 0 ? `${sharePct}%` : "--"}</p>
            <p className="text-sm text-muted-foreground">{rangeLabel}</p>
          </div>
          <div className="space-y-3">
            <CompareBar label="Income" amount={USD.format(totals.income)} fraction={totals.income / cmpMax} color="var(--color-income)" />
            <CompareBar label="Spending" amount={USD.format(totals.spend)} fraction={totals.spend / cmpMax} color="var(--color-neutral-bar)" />
            <CompareBar label="Net income" amount={`${net < 0 ? "−" : ""}${USD.format(Math.abs(net))}`} fraction={Math.abs(net) / cmpMax} color={net < 0 ? "var(--color-negative)" : "var(--color-income)"} rightAlign />
          </div>
        </div>
      )}

      <NetIncomeTrend accountIds={accountIds} />
    </div>
  );
}

// ─── Period comparison ───────────────────────────────────────────────────────

interface DaySpend { date: string; total_usd: number }

// Cumulative running spend, indexed by day-offset from the period start.
function cumulativeByDay(rows: DaySpend[], startDate: string): number[] {
  const start0 = new Date(startDate).getTime();
  const byDay = new Map<number, number>();
  for (const r of rows) {
    const day = Math.round((new Date(r.date).getTime() - start0) / 86400000);
    if (day >= 0) byDay.set(day, (byDay.get(day) ?? 0) + r.total_usd);
  }
  const maxDay = byDay.size ? Math.max(...byDay.keys()) : -1;
  const out: number[] = [];
  let acc = 0;
  for (let i = 0; i <= maxDay; i++) { acc += byDay.get(i) ?? 0; out.push(acc); }
  return out;
}

function PeriodComparison({ start, end, accountIds, categories }: {
  start: string; end: string; accountIds: Set<number>; categories: Category[];
}) {
  const [curr, setCurr] = useState<DaySpend[]>([]);
  const [prev, setPrev] = useState<DaySpend[]>([]);
  const [currCats, setCurrCats] = useState<SpendRow[]>([]);
  const [prevCats, setPrevCats] = useState<SpendRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const span = monthSpan(start, end);
  const prevEnd = shiftYm(start, -1);
  const prevStart = shiftYm(prevEnd, -(span - 1));
  const currStartDate = firstDay(start), currEndDate = lastDay(end);
  const prevStartDate = firstDay(prevStart), prevEndDate = lastDay(prevEnd);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    const acc = [...accountIds].join(",");
    Promise.all([
      fetchJson<unknown>(`/api/reports/spend-by-day${qs({ start: currStartDate, end: currEndDate, account_ids: acc })}`, controller.signal),
      fetchJson<unknown>(`/api/reports/spend-by-day${qs({ start: prevStartDate, end: prevEndDate, account_ids: acc })}`, controller.signal),
      fetchJson<unknown>(`/api/reports/spend-by-category${qs({ start, end, account_ids: acc })}`, controller.signal),
      fetchJson<unknown>(`/api/reports/spend-by-category${qs({ start: prevStart, end: prevEnd, account_ids: acc })}`, controller.signal),
    ]).then(([c, p, cc, pc]) => {
      if (![c, p, cc, pc].every(Array.isArray)) throw new Error("Invalid report response");
      setCurr(Array.isArray(c) ? c : []); setPrev(Array.isArray(p) ? p : []);
      setCurrCats(Array.isArray(cc) ? cc : []); setPrevCats(Array.isArray(pc) ? pc : []);
    }).catch(() => {
      if (!controller.signal.aborted) setError("Couldn't load the period comparison.");
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [currStartDate, currEndDate, prevStartDate, prevEndDate, start, end, prevStart, prevEnd, accountIds]);

  const currCum = cumulativeByDay(curr, currStartDate);
  const prevCum = cumulativeByDay(prev, prevStartDate);
  const maxLen = Math.max(currCum.length, prevCum.length);
  const chartData = Array.from({ length: maxLen }, (_, i) => ({
    day: i + 1,
    current: i < currCum.length ? currCum[i] : null,
    comparison: i < prevCum.length ? prevCum[i] : null,
  }));
  const currTotal = currCum.length ? currCum[currCum.length - 1] : 0;
  const prevTotal = prevCum.length ? prevCum[prevCum.length - 1] : 0;
  const diff = currTotal - prevTotal;
  const diffPct = prevTotal > 0 ? Math.round((diff / prevTotal) * 1000) / 10 : 0;
  const higher = diff > 0;

  // Per-category change vs the previous period, split into Decreased / Increased /
  // Not changed. Union both periods' categories so a category that dropped to $0
  // still shows up as a decrease.
  const currTree = buildCategoryTree(currCats, categories);
  const prevTree = buildCategoryTree(prevCats, categories);
  const currById = new Map(currTree.map(n => [n.id, n]));
  const prevTotalById = new Map(prevTree.map(n => [n.id, n.total]));
  const allCatIds = Array.from(new Set<number | null>([...currById.keys(), ...prevTotalById.keys()]));
  const CHANGE_EPS = 0.005;
  const changes = allCatIds.map((id, i) => {
    const node = currById.get(id);
    const cur = node?.total ?? 0;
    const prev = prevTotalById.get(id) ?? 0;
    const delta = cur - prev;
    const pct = prev > 0 ? Math.round((delta / prev) * 100) : (cur > 0 ? 100 : 0);
    const name = node?.name ?? prevTree.find(n => n.id === id)?.name ?? "Uncategorized";
    return { id, name, color: categoryColor(i), cur, delta, pct };
  });
  const decreased = changes.filter(c => c.delta < -CHANGE_EPS).sort((a, b) => a.delta - b.delta);
  const increased = changes.filter(c => c.delta > CHANGE_EPS).sort((a, b) => b.delta - a.delta);
  const notChanged = changes.filter(c => Math.abs(c.delta) <= CHANGE_EPS && c.cur > 0);
  const anyChange = decreased.length + increased.length + notChanged.length > 0;

  type Change = (typeof changes)[number];
  const renderGroup = (title: string, items: Change[], dir: "up" | "down" | "flat") => {
    if (items.length === 0) return null;
    return (
      <div className="space-y-1">
        <p className="text-sm text-muted-foreground">{title}</p>
        <div className="divide-y divide-border">
          {items.map(({ id, name, color, cur, delta, pct }) => (
            <div key={String(id)} className="flex items-center gap-3 py-3">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-secondary">
                <span className="h-3 w-3 rounded-full" style={{ background: color }} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-medium">{name}</div>
                <div className="text-xs tabular-nums text-muted-foreground">{USD.format(cur)}</div>
              </div>
              <div className="text-right">
                <div className={cn("text-sm font-semibold tabular-nums",
                  dir === "up" ? "text-negative" : dir === "down" ? "text-income" : "text-muted-foreground")}>
                  {dir === "flat" ? USD.format(0) : `${delta > 0 ? "+" : "−"}${USD.format(Math.abs(delta))}`}
                </div>
                <div className="text-xs tabular-nums text-muted-foreground">
                  {dir === "flat" ? "0%" : `${delta > 0 ? "↑" : "↓"}${Math.abs(pct)}%`}
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  };

  if (error) return <ReportLoadError message={error} />;

  return (
    <div className="space-y-5">
      {/* Two period totals */}
      <div className="flex flex-wrap gap-x-10 gap-y-2">
        <div>
          <div className="flex items-center gap-2">
            <span className="h-2.5 w-2.5 rounded-full bg-foreground" />
            <span className="text-sm text-muted-foreground">{rangeLabel(start, end)}</span>
          </div>
          {loading
            ? <Skeleton className="h-7 w-28" />
            : <p className="text-2xl font-bold tabular-nums">{USD.format(currTotal)}</p>}
        </div>
        <div>
          <div className="flex items-center gap-2">
            <span className="h-2.5 w-2.5 rounded-full" style={{ background: "var(--text-tertiary)" }} />
            <span className="text-sm text-muted-foreground">{rangeLabel(prevStart, prevEnd)}</span>
          </div>
          {loading
            ? <Skeleton className="h-7 w-28" />
            : <p className="text-2xl font-bold tabular-nums text-muted-foreground">{USD.format(prevTotal)}</p>}
        </div>
      </div>

      {loading ? (
        <div className="h-60 animate-pulse rounded-lg bg-secondary" />
      ) : maxLen < 2 ? (
        <div className="rounded-lg border border-border p-8 text-center text-sm text-muted-foreground">Not enough data to compare.</div>
      ) : (
        <>
          <ResponsiveContainer width="100%" height={240}>
            <LineChart data={chartData} margin={{ top: 20, right: 56, left: 0, bottom: 0 }}>
              <XAxis dataKey="day" hide />
              <YAxis hide domain={[0, "dataMax"]} />
              <ReferenceLine x={currCum.length} stroke="var(--text-tertiary)" strokeDasharray="3 3" />
              <Tooltip formatter={(v, n) => [USD.format(Number(v)), String(n)]} labelFormatter={(d) => `Day ${d}`} contentStyle={TOOLTIP_STYLE} />
              <Line dataKey="comparison" name="Previous" stroke="var(--text-tertiary)" strokeWidth={2} dot={false} connectNulls isAnimationActive={false} />
              <Line dataKey="current" name="Current" stroke="var(--color-foreground)" strokeWidth={2.5} dot={false} connectNulls isAnimationActive={false} />
              <ReferenceDot x={currCum.length} y={currTotal} r={4} fill="var(--text-primary)" stroke="none"
                label={{ value: USD.format(currTotal), position: "right", fill: "var(--text-primary)", fontSize: 12, fontWeight: 600 }} />
            </LineChart>
          </ResponsiveContainer>

          {/* Insight card */}
          <div className="flex items-center gap-3 rounded-xl border border-border p-4">
            <span className={cn("flex h-9 w-9 shrink-0 items-center justify-center rounded-full", higher ? "bg-secondary" : "bg-surface-tint-income")}>
              <TrendingUp className={cn("h-5 w-5", higher ? "text-negative" : "text-income", !higher && "-scale-y-100")} />
            </span>
            <p className="text-sm">
              {prevTotal > 0
                ? `Total spend this period is ${higher ? "higher" : "lower"} by ${USD.format(Math.abs(diff))} (${Math.abs(diffPct)}%).`
                : "No spending in the previous period to compare against."}
            </p>
          </div>

          {/* Spending by category -- Decreased / Increased / Not changed */}
          {anyChange && (
            <div className="space-y-4 border-t border-border pt-4">
              <h3 className="text-base font-semibold">Spending by category</h3>
              {/* Capped so each change stays near its category on a wide window. */}
              <div className="max-w-5xl space-y-4">
                {renderGroup("Decreased ↓", decreased, "down")}
                {renderGroup("Increased ↑", increased, "up")}
                {renderGroup("Not changed", notChanged, "flat")}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

// ─── Reports page ─────────────────────────────────────────────────────────────

// Remember the last-opened report + period across sessions so returning users
// land where they left off (validated against the current options on load).
const REPORTS_VIEW_KEY = "balance-reports-view";
const REPORTS_PERIOD_KEY = "balance-reports-period";

function loadReportsView(): ReportId {
  try {
    const v = localStorage.getItem(REPORTS_VIEW_KEY);
    if (v && REPORTS.some((r) => r.id === v)) return v as ReportId;
  } catch { /* storage unavailable */ }
  return "spend-by-category";
}

function loadReportsPeriod(view: ReportId): Period {
  try {
    const p = localStorage.getItem(REPORTS_PERIOD_KEY);
    if (p && PERIOD_OPTIONS[view].includes(p as Period)) return p as Period;
  } catch { /* storage unavailable */ }
  return "this-month";
}

// Which filters each report honours. Accounts apply to every ledger report;
// Spend Over Time also slices by category, and both spend reports by label.
const FILTERS: Record<ReportId, { accounts: boolean; categories: boolean; tags: boolean }> = {
  "spend-by-category":    { accounts: true,  categories: false, tags: true },
  "spend-over-time":      { accounts: true,  categories: true,  tags: true },
  "income-spend-savings": { accounts: true,  categories: false, tags: false },
  "period-comparison":    { accounts: true,  categories: false, tags: false },
  "subscriptions":        { accounts: false, categories: false, tags: false },
};

const EMPTY_FILTERS: ReportFilterState = { accountIds: new Set(), categoryIds: new Set(), tagIds: new Set() };

export default function Reports() {
  const t = useT();
  const [accounts, setAccounts]     = useState<Account[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [tags, setTags]             = useState<ReportTag[]>([]);
  const [view, setView] = useState<ReportId>(loadReportsView);
  const [filters, setFilters] = useState<ReportFilterState>(EMPTY_FILTERS);
  const [period, setPeriod] = useState<Period>(() => loadReportsPeriod(view));
  const initial = period === "custom" ? periodToRange("this-month") : periodToRange(period);
  const [start, setStart] = useState(initial.start);
  const [end,   setEnd]   = useState(initial.end);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Phone layout (below 768px): the list of reports is the landing page and
  // opening one replaces it; the back arrow returns to the list.
  const isPhone = usePhoneLayout();
  const [phoneOpen, setPhoneOpen] = useState(false);

  function handlePeriodChange(p: Exclude<Period, "custom">) {
    setPeriod(p);
    const r = periodToRange(p);
    setStart(r.start);
    setEnd(r.end);
  }

  function openReport(id: ReportId) {
    if (!PERIOD_OPTIONS[id].includes(period)) handlePeriodChange("this-month");
    setView(id);
    setPhoneOpen(true);
  }

  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([
      fetchJson<unknown>("/api/accounts", controller.signal),
      fetchJson<unknown>("/api/categories", controller.signal),
      fetchJson<unknown>("/api/tags", controller.signal),
    ]).then(([accountRows, categoryRows, tagRows]) => {
      if (!Array.isArray(accountRows) || !Array.isArray(categoryRows) || !Array.isArray(tagRows)) throw new Error("Invalid filter response");
      setAccounts(accountRows);
      setCategories(categoryRows);
      setTags(tagRows);
      setLoadError(null);
    }).catch(() => {
      if (!controller.signal.aborted) setLoadError("Couldn't load report filters.");
    });
    markReportViewed(); // completes step 3 of the first-run checklist
    return () => controller.abort();
  }, []);

  useEffect(() => { try { localStorage.setItem(REPORTS_VIEW_KEY, view); } catch { /* ignore */ } }, [view]);
  useEffect(() => { try { localStorage.setItem(REPORTS_PERIOD_KEY, period); } catch { /* ignore */ } }, [period]);

  const label = rangeLabel(start, end);

  // Two-pane from 1024px: a persistent report-type list (left rail) and the
  // selected report's detail (right); 768-1023px a strip of report tabs above
  // the detail. Below 768px it drills in -- the list is the landing page, and
  // opening a report replaces it (back arrow returns).
  const current = REPORTS.find(r => r.id === view)!;
  const dims = FILTERS[view];

  if (isPhone && !phoneOpen) {
    return (
      <PageContainer className="py-4">
        <h1 className="mb-3 text-lg font-semibold tracking-tight">{t("nav.reports")}</h1>
        <nav aria-label="Reports" className="divide-y divide-border overflow-hidden rounded-lg border border-border">
          {REPORTS.map(({ id, icon: Icon }) => (
            <button key={id} type="button" onClick={() => openReport(id)}
              className="flex min-h-[48px] w-full items-center gap-3 px-4 py-3 text-left text-sm active:bg-muted">
              <Icon className="h-4 w-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">{t(`reports.${id}`)}</span>
              <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
            </button>
          ))}
        </nav>
      </PageContainer>
    );
  }

  return (
    <PageContainer className="py-4 lg:py-6">
      <div className="lg:grid lg:grid-cols-[210px_minmax(0,1fr)] lg:gap-8">
      {/* Report switcher: a strip of tabs below 1024px (wrapping rather than
          cutting a tab off), a persistent left rail from 1024px; on a phone
          the list page above replaces it. */}
      {isPhone ? (
        <button type="button" onClick={() => setPhoneOpen(false)}
          className="-ml-1 mb-3 flex items-center gap-1 rounded-md px-1 py-1 text-sm text-muted-foreground hover:text-foreground">
          <ChevronLeft className="h-4 w-4" /> {t("nav.reports")}
        </button>
      ) : (
      <nav aria-label="Reports" className="mb-4 flex flex-wrap items-center gap-x-1 border-b border-border lg:mb-0 lg:flex-col lg:flex-nowrap lg:items-stretch lg:gap-0.5 lg:border-b-0 lg:border-r lg:pr-4">
        {REPORTS.map(({ id, icon: Icon }) => {
          const active = id === view;
          return (
            <button
              key={id}
              onClick={() => openReport(id)}
              aria-current={active ? "page" : undefined}
              className={cn(
                "flex shrink-0 items-center gap-2 border-b-2 px-3 py-2.5 text-sm transition-colors lg:w-full lg:rounded-md lg:border-b-0 lg:border-l-2 lg:py-2",
                active
                  ? "border-primary font-medium text-primary lg:bg-secondary/60"
                  : "border-transparent text-muted-foreground hover:text-foreground lg:hover:bg-secondary/40",
              )}
            >
              <Icon className="h-4 w-4 shrink-0" />
              {t(`reports.${id}`)}
            </button>
          );
        })}
      </nav>
      )}

      {/* Selected report */}
      <div className="min-w-0 space-y-4">
        {loadError && <ReportLoadError message={loadError} />}
        {/* Title + the Labels / Categories / Accounts filter pop-ups on one row;
            on a narrow window the buttons wrap under the title rather than
            truncating it. */}
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-2">
          <h1 className="text-lg font-semibold tracking-tight">{t(`reports.${current.id}`)}</h1>
          {/* Labels / Categories / Accounts filter pop-ups, on the title row. */}
          <ReportFilterBar accounts={accounts} categories={categories} tags={tags}
            showAccounts={dims.accounts} showCategories={dims.categories} showTags={dims.tags}
            value={filters} onChange={setFilters} />
        </div>

        {/* Period chips (set varies per report). They wrap onto a second line in
            a narrow window rather than scrolling sideways out of view. */}
        {PERIOD_OPTIONS[view].length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          {PERIOD_OPTIONS[view].map(p => (
            <button key={p}
              onClick={() => (p === "custom" ? setPeriod("custom") : handlePeriodChange(p as Exclude<Period, "custom">))}
              className={cn("shrink-0 rounded-full border px-3 py-1.5 text-sm transition-colors",
                period === p ? "border-primary bg-primary text-primary-foreground" : "border-border text-muted-foreground hover:text-foreground")}>
              {t(`period.${p}`)}
            </button>
          ))}
          {period === "custom" && (
            <MonthYearPicker value={start} onChange={v => { setStart(v); setEnd(v); }} />
          )}
        </div>
        )}

        {/* Report content */}
        {view === "spend-by-category" && <SpendByCategory start={start} end={end} accountIds={filters.accountIds} tagIds={filters.tagIds} rangeLabel={label} categories={categories}
          filterSummary={<ReportFilterSummary accounts={accounts} categories={categories} tags={tags} showCategories={false} showTags value={filters} stacked />} />}
        {view === "spend-over-time" && <SpendOverTime start={start} end={end} accountIds={filters.accountIds} categoryIds={filters.categoryIds} tagIds={filters.tagIds}
          filterSummary={<ReportFilterSummary accounts={accounts} categories={categories} tags={tags} showCategories showTags value={filters} />} />}
        {view === "income-spend-savings" && <IncomeSpendSavings start={start} end={end} accountIds={filters.accountIds} rangeLabel={label} />}
        {view === "period-comparison" && <PeriodComparison start={start} end={end} accountIds={filters.accountIds} categories={categories} />}
        {view === "subscriptions" && <SubscriptionsReport />}
      </div>
      </div>
    </PageContainer>
  );
}
