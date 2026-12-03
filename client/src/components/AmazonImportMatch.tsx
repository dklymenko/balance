import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ShoppingBag } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import AmazonMatchList, { type AmazonMatchRow } from "@/components/AmazonMatchList";
import { categoryMatchesType, type Category } from "@/components/TransactionForm";
import WholeFoodsSplitRow from "@/components/WholeFoodsSplitRow";
import { getDesktopBridge, scrapeWindowFor } from "@/lib/desktopBridge";
import { useCompactLayout } from "@/lib/useMediaQuery";
import { cn } from "@/lib/utils";
import { suggestMany } from "@/lib/categorization";
import {
  forgetOrders, guessOrderCategory, matchWholeFoods, oneCategoryPatchBody, proposeSplit, saveTaxedCategories, splitPatchBody,
  type Proposal, type WholeFoodsMatch,
} from "@/lib/wholeFoods";

// Amazon order matching for charges that arrived from the bank (through
// Balance Cloud sync) still carrying the raw card descriptor, e.g.
// "AMAZON MKTPL*2K4LN". Detection is a read-only local query; the Amazon
// window opens only when the user clicks "Match now". Confirmed matches
// replace the description (and set the category the user picked in review)
// through the normal transaction update, which a Cloud-enrolled profile
// pushes to Balance Cloud like any other edit.
//
// Whole Foods charges (any account) run in the same batch: the scrape also
// reads each Whole Foods order's details page. A matched order gets one
// category for the whole order and is saved like an Amazon match, named
// after its items; behind "Split by item" the user can give items their own
// categories, and an order in two or more is saved as a split of the charge
// with PATCH { splits }.
//
// Charges no order total explains (a shipment charged on its own, a gift
// card paying part, a digital subscription) are looked up on Amazon's
// Transactions page, which the desktop opens only when such charges remain.
// They show and save like any other match. An Amazon charge still
// unexplained is then tried against the Whole Foods orders: an in-store
// purchase the bank labels Amazon becomes a Whole Foods split row.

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
  // Whole Foods charges an order could split (any account).
  wholefoods?: AmazonCandidate[];
}

interface MatchResult {
  _id: string | null;
  summary: string;
  items: string[];
}

// What the unmatched rows say after a run: whether the Transactions page
// was checked too, or could not be read.
type TransactionsCheck = "none" | "checked" | "unreadable";

// Description given to an Amazon-labelled charge saved as a Whole Foods split
// (an order saved in one category is named after its items instead).
const WHOLE_FOODS_DESCRIPTION = "Whole Foods Market";

// How often the banner checks whether a Cloud sync pulled new rows, and how
// long it waits after a sync before re-running detection.
export const SYNC_POLL_MS = 30_000;
export const SYNC_DEBOUNCE_MS = 2_000;

// Marks charges the user skipped or confirmed in the review; the server
// forgets them after a week. A run that found no order leaves a charge alone.
async function markTried(ids: number[]): Promise<void> {
  if (ids.length === 0) return;
  await fetch("/api/imports/amazon-candidates/tried", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids }),
  });
}


// "Not now" hides the banner until tomorrow on this machine, without marking
// any charge.
const HIDDEN_KEY = "balance.amazonBanner.hiddenOn";

function todayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function hiddenToday(): boolean {
  try { return localStorage.getItem(HIDDEN_KEY) === todayIso(); } catch { return false; }
}

function hideForToday(): void {
  try { localStorage.setItem(HIDDEN_KEY, todayIso()); } catch { /* hidden for this session only */ }
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

interface BannerProps {
  // Called after descriptions were updated so the ledger reloads.
  onUpdated: () => void;
  // Categories offered in the review step.
  categories?: Category[];
  // Bumped by the "Match Amazon orders" action: runs the match over every
  // recent candidate, including ones skipped earlier, even with no banner.
  matchRequest?: number;
}

export default function AmazonImportBanner({ onUpdated, categories = [], matchRequest = 0 }: BannerProps) {
  const desktop = getDesktopBridge();
  const [data, setData] = useState<CandidatesResponse | null>(null);
  const [dismissed, setDismissed] = useState(hiddenToday);
  const [notice, setNotice] = useState<string | null>(null);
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
      setDismissed(hiddenToday());
    } catch {
      // Detection is a convenience; a failure just means no banner.
    }
  }, []);

  // The explicit action: load every candidate (skipped ones too) and open the
  // review straight away, or say there is nothing to match.
  const handled = useRef(0);
  useEffect(() => {
    if (!desktop || matchRequest <= handled.current) return;
    handled.current = matchRequest;
    void (async () => {
      try {
        const res = await fetch("/api/imports/amazon-candidates?all=1");
        const body = res.ok ? await res.json() as CandidatesResponse : null;
        if (!body || !Array.isArray(body.candidates)) throw new Error();
        setData(body);
        const wf = body.wholefoods?.length ?? 0;
        const amazon = body.account_id === null ? 0 : body.candidates.length;
        if (amazon + wf > 0) {
          setNotice(null);
          setDismissed(true);
          setDialogOpen(true);
        } else {
          setDismissed(false);
          setNotice(body.candidates.length > 0 ? null
            : "No Amazon or Whole Foods charges from the last 90 days to match.");
        }
      } catch {
        setNotice("Couldn't look for Amazon charges. Please try again.");
      }
    })();
  }, [desktop, matchRequest]);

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

  const wholeFoods = data?.wholefoods ?? [];
  if (desktop && notice) {
    return (
      <div role="status" className="mb-3 flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-sm text-muted-foreground">
        <span className="flex items-center gap-2"><ShoppingBag className="h-4 w-4 shrink-0" aria-hidden />{notice}</span>
        <Button size="sm" variant="ghost" onClick={() => setNotice(null)}>Dismiss</Button>
      </div>
    );
  }
  if (!desktop || !data || data.candidates.length + wholeFoods.length === 0) {
    return null;
  }

  const count = data.candidates.length;
  const wfCount = wholeFoods.length;
  const needsAccount = data.account_id === null && count > 0;
  const canMatch = !needsAccount || wfCount > 0;
  let message: string;
  if (wfCount === 0) {
    message = needsAccount
      ? `${plural(count, "Amazon charge")} could be matched to your orders. Choose the account you use on Amazon first.`
      : `${plural(count, "Amazon charge")} can be matched to your orders`;
  } else if (count === 0) {
    message = `${plural(wfCount, "Whole Foods charge")} can be matched to your orders`;
  } else if (needsAccount) {
    message = `${plural(wfCount, "Whole Foods charge")} can be matched to your orders. Choose the account you use on Amazon to also match ${plural(count, "Amazon charge")}.`;
  } else {
    message = `${plural(count, "Amazon charge")} and ${plural(wfCount, "Whole Foods charge")} can be matched to your orders`;
  }

  function notNow() {
    setDismissed(true);
    hideForToday();
  }

  return (
    <>
      {!dismissed && (
        <div role="status" className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-200">
          <span className="flex items-center gap-2">
            <ShoppingBag className="h-4 w-4 shrink-0" aria-hidden />
            {message}
          </span>
          <span className="flex items-center gap-2">
            {needsAccount && (
              <Button asChild size="sm" variant={canMatch ? "outline" : "default"}>
                <Link to="/settings/household#amazon-account">Choose Amazon account</Link>
              </Button>
            )}
            {canMatch && (
              <Button size="sm" onClick={() => { setDismissed(true); setDialogOpen(true); }}>Match now</Button>
            )}
            <Button size="sm" variant="ghost" onClick={notNow}>Not now</Button>
          </span>
        </div>
      )}
      {dialogOpen && (
        <AmazonImportMatchDialog
          candidates={needsAccount ? [] : data.candidates}
          wholeFoods={wholeFoods}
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

interface ScrapedWholeFoods { date: string; amount: number; read: boolean; noTotal: boolean }

// Why a Whole Foods charge has no match: no order of its amount within 3 days
// was found, or one was found but its details page could not be read in full
// (the server then cannot split it).
export function wholeFoodsMiss(charge: { date: string; amount_fx: number }, scraped: ScrapedWholeFoods[]): string {
  const day = (d: string) => Date.parse(d + "T00:00:00Z") / 86_400_000;
  const near = scraped.filter(o => Math.abs(day(o.date) - day(charge.date)) <= 3);
  const same = near.filter(o => Math.round(o.amount * 100) === Math.round(charge.amount_fx * 100));
  if (same.some(o => o.read)) return "order found, but not all its items could be read";
  if (same.length) return "order found, but its details page didn't load";
  if (near.some(o => o.noTotal)) return "order nearby, but its total couldn't be read";
  if (near.length) return `no Whole Foods order of this amount (${near.length} nearby)`;
  return "no Whole Foods order found";
}

interface DialogProps {
  candidates: AmazonCandidate[];
  // Whole Foods charges in this run; matched orders become split rows.
  wholeFoods?: AmazonCandidate[];
  categories?: Category[];
  onClose: (updated: boolean) => void;
}

const wfKey = (txId: number) => `wf-${txId}`;

// Runs the scrape + match as soon as it opens (it only opens from the
// "Match now" click), then lets the user confirm which charges to update and
// pick each one's category, pre-selected from the item summary. Whole Foods
// orders show with one category for the order, pre-selected from what its
// items' predictions agree on, and per-item categories behind "Split by item".
export function AmazonImportMatchDialog({ candidates, wholeFoods = [], categories = [], onClose }: DialogProps) {
  const wide = !useCompactLayout();
  const [matching, setMatching] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<AmazonMatchRow[] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [scraped, setScraped] = useState(0);
  // Picked category per row id; null/absent = leave the current category.
  const [chosen, setChosen] = useState<Record<string, number | null>>({});
  const [alternatives, setAlternatives] = useState<Record<string, number[]>>({});
  const [wfMatches, setWfMatches] = useState<WholeFoodsMatch[]>([]);
  // Per Whole Foods charge: the order's one category, the chips offered while
  // it has none, and each item's category (all the order's one unless the
  // user split it by item).
  const [wfCategory, setWfCategory] = useState<Record<number, number | null>>({});
  const [wfSuggestions, setWfSuggestions] = useState<Record<number, number[]>>({});
  const [wfItemCats, setWfItemCats] = useState<Record<number, (number | null)[]>>({});
  const [wfProposals, setWfProposals] = useState<Record<number, Proposal>>({});
  const [taxChecked, setTaxChecked] = useState<Set<number>>(new Set());
  const [savingTax, setSavingTax] = useState(false);
  const [transactionsCheck, setTransactionsCheck] = useState<TransactionsCheck>("none");
  const proposalSeq = useRef<Record<number, number>>({});
  const started = useRef(false);
  // The scraped Whole Foods orders, to say why a charge found no match.
  const [wfScraped, setWfScraped] = useState<ScrapedWholeFoods[]>([]);

  const refreshProposal = useCallback(async (m: WholeFoodsMatch, cats: (number | null)[]) => {
    const id = m.transaction.id;
    const seq = (proposalSeq.current[id] ?? 0) + 1;
    proposalSeq.current[id] = seq;
    try {
      const p = await proposeSplit(m.order, cats);
      if (proposalSeq.current[id] === seq) setWfProposals(prev => ({ ...prev, [id]: p }));
    } catch (e) {
      setError(`Error: ${(e as Error).message}`);
    }
  }, []);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void (async () => {
      try {
        const bridge = getDesktopBridge();
        if (!bridge) throw new Error("Amazon matching needs the Balance Desktop app.");
        const all = [...candidates, ...wholeFoods];
        // The charges go along as targets so the scrape stops paging once
        // each has an order of its amount.
        const targets = [
          ...candidates.map(c => ({
            date: c.date, amount_usd: c.amount_fx, whole_foods: false, ...(c.type === "credit" ? { credit: true } : {}),
          })),
          ...wholeFoods.map(c => ({ date: c.date, amount_usd: c.amount_fx, whole_foods: true })),
        ];
        const scrapeWindow = { ...scrapeWindowFor(all.map(c => c.date))!, targets };
        // A shell with the Transactions page fallback reads it only for
        // charges the order list leaves unmatched; older shells read the
        // order list alone.
        const scrape = bridge.scrapeAmazonWithTransactions
          ? await bridge.scrapeAmazonWithTransactions(scrapeWindow)
          : { orders: await bridge.scrapeAmazon(scrapeWindow), transactions: null };
        const scrapedOrders = scrape.orders;
        const fallback = scrape.transactions;
        // Whole Foods orders are store purchases, never an Amazon-account charge.
        const orders = scrapedOrders.filter(o => !o.whole_foods)
          .map(o => ({ amazon_order_id: o.amazon_order_id, order_date: o.order_date, amount_usd: o.amount_usd, items: o.items }));
        setWfScraped(scrapedOrders.filter(o => o.whole_foods)
          .map(o => ({ date: o.order_date, amount: o.amount_usd, read: !!o.wholefoods_text, noTotal: !!o.needs_total })));
        const wfOrders = scrapedOrders.flatMap(o =>
          o.whole_foods && o.amazon_order_id && o.wholefoods_text
            ? [{ amazon_order_id: o.amazon_order_id, order_date: o.order_date, amount_usd: o.amount_usd, text: o.wholefoods_text }]
            : []);

        let preview: AmazonMatchRow[] = [];
        let scrapedCount = scrapedOrders.length;
        if (candidates.length > 0) {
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
            body: JSON.stringify({
              rows, orders,
              ...(fallback ? { transactions: { readable: fallback.readable, lines: fallback.lines, orders: fallback.orders } } : {}),
            }),
          });
          if (!res.ok) {
            const err = await res.json().catch(() => ({})) as { error?: string };
            throw new Error(err.error ?? res.statusText);
          }
          const json = await res.json() as { matches: MatchResult[]; scraped_orders: number; transactions_checked?: boolean };
          scrapedCount = json.scraped_orders + wfOrders.length;
          if (fallback) setTransactionsCheck(json.transactions_checked ? "checked" : "unreadable");
          const byId = new Map(json.matches.filter(m => m._id).map(m => [m._id as string, m]));
          preview = candidates.map(c => {
            const m = byId.get(String(c.id));
            return {
              id: String(c.id), date: c.date, amount: c.amount_fx, type: c.type,
              matched: !!m, summary: m?.summary ?? "", items: m?.items ?? [],
            };
          });
        }

        // Amazon charges still unexplained are tried as Whole Foods charges
        // too; one that matches shows as a Whole Foods row only.
        const unexplained = preview.filter(r => !r.matched).map(r => Number(r.id));
        const wf = wholeFoods.length > 0 || wfOrders.length > 0 ? (await matchWholeFoods(wfOrders, unexplained)).matches : [];
        const wfIds = new Set(wf.map(m => m.transaction.id));
        preview = preview.filter(r => !wfIds.has(Number(r.id)));

        // Suggest from the new description (the item summary), not the raw
        // descriptor; only categories valid for the charge's type count.
        // A confident prediction is pre-selected; otherwise its top guesses
        // become chips under the picker. Whole Foods items get the same
        // suggestion, by item title, one request for the whole run; the
        // order's category is the one they agree on (by amount), else the
        // charge's own, else none with the items' top guesses as chips.
        const toSuggest = preview.filter(r => r.summary);
        const wfItems = wf.flatMap(m => m.order.items.map(it => ({
          description: it.title, amount_cents: it.priceCents, type: "debit" as const, date: m.transaction.date,
        })));
        const predictions = await suggestMany([
          ...toSuggest.map(r => ({
            description: r.summary, amount_cents: Math.round(Math.abs(r.amount) * 100), type: r.type ?? "debit" as const, date: r.date,
          })),
          ...wfItems,
        ]);
        const fits = (id: number | null, type: "debit" | "credit") => {
          const cat = categories.find(x => x.id === id);
          return !!cat && categoryMatchesType(cat, type);
        };
        const nextChosen: Record<string, number | null> = {};
        const nextAlternatives: Record<string, number[]> = {};
        toSuggest.forEach((r, i) => {
          const p = predictions[i];
          if (!p) return;
          const type = r.type ?? "debit";
          if (p.category_id != null && fits(p.category_id, type)) nextChosen[r.id] = p.category_id;
          else nextAlternatives[r.id] = p.alternatives.map(a => a.category_id).filter(id => fits(id, type)).slice(0, 3);
        });
        let k = toSuggest.length;
        const nextWfCategory: Record<number, number | null> = {};
        const nextWfSuggestions: Record<number, number[]> = {};
        const nextItemCats: Record<number, (number | null)[]> = {};
        for (const m of wf) {
          const id = m.transaction.id;
          const guess = guessOrderCategory(m.order.items, predictions.slice(k, k + m.order.items.length), c => fits(c, "debit"));
          k += m.order.items.length;
          const own = fits(m.transaction.category_id, "debit") ? m.transaction.category_id : null;
          const category = guess.agreed ?? own;
          nextWfCategory[id] = category;
          nextWfSuggestions[id] = guess.suggestions;
          nextItemCats[id] = m.order.items.map(() => category);
        }
        setChosen(nextChosen);
        setAlternatives(nextAlternatives);
        setResults(preview);
        setWfMatches(wf);
        setWfCategory(nextWfCategory);
        setWfSuggestions(nextWfSuggestions);
        setWfItemCats(nextItemCats);
        setSelected(new Set([...preview.filter(r => r.summary).map(r => r.id), ...wf.map(m => wfKey(m.transaction.id))]));
        setScraped(scrapedCount);
        await Promise.all(wf.map(m => refreshProposal(m, nextItemCats[m.transaction.id])));
      } catch (e) {
        setError(`Error: ${(e as Error).message}`);
      } finally {
        setMatching(false);
      }
    })();
  }, [candidates, wholeFoods, categories, refreshProposal]);

  function toggle(id: string) {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  // The order's one category: every item gets it.
  function setOrderCategory(m: WholeFoodsMatch, categoryId: number | null) {
    const cats = m.order.items.map(() => categoryId);
    setWfCategory(prev => ({ ...prev, [m.transaction.id]: categoryId }));
    setWfItemCats(prev => ({ ...prev, [m.transaction.id]: cats }));
    void refreshProposal(m, cats);
  }

  // One item's category, overriding the order's for that item only. Items
  // that end up all in one category make that the order's category.
  function setItemCategory(m: WholeFoodsMatch, index: number, categoryId: number | null) {
    const cats = m.order.items.map((_, i) => wfItemCats[m.transaction.id]?.[i] ?? null);
    cats[index] = categoryId;
    setWfItemCats(prev => ({ ...prev, [m.transaction.id]: cats }));
    if (cats.every(c => c === cats[0])) setWfCategory(prev => ({ ...prev, [m.transaction.id]: cats[0] }));
    void refreshProposal(m, cats);
  }

  const itemCats = (m: WholeFoodsMatch) => m.order.items.map((_, i) => wfItemCats[m.transaction.id]?.[i] ?? null);
  // An order whose items are in two or more categories is saved as a split.
  const isSplit = (m: WholeFoodsMatch) => new Set(itemCats(m)).size > 1;

  // Categories in the split orders' proposals whose sales tax treatment is
  // still unknown. An order in one category takes the whole charge, so tax
  // doesn't matter there.
  const unknownTax = [...new Set(wfMatches.filter(isSplit).flatMap(m => wfProposals[m.transaction.id]?.unknown_tax_category_ids ?? []))]
    .filter(id => categories.some(c => c.id === id));

  async function saveTax() {
    setSavingTax(true);
    try {
      await saveTaxedCategories(Object.fromEntries(unknownTax.map(id => [id, taxChecked.has(id)])));
      await Promise.all(wfMatches.map(m => refreshProposal(m, wfItemCats[m.transaction.id] ?? [])));
    } catch (e) {
      setError(`Error: ${(e as Error).message}`);
    } finally {
      setSavingTax(false);
    }
  }

  const selectedWf = wfMatches.filter(m => selected.has(wfKey(m.transaction.id)));
  // A confirmed match leaves Needs review, so it must carry a category;
  // otherwise it would be saved uncategorized and drop out of the queue.
  const candidateCategory = new Map(candidates.map(c => [String(c.id), c.category_id]));
  const amazonMissing = (results ?? []).filter(r =>
    selected.has(r.id) && r.summary && (chosen[r.id] ?? candidateCategory.get(r.id) ?? null) === null).length;
  // An order in one category needs that category; a split needs one for
  // every part.
  const wfBlocked = selectedWf.some(m => {
    if (!isSplit(m)) return itemCats(m)[0] === null;
    const p = wfProposals[m.transaction.id];
    return !p || p.parts.length === 0 || p.parts.some(part => part.categoryId === null);
  });

  // Matched charges the user unticked: skipped on purpose, so not offered
  // again for a week. Unmatched charges stay eligible.
  function skippedIds(): number[] {
    return [
      ...(results ?? []).filter(r => r.summary && !selected.has(r.id)).map(r => Number(r.id)),
      ...wfMatches.filter(m => !selected.has(wfKey(m.transaction.id))).map(m => m.transaction.id),
    ];
  }

  function close() {
    void markTried(skippedIds()).catch(() => {});
    onClose(false);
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
      // picked; amount, date, account and type are never changed. Confirming
      // the match reviews the charge.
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
          needs_review: false,
        }),
      }).catch(() => null);
      if (!res?.ok) failed += 1;
    }
    const confirmedIds = results.filter(r => selected.has(r.id) && r.summary).map(r => Number(r.id));
    const doneOrders: string[] = [];
    const amazonIds = new Set(candidates.map(c => c.id));
    for (const m of selectedWf) {
      // An order in one category is saved like an Amazon match: the
      // category and a description naming its items, no split. A split
      // keeps the description, except that an Amazon-labelled charge that
      // turned out to be a Whole Foods purchase is renamed, so it is not
      // offered as an Amazon charge again.
      const cats = itemCats(m);
      const tx = amazonIds.has(m.transaction.id) ? { ...m.transaction, description: WHOLE_FOODS_DESCRIPTION } : m.transaction;
      const body = isSplit(m)
        ? splitPatchBody(tx, wfProposals[m.transaction.id].parts)
        : oneCategoryPatchBody(m.transaction, cats[0]!, m.order.items);
      const res = await fetch(`/api/transactions/${m.transaction.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }).catch(() => null);
      if (res?.ok) doneOrders.push(m.order.order_id); else failed += 1;
    }
    if (doneOrders.length) await forgetOrders(doneOrders).catch(() => {});
    setSaving(false);
    if (failed > 0) {
      setError(`Error: ${plural(failed, "charge")} could not be updated.`);
      return;
    }
    await markTried([...confirmedIds, ...selectedWf.map(m => m.transaction.id), ...skippedIds()]).catch(() => {});
    onClose(true);
  }

  const wfMatchedIds = new Set(wfMatches.map(m => m.transaction.id));
  const wfUnmatched = results ? wholeFoods.filter(c => !wfMatchedIds.has(c.id)) : [];
  const matchedCount = (results?.filter(r => r.matched).length ?? 0) + wfMatches.length;
  const totalCount = (results?.length ?? 0) + wfMatches.length + wfUnmatched.length;
  const selectedCount = selected.size;
  const runCount = candidates.length + wholeFoods.length;

  return (
    <Dialog open onOpenChange={v => !v && !saving && close()}>
      {/* From 1024px the review is wide (one line per charge) and as tall as
          the window allows: a column whose list takes the height left over
          and scrolls, so the footer stays on screen. */}
      <DialogContent className="max-w-2xl lg:flex lg:max-h-[96vh] lg:max-w-[min(96vw,1400px)] lg:flex-col">
        <DialogHeader>
          <DialogTitle>Match Amazon charges to your orders</DialogTitle>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">
          Balance opens your Amazon order history in a private desktop window and matches each charge
          by amount and date. Confirmed matches replace the bank's description with the item names
          and save the category you pick; amounts, dates and accounts are not changed.
          {getDesktopBridge()?.scrapeAmazonWithTransactions && " Charges no order explains are looked up on Amazon's Transactions page."}
          {wholeFoods.length > 0 && " A Whole Foods order is saved in one category and named after its items; split by item instead, its parts add up to the bank amount."}
        </p>
        {matching && <p role="status" className="text-sm text-muted-foreground">Matching {plural(runCount, "charge")}…</p>}
        {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
        {results && (
          <p className="text-sm text-muted-foreground">
            {matchedCount} of {plural(totalCount, "charge")} matched · compared with {scraped} orders
          </p>
        )}
        {results && transactionsCheck === "unreadable" && (
          <p role="status" className="text-sm text-amber-700 dark:text-amber-300">
            Amazon's Transactions page couldn't be read, so charges without an order stay unmatched for now.
          </p>
        )}
        {unknownTax.length > 0 && (
          <fieldset className="rounded-md border px-3 py-2 text-sm">
            <legend className="px-1 font-medium">Which of these are taxed at the store?</legend>
            <p className="text-xs text-muted-foreground">Usually non-food items and prepared food. Balance remembers your answer on this Mac.</p>
            <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
              {unknownTax.map(id => (
                <label key={id} className="flex items-center gap-1.5">
                  <input type="checkbox" className="h-4 w-4 rounded border" checked={taxChecked.has(id)}
                    onChange={() => setTaxChecked(prev => {
                      const next = new Set(prev);
                      if (next.has(id)) next.delete(id); else next.add(id);
                      return next;
                    })} />
                  {categories.find(c => c.id === id)?.name}
                </label>
              ))}
            </div>
            <Button size="sm" variant="outline" className="mt-2" disabled={savingTax} onClick={() => void saveTax()}>
              {savingTax ? "Saving…" : "Save tax settings"}
            </Button>
          </fieldset>
        )}
        {results && totalCount > 0 && (
          <AmazonMatchList
            rows={results} selected={selected} onToggle={toggle} canSelect={r => !!r.summary}
            unmatchedText={transactionsCheck === "checked"
              ? "no Amazon order found, and not found on your Transactions page either" : undefined}
            className="lg:max-h-none"
            categoryPicker={{
              categories,
              value: r => chosen[r.id] ?? null,
              onChange: (id, categoryId) => setChosen(prev => ({ ...prev, [id]: categoryId })),
              suggestions: r => alternatives[r.id] ?? [],
            }}
          >
            {wfMatches.map(m => (
              <WholeFoodsSplitRow
                key={m.transaction.id} match={m} categories={categories}
                category={wfCategory[m.transaction.id] ?? null}
                onCategory={id => setOrderCategory(m, id)}
                suggestions={wfSuggestions[m.transaction.id] ?? []}
                itemCategories={itemCats(m)}
                proposal={wfProposals[m.transaction.id] ?? null}
                selected={selected.has(wfKey(m.transaction.id))}
                onToggle={() => toggle(wfKey(m.transaction.id))}
                onItemCategory={(i, id) => setItemCategory(m, i, id)}
              />
            ))}
            {wfUnmatched.map(c => (
              <div key={`wf-none-${c.id}`} className={cn("flex items-center gap-2 px-3 text-sm", wide ? "min-h-10 py-1.5" : "py-2")}>
                <input type="checkbox" disabled checked={false} readOnly className="h-4 w-4 shrink-0 rounded border"
                  aria-label={`Include ${c.amount_fx.toFixed(2)} charge from ${c.date}`} />
                <span className="tabular-nums text-muted-foreground w-14 shrink-0">
                  {new Date(c.date + "T00:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" })}
                </span>
                <span className="tabular-nums font-medium w-20 shrink-0">${c.amount_fx.toFixed(2)}</span>
                <span className="text-muted-foreground italic">{wholeFoodsMiss(c, wfScraped)}</span>
              </div>
            ))}
          </AmazonMatchList>
        )}
        {amazonMissing > 0 && (
          <p className="text-sm text-amber-700 dark:text-amber-300">
            Choose a category for {amazonMissing === 1 ? "the selected Amazon charge" : `all ${amazonMissing} selected Amazon charges`} before saving, or untick {amazonMissing === 1 ? "it" : "them"}.
          </p>
        )}
        {wfBlocked && (
          <p className="text-sm text-amber-700 dark:text-amber-300">Choose a category for each Whole Foods order before saving.</p>
        )}
        <DialogFooter className="sm:justify-between">
          <Button variant="outline" onClick={close} disabled={saving}>Close</Button>
          {results && matchedCount > 0 && (
            <Button onClick={() => void confirm()} disabled={saving || selectedCount === 0 || wfBlocked || amazonMissing > 0}>
              {saving ? "Updating…" : `Update ${plural(selectedCount, "charge")}`}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
