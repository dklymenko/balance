import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ShoppingBag } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import AmazonMatchList, { type AmazonMatchRow } from "@/components/AmazonMatchList";
import { categoryMatchesType, type Category } from "@/components/TransactionForm";
import { getDesktopBridge, scrapeWindowFor } from "@/lib/desktopBridge";

// Amazon order matching for charges that arrived from the bank (through
// Balance Cloud sync) still carrying the raw card descriptor, e.g.
// "AMAZON MKTPL*2K4LN". Detection is a read-only local query; the Amazon
// window opens only when the user clicks "Match now". Confirmed matches
// replace the description (and set the category the user picked in review)
// through the normal transaction update, which a Cloud-enrolled profile
// pushes to Balance Cloud like any other edit.

export interface AmazonCandidate {
  id: number;
  account_id: number;
  category_id: number | null;
  date: string;
  description: string;
  amount_fx: number;
  exchange_rate: number;
  type: "debit" | "credit";
  exclude_from_reports: boolean;
}

interface CandidatesResponse {
  account_id: number | null;
  candidates: AmazonCandidate[];
}

interface MatchResult {
  _id: string | null;
  summary: string;
  items: string[];
}

// How often the banner checks whether a Cloud sync pulled new rows, and how
// long it waits after a sync before re-running detection.
export const SYNC_POLL_MS = 30_000;
export const SYNC_DEBOUNCE_MS = 2_000;

async function markTried(ids: number[]): Promise<void> {
  if (ids.length === 0) return;
  await fetch("/api/imports/amazon-candidates/tried", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids }),
  });
}

// Merchant-memory suggestion for each item summary; best-effort, null on any
// failure. The endpoint returns one suggestion per description (no
// alternatives), so the review step pre-selects it rather than offering chips.
async function suggestCategoriesFor(descriptions: string[]): Promise<(number | null)[]> {
  const none = descriptions.map(() => null);
  if (descriptions.length === 0) return none;
  try {
    const res = await fetch("/api/transactions/suggest-categories", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ descriptions }),
    });
    if (!res.ok) return none;
    const d = await res.json() as { suggestions?: (number | null)[] };
    return Array.isArray(d?.suggestions) ? d.suggestions : none;
  } catch {
    return none;
  }
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

interface BannerProps {
  // Called after descriptions were updated so the ledger reloads.
  onUpdated: () => void;
  // Categories offered in the review step.
  categories?: Category[];
}

export default function AmazonImportBanner({ onUpdated, categories = [] }: BannerProps) {
  const desktop = getDesktopBridge();
  const [data, setData] = useState<CandidatesResponse | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const dialogOpenRef = useRef(false);
  useEffect(() => { dialogOpenRef.current = dialogOpen; }, [dialogOpen]);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/imports/amazon-candidates");
      if (!res.ok) return;
      const body = await res.json() as CandidatesResponse;
      if (!Array.isArray(body?.candidates)) return;
      setData(body);
      setDismissed(false);
    } catch {
      // Detection is a convenience; a failure just means no banner.
    }
  }, []);

  useEffect(() => {
    if (!desktop) return;
    void load();
  }, [desktop, load]);

  // Re-run detection after each completed Cloud sync (new bank-imported rows
  // arrive through the pull), debounced so a burst of syncs triggers one query.
  useEffect(() => {
    const cloud = desktop?.cloud;
    if (!cloud) return;
    let lastSyncAt: string | null | undefined;
    let debounce: ReturnType<typeof setTimeout> | null = null;
    let active = true;
    const poll = async () => {
      try {
        const status = await cloud.status();
        if (!active || status.mode !== "cloud") return;
        if (lastSyncAt !== undefined && status.lastSyncAt !== lastSyncAt) {
          if (debounce) clearTimeout(debounce);
          debounce = setTimeout(() => { if (!dialogOpenRef.current) void load(); }, SYNC_DEBOUNCE_MS);
        }
        lastSyncAt = status.lastSyncAt;
      } catch {
        // Status unavailable; try again on the next tick.
      }
    };
    void poll();
    const interval = setInterval(() => void poll(), SYNC_POLL_MS);
    return () => {
      active = false;
      clearInterval(interval);
      if (debounce) clearTimeout(debounce);
    };
  }, [desktop, load]);

  if (!desktop || !data || data.candidates.length === 0) {
    return null;
  }

  const count = data.candidates.length;
  const needsAccount = data.account_id === null;

  async function notNow() {
    setDismissed(true);
    try { await markTried(data!.candidates.map(c => c.id)); } catch { /* shown again next time */ }
  }

  return (
    <>
      {!dismissed && (
        <div role="status" className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-200">
          <span className="flex items-center gap-2">
            <ShoppingBag className="h-4 w-4 shrink-0" aria-hidden />
            {needsAccount
              ? `${plural(count, "Amazon charge")} could be matched to your orders. Choose the account you use on Amazon first.`
              : `${plural(count, "Amazon charge")} can be matched to your orders`}
          </span>
          <span className="flex items-center gap-2">
            {needsAccount ? (
              <Button asChild size="sm">
                <Link to="/settings/household#amazon-account">Choose Amazon account</Link>
              </Button>
            ) : (
              <Button size="sm" onClick={() => { setDismissed(true); setDialogOpen(true); }}>Match now</Button>
            )}
            <Button size="sm" variant="ghost" onClick={() => void notNow()}>Not now</Button>
          </span>
        </div>
      )}
      {dialogOpen && (
        <AmazonImportMatchDialog
          candidates={data.candidates}
          categories={categories}
          onClose={(updated) => {
            setDialogOpen(false);
            void load();
            if (updated) onUpdated();
          }}
        />
      )}
    </>
  );
}

interface DialogProps {
  candidates: AmazonCandidate[];
  categories?: Category[];
  onClose: (updated: boolean) => void;
}

// Runs the scrape + match as soon as it opens (it only opens from the
// "Match now" click), then lets the user confirm which charges to update and
// pick each one's category, pre-selected from the item summary.
export function AmazonImportMatchDialog({ candidates, categories = [], onClose }: DialogProps) {
  const [matching, setMatching] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<AmazonMatchRow[] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [scraped, setScraped] = useState(0);
  // Picked category per row id; null/absent = leave the current category.
  const [chosen, setChosen] = useState<Record<string, number | null>>({});
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void (async () => {
      try {
        const bridge = getDesktopBridge();
        if (!bridge) throw new Error("Amazon matching needs the Balance Desktop app.");
        const orders = await bridge.scrapeAmazon(scrapeWindowFor(candidates.map(c => c.date))!);
        const rows = candidates.map(c => ({
          _id: String(c.id),
          date: c.date,
          amount: c.amount_fx.toFixed(2),
          description: c.description,
          type: c.type,
        }));
        const res = await fetch("/api/imports/amazon-match", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ rows, orders }),
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({})) as { error?: string };
          throw new Error(err.error ?? res.statusText);
        }
        const json = await res.json() as { matches: MatchResult[]; scraped_orders: number };
        const byId = new Map(json.matches.filter(m => m._id).map(m => [m._id as string, m]));
        const preview = candidates.map(c => {
          const m = byId.get(String(c.id));
          return {
            id: String(c.id), date: c.date, amount: c.amount_fx, type: c.type,
            matched: !!m, summary: m?.summary ?? "", items: m?.items ?? [],
          };
        });
        // Suggest from the new description (the item summary), not the raw
        // descriptor; only categories valid for the charge's type count.
        const toSuggest = preview.filter(r => r.summary);
        const suggestions = await suggestCategoriesFor(toSuggest.map(r => r.summary));
        const nextChosen: Record<string, number | null> = {};
        toSuggest.forEach((r, i) => {
          const id = suggestions[i];
          const cat = categories.find(x => x.id === id);
          if (!cat || !categoryMatchesType(cat, r.type)) return;
          nextChosen[r.id] = cat.id;
        });
        setChosen(nextChosen);
        setResults(preview);
        setSelected(new Set(preview.filter(r => r.summary).map(r => r.id)));
        setScraped(json.scraped_orders);
        // Every charge in this run has now been tried: matched ones are
        // confirmed (or deliberately left) here, unmatched ones stay as is.
        await markTried(candidates.map(c => c.id)).catch(() => {});
      } catch (e) {
        setError(`Error: ${(e as Error).message}`);
      } finally {
        setMatching(false);
      }
    })();
  }, [candidates, categories]);

  function toggle(id: string) {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  async function confirm() {
    if (!results) return;
    setSaving(true);
    setError(null);
    const byId = new Map(candidates.map(c => [String(c.id), c]));
    let failed = 0;
    for (const r of results) {
      const c = byId.get(r.id);
      if (!c || !selected.has(r.id) || !r.summary) continue;
      // The normal update path: the description, plus the category if one was
      // picked; amount, date, account and type are never changed.
      const res = await fetch(`/api/transactions/${c.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          account_id: c.account_id,
          category_id: chosen[r.id] ?? c.category_id,
          date: c.date,
          description: r.summary,
          amount_fx: c.amount_fx,
          exchange_rate: c.exchange_rate,
          type: c.type,
          exclude_from_reports: c.exclude_from_reports,
        }),
      }).catch(() => null);
      if (!res?.ok) failed += 1;
    }
    setSaving(false);
    if (failed > 0) {
      setError(`Error: ${plural(failed, "charge")} could not be updated.`);
      return;
    }
    onClose(true);
  }

  const matchedCount = results?.filter(r => r.matched).length ?? 0;
  const selectedCount = selected.size;

  return (
    <Dialog open onOpenChange={v => !v && !saving && onClose(false)}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Match Amazon charges to your orders</DialogTitle>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">
          Balance opens your Amazon order history in a private desktop window and matches each charge
          by amount and date. Confirmed matches replace the bank's description with the item names
          and save the category you pick; amounts, dates and accounts are not changed.
        </p>
        {matching && <p role="status" className="text-sm text-muted-foreground">Matching {plural(candidates.length, "charge")}…</p>}
        {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
        {results && (
          <p className="text-sm text-muted-foreground">
            {matchedCount} of {plural(results.length, "charge")} matched · compared with {scraped} orders
          </p>
        )}
        {results && results.length > 0 && (
          <AmazonMatchList
            rows={results} selected={selected} onToggle={toggle} canSelect={r => !!r.summary}
            categoryPicker={{
              categories,
              value: r => chosen[r.id] ?? null,
              onChange: (id, categoryId) => setChosen(prev => ({ ...prev, [id]: categoryId })),
            }}
          />
        )}
        <DialogFooter className="sm:justify-between">
          <Button variant="outline" onClick={() => onClose(false)} disabled={saving}>Close</Button>
          {results && matchedCount > 0 && (
            <Button onClick={() => void confirm()} disabled={saving || selectedCount === 0}>
              {saving ? "Updating…" : `Update ${plural(selectedCount, "charge")}`}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
