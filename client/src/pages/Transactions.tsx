import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeftRight, Check, ChevronDown, EyeOff, Inbox, Pencil, Plus, Search, ShoppingBag, SlidersHorizontal, Sparkles, Split, Trash2, Undo2, Upload, Wallet, Wand2, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Badge, badgeVariants } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import TransactionForm, {
  findDefaultAccountId,
  type TransactionPayload,
  type InitialTransaction,
  type Account,
  type Category,
} from "@/components/TransactionForm";
import MultiTransactionForm, { type BulkTransactionPayload, type InitialBulkRow } from "@/components/MultiTransactionForm";
import PendingAmazonDialog from "@/components/PendingAmazonDialog";
import AmazonImportBanner from "@/components/AmazonImportMatch";
import { parseFormatACsv, parseFormatBCsv } from "@/lib/csvParsers";
import { dedupeRows, findPotentialDupes } from "@/lib/dedupe";
import AccountFilter from "@/components/AccountFilter";
import RowActionsMenu, { type RowAction } from "@/components/RowActionsMenu";
import { useCompactLayout, usePhoneLayout } from "@/lib/useMediaQuery";
import TransactionFilterPanel from "@/components/TransactionFilterPanel";
import { type TxType } from "@/lib/txType";
import { type DatePreset } from "@/lib/dateFilters";
import { useAdvancedFeatures } from "@/lib/features";
import { getDesktopBridge, type DesktopCloudStatus } from "@/lib/desktopBridge";
import { txAmountClass, txSign } from "@/lib/money";
import { monogram, monogramColor, dateGroupLabel } from "@/lib/rowVisual";
import { Skeleton } from "@/components/ui/skeleton";
import { useT } from "@/lib/i18n";
import Fab from "@/components/Fab";
import TagPicker, { tagColor } from "@/components/TagPicker";
import OnboardingChecklist from "@/components/OnboardingChecklist";
import EncryptionPrompt from "@/components/EncryptionPrompt";
import {
  ApproveButton, DuplicateActions, DuplicateButtons, ImportBadges, SplitBadge, TransferChip, UsuallySplitChip, isPossibleDuplicate, isSplitTx, splitLabel,
} from "@/components/TransactionMarkers";
import SplitDialog, { type SplitTarget } from "@/components/SplitDialog";
import { removeSplit, saveSplit, type SplitPart, type SplitPartInput, type SplitSuggestion } from "@/lib/splits";
import RuleEditor, { type RuleDraft } from "@/components/RuleEditor";
import { draftRuleFromTransaction, sourceHint, suggestMany, type Alternative } from "@/lib/categorization";
import { convertFromTransfer, convertToTransfer, dismissTransfer, linkTransfer, type TransferSuggestion } from "@/lib/transfers";

interface FullAccount extends Account {
  balance: number;
  balance_usd: number;
  market_value?: number | null;
}

interface Tag {
  id: number;
  name: string;
}

interface Transaction {
  id: number;
  account_id: number;
  account_name: string | null;
  category_id: number | null;
  category_name: string | null;
  date: string;
  description: string;
  amount_fx: number;
  exchange_rate: number;
  amount_usd: number;
  type: "debit" | "credit" | "transfer";
  transfer_group_id?: string | null;
  transfer_direction?: "out" | "in" | null;
  exclude_from_reports: boolean;
  created_at: string;
  transfer_from?: string | null;
  transfer_to?: string | null;
  tags: Tag[];
  // Bank import, replicated from Balance Cloud (absent or default on a
  // Standalone Desktop and from older servers).
  imported?: boolean;
  pending?: boolean;
  needs_review?: boolean;
  possible_duplicate_of?: string | null;
  // Split Transaction parts ([] when not split), and for review rows of a
  // usually split merchant, the categories to split into.
  splits?: SplitPart[];
  split_suggestion?: SplitSuggestion | null;
  // Transfer Matching: for review rows, the other side of a likely transfer.
  transfer_suggestion?: TransferSuggestion | null;
  suggested_transfer_account_id?: number | null;
  // Who chose the category on this Mac (null: as Balance Cloud sent it).
  category_source?: "user" | "rule" | "merchant" | "model" | null;
}

type DisplayRow =
  | { kind: "single"; tx: Transaction }
  | { kind: "pair"; from: Transaction; to: Transaction };

const USD = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
});

// Infinite scroll: fetch this many rows per request from the server, then load the
// next page each time the bottom sentinel scrolls into view. Keeps the page fast
// with thousands of transactions (loading the whole ledger froze the page for seconds).
const PAGE_SIZE = 100;
// Above this many rows, "Approve all" asks first.
const APPROVE_ALL_CONFIRM_OVER = 20;
const MAX_CSV_FILE_BYTES = 10 * 1024 * 1024;

async function requireOk(response: Response, fallback: string): Promise<Response> {
  if (response.ok) return response;
  const body = await response.json().catch(() => ({} as { error?: string }));
  throw new Error(typeof body?.error === "string" ? body.error : fallback);
}

function formatDate(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  return `${String(d).padStart(2, "0")} ${months[m - 1]} ${y}`;
}

// Account label for a single (unpaired) row: transfers render "from → to" using
// the counterparty the server resolved; everything else shows its own account.
function accountLabel(tx: Transaction): string | null {
  if (tx.type === "transfer" && tx.transfer_from && tx.transfer_to) {
    return `${tx.transfer_from} → ${tx.transfer_to}`;
  }
  return tx.account_name;
}

// Category to show in the ledger. Transfers have no category, but reading a
// blank/"Uncategorized" cell for them is confusing -- show the (translated)
// "Transfer" label passed in.
// Why a machine-chosen category, while the row still needs review: "Rule:
// Rent" for this Mac's rules, and for a Synced row Balance Cloud
// categorized on import, "Set automatically".
function WhyCategory({ tx }: { tx: Transaction }) {
  if (!tx.needs_review || tx.type === "transfer" || !tx.category_name) return null;
  const hint = sourceHint(tx.category_source, tx.category_name) ??
    (tx.imported && tx.category_source == null ? "Set automatically" : null);
  if (!hint) return null;
  return (
    <span className={cn(badgeVariants({ variant: "outline" }), "text-[10px] gap-1 whitespace-nowrap font-normal text-muted-foreground")}
      title="Chosen automatically">
      <Sparkles className="w-2.5 h-2.5" /> {hint}
    </span>
  );
}

// Same rule as the form: income categories only on money in.
function fitsType(c: Category, type: Transaction["type"]): boolean {
  if (type === "credit") return c.kind === "income" || c.kind === "both";
  return type === "debit" && c.kind !== "income";
}

// One-click category chips (up to 3) for an uncategorized row, from this
// Mac's categorizer. compact: the table's narrow column.
function SuggestionChips({ tx, suggestions, categories, onPick, disabled, compact }: {
  tx: Transaction;
  suggestions: Alternative[] | undefined;
  categories: Category[];
  onPick: (tx: Transaction, categoryId: number) => void;
  disabled?: boolean;
  compact?: boolean;
}) {
  if (tx.category_id != null || tx.type === "transfer" || isSplitTx(tx) || tx.split_suggestion || tx.transfer_suggestion || !suggestions?.length) return null;
  const chips = suggestions
    .map((a) => categories.find((c) => c.id === a.category_id))
    .filter((c): c is Category => !!c && fitsType(c, tx.type))
    .slice(0, 3);
  if (chips.length === 0) return null;
  return (
    <span className={cn("flex flex-wrap items-center", compact ? "basis-full gap-x-1 gap-y-0.5" : "gap-1")}
      aria-label="Suggested categories">
      {chips.map((c) => (
        <button key={c.id} type="button" disabled={disabled} title={compact ? c.name : undefined}
          onClick={(e) => { e.stopPropagation(); onPick(tx, c.id); }}
          aria-label={`Set category ${c.name} on ${tx.description || "transaction"}`}
          className={cn(
            "rounded-full border border-dashed border-sky-300 text-sky-700 hover:bg-sky-50 disabled:opacity-50 dark:border-sky-800 dark:text-sky-300 dark:hover:bg-sky-950/30",
            compact ? "max-w-[6.5rem] truncate whitespace-nowrap px-1.5 text-[10px] leading-4" : "px-2 py-0.5 text-[11px]",
          )}>
          {c.name}
        </button>
      ))}
    </span>
  );
}

// The compact table's stand-in for the Type column on a transfer's amount.
function TransferIcon() {
  return <ArrowLeftRight aria-hidden className="mr-1 inline h-3.5 w-3.5 align-[-2px] text-muted-foreground" />;
}

function categoryText(tx: Transaction, transferLabel: string): string | null {
  if (tx.type === "transfer") return transferLabel;
  if (isSplitTx(tx)) return splitLabel(tx);
  return tx.category_name;
}

export default function Transactions() {
  const [accounts, setAccounts] = useState<FullAccount[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [allTags, setAllTags] = useState<Tag[]>([]);
  const advanced = useAdvancedFeatures();
  // Amazon matching needs the local scraper, so it only appears inside the
  // Balance Desktop shell. The bridge is injected at page load and never
  // changes, so a plain read (no state) is enough.
  const desktopBridge = getDesktopBridge() != null;
  const [cloudStatus, setCloudStatus] = useState<DesktopCloudStatus | null>(() =>
    getDesktopBridge()?.cloud ? null : {
      mode: "local", connecting: false, state: "idle", lastSyncAt: null, pending: 0, conflicts: 0,
    }
  );
  const [txList, setTxList] = useState<Transaction[]>([]);
  const [selectedAccountIds, setSelectedAccountIds] = useState<Set<number>>(new Set());
  const [selectedCategoryIds, setSelectedCategoryIds] = useState<Set<number>>(new Set());
  const [uncategorizedOnly, setUncategorizedOnly] = useState(false);
  const [selectedTypes, setSelectedTypes] = useState<Set<TxType>>(new Set());
  const [datePreset, setDatePreset] = useState<DatePreset>("all");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [filterAmountMin, setFilterAmountMin] = useState("");
  const [filterAmountExact, setFilterAmountExact] = useState("");
  const [filterAmountMax, setFilterAmountMax] = useState("");
  const [filterTagId, setFilterTagId] = useState<string>("all");
  const [filterExcluded, setFilterExcluded] = useState(false);
  const [filterRecent, setFilterRecent] = useState(false);
  const [reviewOnly, setReviewOnly] = useState(false);
  const [reviewBusy, setReviewBusy] = useState(false);
  // Review bar: rows needing review, household-wide, and the rows picked for
  // "Approve selected" in the Needs review view.
  const [reviewCount, setReviewCount] = useState(0);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  // Bumped by "Match Amazon orders" to run the Amazon/Whole Foods match.
  const [amazonMatchRequest, setAmazonMatchRequest] = useState(0);
  const [filterOpen, setFilterOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [formOpen, setFormOpen] = useState(false);
  const [newTxType, setNewTxType] = useState<"debit" | "credit" | "transfer">("debit");
  const [multiFormOpen, setMultiFormOpen] = useState(false);
  const [pendingAmazonOpen, setPendingAmazonOpen] = useState(false);
  const [importedRows, setImportedRows] = useState<InitialBulkRow[]>([]);
  const [editingTx, setEditingTx] = useState<InitialTransaction | null>(null);
  // The edit dialog opened from "Convert to transfer…": Type starts on Transfer.
  const [editAsTransfer, setEditAsTransfer] = useState(false);
  // Split dialog: the row being split (a snapshot) and its suggestion.
  const [splitTx, setSplitTx] = useState<Transaction | null>(null);
  // Suggestion chips for uncategorized rows, by transaction id.
  const [rowSuggestions, setRowSuggestions] = useState<Map<number, Alternative[]>>(new Map());
  const [ruleDraft, setRuleDraft] = useState<RuleDraft | null>(null);
  const [importing, setImporting] = useState(false);
  const [importMsg, setImportMsg] = useState<string | null>(null);
  const [loadingTx, setLoadingTx] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [transactionError, setTransactionError] = useState<string | null>(null);
  const [metadataError, setMetadataError] = useState<string | null>(null);
  const [total, setTotal] = useState(0);
  const formatAFileRef = useRef<HTMLInputElement>(null);
  const formatBFileRef = useRef<HTMLInputElement>(null);
  const budgetAppFileRef = useRef<HTMLInputElement>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const [bulkImportOpen, setBulkImportOpen] = useState(false);
  const [bulkBank, setBulkBank] = useState<"chase" | "bofa">("chase");
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [accountsDrawerOpen, setAccountsDrawerOpen] = useState(false);
  // Layout by window width: below 768px the phone layout (a card per row);
  // 768-1023px the compact table (no Type or Labels column, account under the
  // date, row actions in ⋯); from 1024px the full table.
  const isPhone = usePhoneLayout();
  const isCompact = useCompactLayout();
  const isCompactTable = isCompact && !isPhone;
  const t = useT();

  useEffect(() => {
    const cloud = getDesktopBridge()?.cloud;
    if (!cloud) return;
    let active = true;
    void cloud.status()
      .then((status) => { if (active) setCloudStatus(status); })
      .catch(() => {
        if (active) setCloudStatus({
          mode: "local", connecting: false, state: "idle", lastSyncAt: null, pending: 0, conflicts: 0,
        });
      });
    return () => { active = false; };
  }, []);

  // Reloaded after any transaction change so the header balance stays in sync.
  // accountsLoaded gates the onboarding checklist so it never flashes while the
  // very first fetch is still in flight.
  const [accountsLoaded, setAccountsLoaded] = useState(false);
  async function refreshAccounts() {
    try {
      const response = await requireOk(await fetch("/api/accounts"), "Couldn't load accounts.");
      const data = await response.json();
      if (!Array.isArray(data)) throw new Error("Invalid accounts response");
      setAccounts(data);
      setAccountsLoaded(true);
    } catch {
      setMetadataError("Couldn't load accounts, categories, or labels. Please try again.");
    }
  }

  // Create a label inline (from any TagPicker) and make it immediately available.
  async function createTag(name: string): Promise<Tag | null> {
    try {
      const res = await requireOk(await fetch("/api/tags", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      }), "Couldn't create the label.");
      const tag = (await res.json()) as Tag;
      setAllTags((prev) => [...prev, tag]);
      return tag;
    } catch (cause) {
      setImportMsg(`Error: ${cause instanceof Error ? cause.message : "Couldn't create the label."}`);
      return null;
    }
  }

  useEffect(() => {
    setMetadataError(null);
    void refreshAccounts();
    void Promise.all([
      fetch("/api/categories").then((response) => requireOk(response, "Couldn't load categories.")).then((response) => response.json()),
      fetch("/api/tags").then((response) => requireOk(response, "Couldn't load labels.")).then((response) => response.json()),
    ]).then(([categoryRows, tagRows]) => {
      if (!Array.isArray(categoryRows) || !Array.isArray(tagRows)) throw new Error("Invalid lookup response");
      setCategories(categoryRows);
      setAllTags(tagRows);
    }).catch(() => setMetadataError("Couldn't load accounts, categories, or labels. Please try again."));
  }, []);

  // ── Server-side paginated loading ──────────────────────────────────────────
  // Fetch one PAGE_SIZE page at a time instead of the whole ledger (~18k rows /
  // ~4 MB). Filters are pushed to the server; the bottom sentinel requests the
  // next page on scroll. txList accumulates the loaded pages.
  const loadingRef = useRef(false);
  const seqRef = useRef(0);
  const txCountRef = useRef(0);
  const totalRef = useRef(0);
  useEffect(() => { txCountRef.current = txList.length; }, [txList]);
  useEffect(() => { totalRef.current = total; }, [total]);

  function buildFilterParams(): URLSearchParams {
    const p = new URLSearchParams();
    if (selectedAccountIds.size > 0) p.set("account_ids", [...selectedAccountIds].join(","));
    if (uncategorizedOnly) p.set("uncategorized", "1");
    else if (selectedCategoryIds.size > 0) p.set("category_ids", [...selectedCategoryIds].join(","));
    if (selectedTypes.size > 0) p.set("types", [...selectedTypes].join(","));
    if (dateFrom) p.set("date_from", dateFrom);
    if (dateTo) p.set("date_to", dateTo);
    if (filterAmountExact) {
      p.set("amount_min", filterAmountExact);
      p.set("amount_max", filterAmountExact);
    } else {
      if (filterAmountMin) p.set("amount_min", filterAmountMin);
      if (filterAmountMax) p.set("amount_max", filterAmountMax);
    }
    if (filterTagId !== "all") p.set("tag_id", filterTagId);
    if (filterExcluded) p.set("excluded", "true");
    if (filterRecent) p.set("recent", "1");
    if (reviewOnly) p.set("needs_review", "1");
    if (search.trim()) p.set("search", search.trim());
    return p;
  }

  async function loadPage(reset: boolean) {
    // Appends wait their turn and stop at the end; a filter reset always proceeds
    // and supersedes any in-flight load (seq token discards the stale response).
    if (!reset && (loadingRef.current || (totalRef.current > 0 && txCountRef.current >= totalRef.current)))
      return;
    const seq = ++seqRef.current;
    loadingRef.current = true;
    if (reset) setLoadingTx(true); else setLoadingMore(true);
    const params = buildFilterParams();
    params.set("limit", String(PAGE_SIZE));
    params.set("offset", String(reset ? 0 : txCountRef.current));
    try {
      const r = await requireOk(
        await fetch(`/api/transactions?${params.toString()}`),
        "Couldn't load transactions.",
      );
      const d = await r.json();
      if (seq !== seqRef.current) return; // superseded by a newer load
      if (!Array.isArray(d?.rows) || !Number.isSafeInteger(d?.total) || d.total < 0) {
        throw new Error("The transaction list returned an invalid response.");
      }
      const rows: Transaction[] = d.rows;
      setTotal(d.total);
      setTxList((prev) => (reset ? rows : [...prev, ...rows]));
      setTransactionError(null);
    } catch {
      if (seq === seqRef.current) {
        setTransactionError("Couldn't load transactions. Please try again.");
      }
    } finally {
      if (seq === seqRef.current) {
        loadingRef.current = false;
        setLoadingTx(false);
        setLoadingMore(false);
      }
    }
  }
  const reload = () => { void refreshReviewCount(); return loadPage(true); };

  // How many rows need review, household-wide (the review bar's count).
  async function refreshReviewCount() {
    try {
      const r = await fetch("/api/transactions?needs_review=1&limit=0");
      if (!r.ok) return;
      const d = await r.json();
      if (Number.isSafeInteger(d?.total)) setReviewCount(d.total);
    } catch { /* the bar keeps its last count */ }
  }
  useEffect(() => { void refreshReviewCount(); }, []);
  // A new view starts with nothing selected.
  useEffect(() => { setSelectedIds(new Set()); }, [reviewOnly]);

  function toggleSelected(id: number) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  // Refetch from page 0 whenever the filters change (debounced so typing in the
  // amount inputs doesn't fire a request per keystroke). Also does the first load.
  useEffect(() => {
    const t = setTimeout(() => loadPage(true), 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedAccountIds, selectedCategoryIds, uncategorizedOnly, selectedTypes, dateFrom, dateTo, filterAmountMin, filterAmountExact, filterAmountMax, filterTagId, filterExcluded, filterRecent, reviewOnly, search]);

  // Group transfer pairs using their explicit direction. Legs that carry a
  // transfer_group_id pair exactly by it; the date+amount heuristic only
  // remains for legacy rows created before the link column existed.
  const displayRows = useMemo((): DisplayRow[] => {
    const transfers = txList.filter((t) => t.type === "transfer");
    const others = txList.filter((t) => t.type !== "transfer");
    const paired = new Set<number>();
    const rows: DisplayRow[] = others.map((tx) => ({ kind: "single", tx }));

    for (const tx of transfers) {
      if (paired.has(tx.id)) continue;
      const partner = transfers.find(
        (t) =>
          t.id !== tx.id &&
          !paired.has(t.id) &&
          (tx.transfer_group_id
            ? t.transfer_group_id === tx.transfer_group_id
            : !t.transfer_group_id &&
              t.date === tx.date &&
              Math.abs(t.amount_usd - tx.amount_usd) < 0.02 &&
              t.account_id !== tx.account_id)
      );
      if (partner) {
        paired.add(tx.id);
        paired.add(partner.id);
        const [from, to] = tx.transfer_direction === "out"
          ? [tx, partner]
          : partner.transfer_direction === "out"
            ? [partner, tx]
            : tx.id < partner.id ? [tx, partner] : [partner, tx];
        rows.push({ kind: "pair", from, to });
      } else {
        rows.push({ kind: "single", tx });
      }
    }

    return rows.sort((a, b) => {
      const da = a.kind === "pair" ? a.from.date : a.tx.date;
      const db = b.kind === "pair" ? b.from.date : b.tx.date;
      if (da !== db) return db.localeCompare(da);
      const ia = a.kind === "pair" ? a.from.id : a.tx.id;
      const ib = b.kind === "pair" ? b.from.id : b.tx.id;
      return ib - ia;
    });
  }, [txList]);

  // More pages remain on the server than we've loaded so far.
  const hasMore = txList.length < total;

  // Fetch the next page when the bottom sentinel scrolls into view.
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => { if (entries[0].isIntersecting) loadPage(false); },
      { rootMargin: "400px" }
    );
    io.observe(el);
    return () => io.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasMore]);

  // When exactly one account is filtered, use it as the default for CSV imports.
  const singleSelectedAccountId = selectedAccountIds.size === 1 ? [...selectedAccountIds][0] : null;

  // Labels (tags) live on their own join table, so they're written with a
  // separate PUT after the transaction itself is created/updated.
  async function putTags(txId: number, tagIds: number[]) {
    await requireOk(await fetch(`/api/tags/transaction/${txId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tag_ids: tagIds }),
    }), "failed to save labels");
  }

  // Writes the add/edit form's transaction (and its labels); the callers
  // close the form and refresh.
  async function saveTransaction(data: TransactionPayload, tagIds: number[]) {
    if (editingTx?.type === "transfer" && editingTx.transfer_group_id && data.to_account_id) {
      await requireOk(await fetch(`/api/transactions/transfer/${encodeURIComponent(editingTx.transfer_group_id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          from_account_id: data.account_id,
          to_account_id: data.to_account_id,
          date: data.date,
          description: data.description,
          amount_fx: data.amount_fx,
        }),
      }), "failed to update transfer");
    } else if (editingTx) {
      await requireOk(await fetch(`/api/transactions/${editingTx.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      }), "failed to update transaction");
      await putTags(editingTx.id, tagIds);
    } else if (data.type === "transfer" && data.to_account_id) {
      await requireOk(await fetch("/api/transactions/transfer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          from_account_id: data.account_id,
          to_account_id: data.to_account_id,
          date: data.date,
          description: data.description,
          amount_fx: data.amount_fx,
        }),
      }), "failed to create transfer");
    } else {
      const res = await requireOk(await fetch("/api/transactions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      }), "failed to create transaction");
      if (tagIds.length > 0) {
        const created = (await res.json()) as { id: number };
        await putTags(created.id, tagIds);
      }
    }
  }

  function closeForm() {
    setFormOpen(false);
    setEditingTx(null);
    setEditAsTransfer(false);
  }

  async function handleSave(data: TransactionPayload, tagIds: number[]) {
   try {
    await saveTransaction(data, tagIds);
    closeForm();
    refreshAccounts();
    reload();
   } catch (error) {
    setImportMsg(`Error: ${error instanceof Error ? error.message : "Couldn't save the transaction. Please try again."}`);
    throw error;
   }
  }

  // One atomic request for the whole batch (tags ride along per row) -- a
  // 200-row import used to be 200+ sequential POSTs with a partial ledger on
  // any mid-loop failure.
  async function handleMultiSave(rows: BulkTransactionPayload[]) {
    try {
      await requireOk(await fetch("/api/transactions/bulk", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rows }),
      }), "failed to save transactions");
      setMultiFormOpen(false);
      refreshAccounts();
      reload();
    } catch (error) {
      setImportMsg(`Error: ${error instanceof Error ? error.message : "failed to save transactions"}`);
      throw error;
    }
  }

  function openAdd(type: "debit" | "credit" | "transfer") {
    setEditingTx(null);
    setEditAsTransfer(false);
    setNewTxType(type);
    setFormOpen(true);
  }

  function openEdit(tx: Transaction, asTransfer = false, suggestedId?: number) {
    setEditAsTransfer(asTransfer);
    setEditingTx({
      suggestedId,
      id: tx.id,
      account_id: tx.account_id,
      category_id: tx.category_id,
      date: tx.date,
      description: tx.description,
      amount_fx: tx.amount_fx,
      exchange_rate: tx.exchange_rate,
      type: tx.type,
      ...(tx.type === "transfer" && tx.transfer_group_id
        ? { transfer_group_id: tx.transfer_group_id, transfer_direction: tx.transfer_direction ?? null } : {}),
      exclude_from_reports: tx.exclude_from_reports,
      tag_ids: tx.tags.map((t) => t.id),
      imported: tx.imported === true,
      pending: tx.pending === true,
      account_name: tx.account_name,
      splits: tx.splits ?? [],
      split_suggestion: tx.split_suggestion?.category_ids ?? null,
    });
    setFormOpen(true);
  }

  // Split Transactions, from the row actions or the Usually split chip.
  // Saved through PATCH { splits }, so a Synced Desktop syncs the parts.
  const splitTarget = useMemo<SplitTarget | null>(() => splitTx && {
    date: splitTx.date, description: splitTx.description, amount_fx: splitTx.amount_fx, type: splitTx.type,
    currency: accounts.find((a) => a.id === splitTx.account_id)?.base_currency ?? "USD",
    account_name: splitTx.account_name, category_id: splitTx.category_id, splits: splitTx.splits,
  }, [splitTx]); // eslint-disable-line react-hooks/exhaustive-deps -- a snapshot per opening

  // Refresh a row from what the save returns. In the Needs review view the
  // row leaves (splitting is a person's choice, so it's reviewed).
  function applySplitResult(tx: Transaction, updated: Partial<Transaction>) {
    if (reviewOnly && updated.needs_review === false) {
      setTxList((prev) => prev.filter((item) => item.id !== tx.id));
      setTotal((prev) => Math.max(0, prev - 1));
    } else {
      const categoryId = updated.category_id ?? null;
      setTxList((prev) => prev.map((item) => (item.id === tx.id ? {
        ...item,
        splits: updated.splits ?? [],
        category_id: categoryId,
        category_name: categoryId == null ? null : categories.find((c) => c.id === categoryId)?.name ?? null,
        needs_review: updated.needs_review ?? item.needs_review,
        split_suggestion: null,
      } : item)));
    }
    setSplitTx(null);
  }

  async function handleSplitSave(parts: SplitPartInput[]) {
    if (!splitTx) return;
    const tx = splitTx;
    applySplitResult(tx, await saveSplit<Partial<Transaction>>(tx, parts));
  }

  async function handleUnsplit(categoryId: number | null) {
    if (!splitTx) return;
    const tx = splitTx;
    applySplitResult(tx, await removeSplit<Partial<Transaction>>(tx, categoryId));
  }

  // Possible duplicate: keep the imported row as its own transaction.
  async function keepBoth(tx: { id: number }) {
    try {
      await requireOk(await fetch(`/api/transactions/${tx.id}/keep-duplicate`, { method: "POST" }), "Couldn't keep the transaction");
      setTxList((prev) => prev.map((item) => (item.id === tx.id ? { ...item, possible_duplicate_of: null } : item)));
    } catch (error) {
      setImportMsg(`Error: ${error instanceof Error ? error.message : "Couldn't keep the transaction"}`);
    }
  }

  // Possible duplicate: drop the imported row (never the one it resembles).
  // On a Synced Desktop the delete syncs and Cloud won't import it again.
  async function discardImport(tx: { id: number; imported?: boolean }) {
    if (!tx.imported) return;
    if (!window.confirm("Discard this imported transaction? It won't be imported again. The other transaction stays.")) return;
    try {
      await requireOk(await fetch(`/api/transactions/${tx.id}/discard-import`, { method: "POST" }), "Couldn't discard the transaction");
      refreshAccounts();
      reload();
    } catch (error) {
      setImportMsg(`Error: ${error instanceof Error ? error.message : "Couldn't discard the transaction"}`);
    }
  }

  // One request for the loaded uncategorized rows' suggestions (never applied).
  useEffect(() => {
    const missing = txList.filter((tx) => tx.category_id == null && tx.type !== "transfer" && !isSplitTx(tx) &&
      !tx.split_suggestion && !tx.transfer_suggestion && !rowSuggestions.has(tx.id)).slice(0, 1000);
    if (missing.length === 0) return;
    let cancelled = false;
    void suggestMany(missing.map((tx) => ({
      description: tx.description, amount_cents: Math.round(Math.abs(tx.amount_fx) * 100),
      type: tx.type as "debit" | "credit", date: tx.date,
    }))).then((predictions) => {
      if (cancelled) return;
      setRowSuggestions((prev) => {
        const next = new Map(prev);
        missing.forEach((tx, i) => {
          const p = predictions[i];
          const ids = p ? [p.category_id, ...p.alternatives.map((a) => a.category_id)] : [];
          const unique = [...new Set(ids.filter((id): id is number => id != null))];
          next.set(tx.id, unique.map((id) => ({ category_id: id, p: 0 })));
        });
        return next;
      });
    });
    return () => { cancelled = true; };
    // rowSuggestions is read only to skip rows already asked about.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [txList]);

  // One click on a suggestion: set the category (a person's choice, which
  // also reviews an Unreviewed row; on a Synced Desktop it syncs).
  async function setRowCategory(tx: Transaction, categoryId: number) {
    setReviewBusy(true);
    try {
      await requireOk(await fetch(`/api/transactions/${tx.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          account_id: tx.account_id, category_id: categoryId, date: tx.date, description: tx.description,
          amount_fx: tx.amount_fx, exchange_rate: tx.exchange_rate, type: tx.type, exclude_from_reports: tx.exclude_from_reports,
        }),
      }), "Couldn't set the category");
      if (reviewOnly) {
        setTxList((prev) => prev.filter((item) => item.id !== tx.id));
        setTotal((prev) => Math.max(0, prev - 1));
      } else {
        const name = categories.find((c) => c.id === categoryId)?.name ?? null;
        setTxList((prev) => prev.map((item) => (item.id === tx.id
          ? { ...item, category_id: categoryId, category_name: name, category_source: "user", needs_review: false }
          : item)));
      }
    } catch (error) {
      setImportMsg(`Error: ${error instanceof Error ? error.message : "Couldn't set the category"}`);
    } finally {
      setReviewBusy(false);
    }
  }

  // "Always categorize like this": a rule drafted from the row, opened in the editor.
  async function startRuleFrom(txId: number) {
    try {
      setRuleDraft(await draftRuleFromTransaction(txId));
    } catch (error) {
      setImportMsg(`Error: ${error instanceof Error ? error.message : "Couldn't start a rule from this transaction"}`);
    }
  }

  function afterTransferChange(message: string) {
    setImportMsg(message);
    refreshAccounts();
    reload();
  }

  // Convert to Transfer, from Transfer in the edit form's Type (the row
  // menu's "Convert to transfer…" opens the form with it chosen). The edits
  // are saved first, then the row becomes a transfer leg. Every change goes
  // through the ledger, so on a Synced Desktop the legs sync to Cloud.
  // Errors stay in the form.
  async function saveAsTransfer(data: TransactionPayload, tagIds: number[], counterpartAccountId: number, counterpartTransactionId: number | null) {
    if (!editingTx) return;
    const id = editingTx.id;
    let saved = false;
    try {
      await saveTransaction(data, tagIds);
      saved = true;
      await convertToTransfer(id, counterpartAccountId, counterpartTransactionId);
    } catch (error) {
      if (saved) { refreshAccounts(); reload(); }
      throw error;
    }
    closeForm();
    afterTransferChange("Converted to a transfer.");
  }

  // Expense/Income in a transfer's edit form: the opened leg goes back.
  async function saveAsOrdinary() {
    if (!editingTx) return;
    await convertFromTransfer(editingTx.id);
    closeForm();
    afterTransferChange("Converted back. Pick a category for it.");
  }

  async function convertBack(id: number) {
    if (!window.confirm("Convert this transfer back to an expense/income? A transaction that was created for the other side is deleted; an existing one becomes an ordinary transaction again.")) return;
    closeForm();
    try {
      await convertFromTransfer(id);
      afterTransferChange("Converted back. Pick a category for it.");
    } catch (error) {
      setImportMsg(`Error: ${error instanceof Error ? error.message : "Couldn't convert the transfer back"}`);
    }
  }

  // A prediction alone must never post a transfer. Open the normal
  // conversion flow so the person can verify both accounts and the amount.
  function directionHint(tx: Transaction) {
    const id = tx.suggested_transfer_account_id;
    if (!id || tx.pending || tx.transfer_suggestion || tx.type === "transfer" || isSplitTx(tx)) return null;
    const account = accounts.find((a) => a.id === id && a.is_active !== false);
    if (!account) return null;
    return (
      <button type="button" disabled={reviewBusy}
        className="max-w-full rounded-full border border-dashed border-emerald-400 px-2 py-0.5 text-left text-xs text-emerald-700 [overflow-wrap:anywhere] dark:text-emerald-300"
        onClick={(e) => { e.stopPropagation(); openEdit(tx, true, id); }}>
        Usually a transfer {tx.type === "credit" ? "from" : "to"} {account.name}
      </button>
    );
  }

  // Transfer Matching chip: link both rows (both leave Needs review).
  async function linkSuggested(tx: { id: number; transfer_suggestion?: TransferSuggestion | null }) {
    const s = tx.transfer_suggestion;
    if (!s) return;
    setReviewBusy(true);
    try {
      await linkTransfer(tx.id, s.counterpart_transaction_id);
      const gone = new Set([tx.id, s.counterpart_transaction_id]);
      if (reviewOnly) {
        const removed = txList.filter((item) => gone.has(item.id)).length;
        setTxList((prev) => prev.filter((item) => !gone.has(item.id)));
        setTotal((prev) => Math.max(0, prev - removed));
      } else {
        reload();
      }
      refreshAccounts();
    } catch (error) {
      setImportMsg(`Error: ${error instanceof Error ? error.message : "Couldn't link the transfer"}`);
    } finally {
      setReviewBusy(false);
    }
  }

  async function dismissSuggested(tx: { id: number; transfer_suggestion?: TransferSuggestion | null }) {
    const s = tx.transfer_suggestion;
    if (!s) return;
    try {
      await dismissTransfer(tx.id, s.counterpart_transaction_id);
      const pair = new Set([tx.id, s.counterpart_transaction_id]);
      setTxList((prev) => prev.map((item) => (pair.has(item.id) && item.transfer_suggestion &&
        pair.has(item.transfer_suggestion.counterpart_transaction_id) ? { ...item, transfer_suggestion: null, suggested_transfer_account_id: null } : item)));
    } catch (error) {
      setImportMsg(`Error: ${error instanceof Error ? error.message : "Couldn't dismiss the suggestion"}`);
    }
  }

  function openEditTransfer(from: Transaction, to: Transaction) {
    if (!from.transfer_group_id) {
      setImportMsg("This legacy transfer is incomplete and cannot be edited safely.");
      return;
    }
    setEditAsTransfer(false);
    setEditingTx({
      id: from.id,
      account_id: from.account_id,
      to_account_id: to.account_id,
      transfer_group_id: from.transfer_group_id,
      transfer_direction: from.transfer_direction ?? null,
      category_id: null,
      date: from.date,
      description: from.description,
      amount_fx: from.amount_fx,
      exchange_rate: from.exchange_rate,
      type: "transfer",
      exclude_from_reports: false,
      tag_ids: [],
    });
    setFormOpen(true);
  }

  // Flip the report-exclusion flag. Re-sends the full row so the server sees no
  // account/amount/type change → zero balance delta; only the flag updates.
  async function handleToggleExclude(tx: Transaction) {
    try {
      await requireOk(await fetch(`/api/transactions/${tx.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          account_id: tx.account_id, category_id: tx.category_id, date: tx.date,
          description: tx.description, amount_fx: tx.amount_fx, exchange_rate: tx.exchange_rate,
          amount_usd: tx.amount_usd, type: tx.type, exclude_from_reports: !tx.exclude_from_reports,
        }),
      }), "Couldn't update report inclusion.");
      if (filterExcluded) { void reload(); return; }
      setTxList((prev) => prev.map((t) => (t.id === tx.id ? { ...t, exclude_from_reports: !t.exclude_from_reports } : t)));
    } catch {
      setImportMsg("Error: Couldn't update report inclusion. Please try again.");
    }
  }

  // Approve (clear needs_review on) one row; on a Synced Desktop the change
  // syncs to Balance Cloud like any other edit.
  async function handleApprove(tx: { id: number }) {
    setReviewBusy(true);
    try {
      await requireOk(await fetch("/api/transactions/review", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: [tx.id] }),
      }), "Couldn't approve the transaction.");
      if (reviewOnly) {
        setTxList((prev) => prev.filter((t) => t.id !== tx.id));
        setTotal((n) => Math.max(0, n - 1));
      } else {
        setTxList((prev) => prev.map((t) => (t.id === tx.id ? { ...t, needs_review: false } : t)));
      }
      setSelectedIds((prev) => { const next = new Set(prev); next.delete(tx.id); return next; });
      void refreshReviewCount();
    } catch (error) {
      setImportMsg(`Error: ${error instanceof Error ? error.message : "Couldn't approve the transaction."}`);
    } finally {
      setReviewBusy(false);
    }
  }

  // Approve many rows at once: the picked ones, or every row needing review.
  // Each change syncs to Balance Cloud on a Synced Desktop.
  async function approveMany(body: { ids: number[] } | { all: true }, fallback: string) {
    setReviewBusy(true);
    try {
      const r = await requireOk(await fetch("/api/transactions/review", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }), fallback);
      const d = await r.json().catch(() => ({}));
      const n = Number.isInteger(d?.reviewed) ? d.reviewed : 0;
      setImportMsg(`Approved ${n} transaction${n === 1 ? "" : "s"}.`);
      setSelectedIds(new Set());
      void reload();
    } catch (error) {
      setImportMsg(`Error: ${error instanceof Error ? error.message : fallback}`);
    } finally {
      setReviewBusy(false);
    }
  }

  function approveAll() {
    if (reviewCount > APPROVE_ALL_CONFIRM_OVER &&
      !window.confirm(`Approve all ${reviewCount} transactions that need review?`)) return;
    void approveMany({ all: true }, "Couldn't approve the transactions.");
  }

  async function handleDelete(ids: number[]) {
    try {
      if (ids.length === 0) return;
      if (!confirm("Delete this transaction? Linked transfer entries are removed together.")) return;
      await requireOk(await fetch(`/api/transactions/${ids[0]}`, { method: "DELETE" }), "failed to delete transaction");
      closeForm();
      refreshAccounts();
      reload();
    } catch {
      setImportMsg("Error: Couldn't delete the transaction. Please try again.");
    }
  }

  async function handleTagChange(txId: number, tagIds: number[]) {
    try {
      await requireOk(await fetch(`/api/tags/transaction/${txId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tag_ids: tagIds }),
      }), "Couldn't update labels.");
      setTxList((prev) =>
        prev.map((tx) =>
          tx.id === txId ? { ...tx, tags: allTags.filter((t) => tagIds.includes(t.id)) } : tx
        )
      );
    } catch {
      setImportMsg("Error: Couldn't update labels. Please try again.");
    }
  }

  function dedupeAgainstExisting(parsed: ReturnType<typeof parseFormatACsv>, defAccId: string | undefined, existing: Transaction[]) {
    if (!defAccId) return { rows: parsed, skipped: 0, warnings: parsed.map(() => null) };
    const accIdNum = Number(defAccId);
    const sameAccount = existing.filter(t => t.account_id === accIdNum);
    const { rows, skipped } = dedupeRows(parsed, sameAccount, 0);
    // Flag (don't drop) cross-account potential duplicates within ±5 days.
    const otherAccounts = existing.filter(t => t.account_id !== accIdNum);
    const warnings = findPotentialDupes(rows, otherAccounts, 5);
    return { rows, skipped, warnings };
  }

  // Categorizer prefill for imported rows: a confident prediction fills the
  // category; otherwise its top guesses become chips on the row. The user
  // still reviews every row in the bulk form before anything is saved.
  async function suggestCategoriesFor(rows: { description: string; amount: string; type: "debit" | "credit"; date: string }[], accountId?: string) {
    const predictions = await suggestMany(rows.map((row) => ({
      description: row.description,
      amount_cents: Math.round(Math.abs(Number(row.amount) || 0) * 100),
      type: row.type,
      ...(/^\d{4}-\d{2}-\d{2}$/.test(row.date) ? { date: row.date } : {}),
    })), Number(accountId) || undefined);
    return predictions.map((p, i) => {
      const fits = (id: number) => {
        const c = categories.find((x) => x.id === id);
        return !!c && fitsType(c, rows[i].type);
      };
      const confident = p?.category_id != null && fits(p.category_id) ? p.category_id : null;
      return {
        category_id: confident,
        alternatives: p && confident == null ? p.alternatives.map((a) => a.category_id).filter(fits).slice(0, 3) : [],
      };
    });
  }

  async function handleCsvImport(e: React.ChangeEvent<HTMLInputElement>, parse: typeof parseFormatACsv) {
    const input = e.currentTarget;
    const file = input.files?.[0];
    if (!file) return;
    setImporting(true);
    setImportMsg(null);
    try {
      if (file.size > MAX_CSV_FILE_BYTES) throw new Error("CSV files must be 10 MB or smaller.");
      const text = await file.text();
      const parsed = parse(text);
      const defAccId = singleSelectedAccountId
        ? String(singleSelectedAccountId)
        : findDefaultAccountId(accounts) || undefined;
      if (parsed.length === 0) {
        setImportMsg("No valid transactions were found in that file.");
        return;
      }
      const existingResponse = await requireOk(
        await fetch("/api/transactions?limit=-1"),
        "failed to check existing transactions",
      );
      const existingBody = await existingResponse.json() as { rows?: Transaction[] };
      const existing = Array.isArray(existingBody.rows) ? existingBody.rows : [];
      const { rows, skipped, warnings } = dedupeAgainstExisting(parsed, defAccId, existing);
      if (skipped > 0) setImportMsg(`${skipped} duplicate${skipped > 1 ? "s" : ""} skipped`);
      if (rows.length === 0) return;
      const suggestions = await suggestCategoriesFor(rows, defAccId);
      setImportedRows(rows.map((r, i) => ({
        ...r,
        account_id: defAccId,
        category_id: suggestions[i]?.category_id ?? null,
        suggested_category_ids: suggestions[i]?.alternatives ?? [],
        dupe_warning: warnings[i] ?? null,
      })));
      setMultiFormOpen(true);
    } catch (error) {
      setImportMsg(`Error: ${error instanceof Error ? error.message : "Couldn't read that CSV file."}`);
    } finally {
      setImporting(false);
      input.value = "";
    }
  }

  const handleFormatAImport = (e: React.ChangeEvent<HTMLInputElement>) => handleCsvImport(e, parseFormatACsv);
  const handleFormatBImport = (e: React.ChangeEvent<HTMLInputElement>) => handleCsvImport(e, parseFormatBCsv);

  async function handleBudgetAppImport(e: React.ChangeEvent<HTMLInputElement>) {
    const input = e.currentTarget;
    const file = input.files?.[0];
    if (!file) return;
    setImporting(true);
    setImportMsg(null);
    try {
      if (file.size > MAX_CSV_FILE_BYTES) throw new Error("CSV files must be 10 MB or smaller.");
      const csv_text = await file.text();
      const res = await fetch("/api/transactions/import-budget-app", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ csv_text }),
      });
      const json = await res.json() as { imported?: number; skipped?: number; unmapped?: string[]; error?: string };
      if (!res.ok) throw new Error(json.error ?? "Couldn't import that CSV file.");
      const msg = `Imported ${json.imported} transactions${json.skipped ? `, ${json.skipped} skipped` : ""}`;
      setImportMsg(json.unmapped?.length ? `${msg}. Unmapped: ${json.unmapped.join(", ")}` : msg);
      await refreshAccounts();
      reload();
    } catch (error) {
      setImportMsg(`Error: ${error instanceof Error ? error.message : "Couldn't import that CSV file."}`);
    } finally {
      setImporting(false);
      input.value = "";
    }
  }

  const hasFilters = selectedAccountIds.size > 0 || selectedCategoryIds.size > 0 || uncategorizedOnly
    || selectedTypes.size > 0 || !!dateFrom || !!dateTo || !!filterAmountMin || !!filterAmountExact || !!filterAmountMax
    || filterTagId !== "all" || filterExcluded || filterRecent || reviewOnly;

  // Number of distinct active filter groups -- shown as a badge on the Filter button.
  const activeFilterCount =
    (selectedAccountIds.size > 0 ? 1 : 0) +
    (uncategorizedOnly || selectedCategoryIds.size > 0 ? 1 : 0) +
    (selectedTypes.size > 0 ? 1 : 0) +
    (dateFrom || dateTo ? 1 : 0) +
    (filterAmountMin || filterAmountExact || filterAmountMax ? 1 : 0) +
    (filterTagId !== "all" ? 1 : 0) +
    (filterExcluded ? 1 : 0) +
    (filterRecent ? 1 : 0) +
    (reviewOnly ? 1 : 0);

  function clearFilters() {
    setSelectedAccountIds(new Set());
    setSelectedCategoryIds(new Set());
    setUncategorizedOnly(false);
    setSelectedTypes(new Set());
    setDatePreset("all");
    setDateFrom("");
    setDateTo("");
    setFilterAmountMin("");
    setFilterAmountExact("");
    setFilterAmountMax("");
    setFilterTagId("all");
    setFilterExcluded(false);
    setFilterRecent(false);
    setReviewOnly(false);
  }

  function clearFiltersAndSearch() {
    clearFilters();
    setSearch("");
  }

  return (
    <div className="min-h-screen bg-background">
      <input ref={formatAFileRef} type="file" accept=".csv" className="hidden" onChange={handleFormatAImport} />
      <input ref={formatBFileRef} type="file" accept=".csv" className="hidden" onChange={handleFormatBImport} />
      <input ref={budgetAppFileRef} type="file" accept=".csv" className="hidden" onChange={handleBudgetAppImport} />

      {/* Sticky header + filter bar. It sticks below the top nav bar (h-14).
          The bar spans full width (border) but its content is centered to the page width. */}
      <div className="sticky top-14 z-20 bg-background border-b">
        <div className="mx-auto w-full max-w-6xl 2xl:max-w-[96rem] px-4 sm:px-6 pt-3 pb-2 space-y-2">

        {/* Optional context line: the selected account's balance */}
        {selectedAccountIds.size === 1 && (() => {
          const acc = accounts.find(a => a.id === [...selectedAccountIds][0]);
          if (!acc) return null;
          const val = acc.account_type === "RSU" && acc.market_value != null
            ? acc.market_value
            : acc.balance_usd;
          return (
            <p className="text-sm text-muted-foreground truncate">
              {acc.name}&nbsp;&nbsp;&nbsp;&nbsp;{USD.format(val)}
            </p>
          );
        })()}

        {/* Toolbar -- one horizontal line: Filter · Clear · Search · Add · Add Multiple · Bulk Import.
            The search flexes (min-w-0 flex-1) and every button is shrink-0, so nothing ever wraps
            to a second line on any width; the search just narrows to make room. Below 1024px
            Add, Add Multiple and Bulk Import share one Add ▾ menu. */}
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" className="shrink-0 px-2 sm:px-3" onClick={() => setFilterOpen(true)}
            title={t("tx.filter")}>
            <SlidersHorizontal className="w-4 h-4 sm:mr-1" /> <span className="sr-only sm:not-sr-only">{t("tx.filter")}</span>
            {activeFilterCount > 0 && (
              <span className="ml-1.5 inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-semibold text-primary-foreground">
                {activeFilterCount}
              </span>
            )}
          </Button>
          {(hasFilters || !!search.trim()) && (
            <Button variant="ghost" size="sm" onClick={clearFiltersAndSearch} className="shrink-0 px-2 text-muted-foreground" aria-label="Clear filters and search">
              <X className="w-4 h-4 sm:mr-1" /> <span className="hidden sm:inline">Clear</span>
            </Button>
          )}
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t("tx.searchPlaceholder")}
              className="h-9 w-full pl-8"
            />
          </div>

          {isCompact ? (
            <Popover open={addMenuOpen} onOpenChange={setAddMenuOpen}>
              <PopoverTrigger asChild>
                <Button size="sm" className="shrink-0 gap-1 px-2 sm:px-3"
                  aria-label={isPhone ? t("common.add") : undefined}>
                  <Plus className="w-4 h-4" /> <span className="hidden sm:inline">{t("common.add")}</span>
                  <ChevronDown className="w-4 h-4" />
                </Button>
              </PopoverTrigger>
              <PopoverContent className="p-1 w-52" align="end">
                <button onClick={() => { setAddMenuOpen(false); openAdd("debit"); }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm rounded hover:bg-muted">
                  <Plus className="h-3.5 w-3.5 text-muted-foreground" /> {t("tx.addTransaction")}
                </button>
                <button onClick={() => { setAddMenuOpen(false); setMultiFormOpen(true); }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm rounded hover:bg-muted">
                  <Plus className="h-3.5 w-3.5 text-muted-foreground" /> {t("tx.addMultiple")}
                </button>
                <button disabled={importing} onClick={() => { setAddMenuOpen(false); setBulkImportOpen(true); }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm rounded hover:bg-muted disabled:opacity-50">
                  <Upload className="h-3.5 w-3.5 text-muted-foreground" /> {t("tx.bulkImport")}…
                </button>
              </PopoverContent>
            </Popover>
          ) : (
            <>
              <Button size="sm" className="shrink-0" onClick={() => openAdd("debit")}>
                <Plus className="w-4 h-4 mr-1" /> {t("common.add")}
              </Button>
              <Button size="sm" variant="outline" className="shrink-0" onClick={() => setMultiFormOpen(true)}>
                <Plus className="w-4 h-4 mr-1" /> {t("tx.addMultiple")}
              </Button>
              <Button variant="outline" size="sm" className="shrink-0" disabled={importing} onClick={() => setBulkImportOpen(true)}>
                <Upload className="w-4 h-4 mr-1" /> {t("tx.bulkImport")}
              </Button>
            </>
          )}

          {/* Accounts drawer trigger -- only below xl (1280px), where the persistent rail is hidden. */}
          <Button variant="outline" size="sm" className="shrink-0 px-2 xl:hidden"
            onClick={() => setAccountsDrawerOpen(true)} aria-label="Accounts">
            <Wallet className="w-4 h-4" />
          </Button>
        </div>

        {/* Review bar: [Needs review N | ✓ Approve all] on the left, Approve
            selected, the explanation, and (Desktop) Match Amazon orders. Below
            1280px the explanation moves to its own line under the buttons
            instead of squeezing between them. */}
        {(reviewCount > 0 || reviewOnly || desktopBridge) && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm">
            {(reviewCount > 0 || reviewOnly) && (
              <div role="group" aria-label="Review" className="inline-flex shrink-0 items-center">
                <Button size="sm" variant={reviewOnly ? "default" : "outline"} aria-pressed={reviewOnly}
                  className={cn(reviewOnly && "rounded-r-none")}
                  onClick={() => setReviewOnly((v) => !v)}>
                  <Inbox className="w-4 h-4 mr-1" /> {t("tx.needsReview")}
                  <span className={cn(
                    "ml-1.5 inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1 text-[10px] font-semibold",
                    reviewOnly ? "bg-primary-foreground text-primary" : "bg-primary text-primary-foreground",
                  )}>
                    {reviewCount}
                  </span>
                </Button>
                {reviewOnly && (
                  <Button size="sm" className="rounded-l-none border-l border-primary-foreground/30"
                    disabled={reviewBusy || reviewCount === 0} onClick={approveAll}>
                    <Check className="w-4 h-4 mr-1" /> Approve all
                  </Button>
                )}
              </div>
            )}
            {reviewOnly && !isPhone && selectedIds.size > 0 && (
              <Button size="sm" variant="outline" className="shrink-0" disabled={reviewBusy}
                onClick={() => void approveMany({ ids: [...selectedIds] }, "Couldn't approve the selected transactions.")}>
                Approve selected ({selectedIds.size})
              </Button>
            )}
            {(reviewCount > 0 || reviewOnly) && (
              <span className="order-last hidden basis-full text-xs text-muted-foreground sm:inline xl:order-none xl:min-w-64 xl:flex-1 xl:basis-0">Imported from your bank and not yet approved. Already counted in balances and reports.</span>
            )}
            {desktopBridge && (
              <Button size="sm" variant="outline" className="ml-auto shrink-0"
                onClick={() => setAmazonMatchRequest((n) => n + 1)}>
                <ShoppingBag className="w-4 h-4 mr-1" /> Match Amazon orders
              </Button>
            )}
          </div>
        )}

        </div>
      </div>

      {/* Content. Extra bottom padding on mobile so the FAB never covers the last row. */}
      <div className="mx-auto w-full max-w-6xl 2xl:max-w-[96rem] px-4 sm:px-6 pt-4 pb-24 md:pb-4">
        {/* First-run checklist: only once both initial fetches settled and no
            filters are active (a filtered-to-empty ledger is not a new household). */}
        {accountsLoaded && !loadingTx && cloudStatus && !cloudStatus.connecting && !hasFilters && !search.trim() && (
          <OnboardingChecklist
            accountCount={accounts.length}
            transactionCount={total}
            isCloudProfile={cloudStatus.mode === "cloud"}
            onSampleLoaded={() => { refreshAccounts(); reload(); }}
          />
        )}
        {/* Encryption is opt-in, so the offer (and the macOS Keychain prompt it
            raises) waits until there is a ledger and the checklist is done. */}
        {accountsLoaded && !loadingTx && (
          <EncryptionPrompt hasLedgerData={accounts.length > 0 && total > 0} />
        )}
        {/* Desktop-only: offers to match bank-imported Amazon charges to orders. */}
        <AmazonImportBanner categories={categories} matchRequest={amazonMatchRequest}
          onUpdated={() => { refreshAccounts(); reload(); }} />
        {importMsg && (
          <div role={importMsg.startsWith("Error") ? "alert" : "status"} className={cn(
            "mb-3 flex items-start justify-between gap-3 rounded-lg border px-3 py-2 text-sm",
            importMsg.startsWith("Error")
              ? "border-red-300 bg-red-50 text-red-700 dark:border-red-900 dark:bg-red-950/30 dark:text-red-300"
              : "border-green-300 bg-green-50 text-green-700 dark:border-green-900 dark:bg-green-950/30 dark:text-green-300",
          )}>
            <span>{importMsg}</span>
            <button onClick={() => setImportMsg(null)} aria-label="Dismiss" className="shrink-0 opacity-70 hover:opacity-100">
              <X className="h-4 w-4" />
            </button>
          </div>
        )}
        {transactionError && (
          <div role="alert" className="mb-3 flex items-center justify-between gap-3 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/30 dark:text-red-300">
            <span>{transactionError}</span>
            <button type="button" onClick={reload} className="shrink-0 font-medium underline underline-offset-2">Try again</button>
          </div>
        )}
        {metadataError && (
          <div role="alert" className="mb-3 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/30 dark:text-red-300">
            {metadataError}
          </div>
        )}

        <div className="xl:flex xl:gap-5 xl:items-start">
          <div className="flex-1 min-w-0">
            {transactionError && txList.length === 0 ? null : loadingTx && txList.length === 0 ? (
              <div className="rounded-lg border divide-y">
                {Array.from({ length: 8 }).map((_, i) => (
                  <div key={i} className="flex items-center gap-3 px-4 py-3">
                    <Skeleton className="h-10 w-10 shrink-0 rounded-full" />
                    <div className="min-w-0 flex-1 space-y-2">
                      <Skeleton className="h-3.5 w-1/3" />
                      <Skeleton className="h-3 w-1/2" />
                    </div>
                    <Skeleton className="h-4 w-16 shrink-0" />
                  </div>
                ))}
              </div>
            ) : displayRows.length === 0 ? (
              <div className="rounded-lg border px-6 py-12 text-center">
                {hasFilters ? (
                  <p className="text-sm text-muted-foreground">{t("tx.emptyFiltered")}</p>
                ) : (
                  <div className="space-y-3">
                    <p className="text-sm text-muted-foreground">{t("tx.emptyNoFilters")}</p>
                    <Button size="sm" onClick={() => openAdd("debit")}>
                      <Plus className="mr-1 h-4 w-4" /> {t("tx.addTransaction")}
                    </Button>
                  </div>
                )}
              </div>
            ) : (
              <>
                {/* Table view (>= 768px; compact below 1024px) */}
                {!isPhone && (
                <div className="rounded-lg border overflow-x-auto">
                  <Table className="[&_td]:px-2.5 [&_th]:px-2.5">
                    <TableHeader>
                      <TableRow>
                        {reviewOnly && (() => {
                          const selectable = txList.filter((tx) => tx.needs_review);
                          const all = selectable.length > 0 && selectable.every((tx) => selectedIds.has(tx.id));
                          return (
                            <TableHead className="w-8 pr-0">
                              <input type="checkbox" className="h-4 w-4 align-middle" aria-label="Select all shown"
                                checked={all}
                                onChange={() => setSelectedIds(all ? new Set() : new Set(selectable.map((tx) => tx.id)))} />
                            </TableHead>
                          );
                        })()}
                        <TableHead className="whitespace-nowrap">{t("tx.col.date")}</TableHead>
                        <TableHead className="text-right whitespace-nowrap">{t("tx.col.amount")}</TableHead>
                        <TableHead className={isCompactTable ? undefined : "w-[45%]"}>{t("tx.col.category")}</TableHead>
                        {!isCompactTable && <>
                          <TableHead className="whitespace-nowrap">{t("tx.col.account")}</TableHead>
                          <TableHead>{t("tx.col.labels")}</TableHead>
                          <TableHead className="whitespace-nowrap">{t("tx.col.type")}</TableHead>
                        </>}
                        <TableHead className="w-px" />
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {displayRows.map((row) => {
                        if (row.kind === "pair") {
                          const { from, to } = row;
                          const pairActions: RowAction[] = [
                            ...(from.transfer_group_id ? [{ label: "Convert back to expense/income", ariaLabel: "Convert transfer back to expense/income",
                              icon: <Undo2 />, onSelect: () => void convertBack(from.id) }] : []),
                            { label: "Delete", ariaLabel: "Delete transfer", icon: <Trash2 />, destructive: true, onSelect: () => handleDelete([from.id]) },
                          ];
                          const pairAccounts = `${from.account_name} → ${to.account_name}`;
                          return (
                            <TableRow key={`pair-${from.id}`} className="group">
                              {reviewOnly && <TableCell className="w-8 pr-0" />}
                              <TableCell className="text-sm tabular-nums text-muted-foreground whitespace-nowrap">
                                {formatDate(from.date)}
                                {isCompactTable && (
                                  <div className="max-w-[10rem] truncate text-xs" title={pairAccounts}>{pairAccounts}</div>
                                )}
                              </TableCell>
                              <TableCell className="text-right text-sm font-semibold tabular-nums whitespace-nowrap"
                                aria-label={`${t("txType.transfer")} ${USD.format(from.amount_usd)}`}>
                                {isCompactTable && <TransferIcon />}
                                {USD.format(from.amount_usd)}
                              </TableCell>
                              <TableCell className="text-sm">
                                <div>{t("txType.transfer")}</div>
                                {from.description && (
                                  <div className="line-clamp-1 break-words text-xs text-muted-foreground" title={from.description}>{from.description}</div>
                                )}
                              </TableCell>
                              {!isCompactTable && <>
                                <TableCell className="text-sm text-muted-foreground">
                                  <div className="max-w-[10rem] 2xl:max-w-[16rem] break-words">{pairAccounts}</div>
                                </TableCell>
                                <TableCell />
                                <TableCell>
                                  <Badge variant="outline" className="text-xs">{t("txType.transfer")}</Badge>
                                </TableCell>
                              </>}
                              <TableCell className="w-px">
                                {isCompactTable ? (
                                  <div className="flex items-center justify-end">
                                    <RowActionsMenu label={`More actions for ${from.description || "transfer"}`} actions={[
                                      { label: "Edit", ariaLabel: "Edit transfer", icon: <Pencil />, onSelect: () => openEditTransfer(from, to) },
                                      ...pairActions,
                                    ]} />
                                  </div>
                                ) : (
                                  <div className="flex items-center justify-end gap-0.5">
                                    <Button aria-label="Edit transfer" variant="ghost" size="icon" className="h-7 w-7" onClick={() => openEditTransfer(from, to)}>
                                      <Pencil className="w-3.5 h-3.5" />
                                    </Button>
                                    <RowActionsMenu label={`More actions for ${from.description || "transfer"}`} actions={pairActions} />
                                  </div>
                                )}
                              </TableCell>
                            </TableRow>
                          );
                        }

                        const { tx } = row;
                        const catText = categoryText(tx, t("txType.transfer"));
                        const moreActions: RowAction[] = [
                          ...(tx.type !== "transfer" ? [
                            { label: "Always categorize like this", ariaLabel: `Always categorize like this: ${tx.description || "transaction"}`,
                              icon: <Wand2 />, onSelect: () => startRuleFrom(tx.id) },
                            { label: isSplitTx(tx) ? "Edit split" : "Split",
                              ariaLabel: `${isSplitTx(tx) ? "Edit split of" : "Split"} ${tx.description || "transaction"}`,
                              icon: <Split />, onSelect: () => setSplitTx(tx) },
                          ] : []),
                          ...(tx.type !== "transfer" && !isSplitTx(tx) && !tx.pending ? [
                            { label: "Convert to transfer…", ariaLabel: `Convert ${tx.description || "transaction"} to a transfer`,
                              icon: <ArrowLeftRight />, onSelect: () => openEdit(tx, true) },
                          ] : []),
                          ...(tx.type === "transfer" && tx.transfer_group_id ? [
                            { label: "Convert back to expense/income", ariaLabel: `Convert ${tx.description || "transfer"} back to expense/income`,
                              icon: <Undo2 />, onSelect: () => void convertBack(tx.id) },
                          ] : []),
                          ...(tx.type !== "transfer" ? [
                            { label: tx.exclude_from_reports ? "Include in reports" : "Exclude from reports",
                              ariaLabel: tx.exclude_from_reports ? "Include transaction in reports" : "Exclude transaction from reports",
                              icon: <EyeOff />, onSelect: () => handleToggleExclude(tx) },
                          ] : []),
                          { label: "Delete", ariaLabel: "Delete transaction", icon: <Trash2 />, destructive: true, onSelect: () => handleDelete([tx.id]) },
                        ];
                        return (
                          <TableRow key={tx.id} className={cn("group", tx.exclude_from_reports && "opacity-60")}>
                            {reviewOnly && (
                              <TableCell className="w-8 pr-0">
                                {tx.needs_review && (
                                  <input type="checkbox" className="h-4 w-4 align-middle"
                                    aria-label={`Select ${tx.description || "transaction"}`}
                                    checked={selectedIds.has(tx.id)} onChange={() => toggleSelected(tx.id)} />
                                )}
                              </TableCell>
                            )}
                            <TableCell className="text-sm tabular-nums text-muted-foreground whitespace-nowrap">
                              {formatDate(tx.date)}
                              {/* Compact: the account is a second line under the date. */}
                              {isCompactTable && (
                                <div className="max-w-[10rem] truncate text-xs" title={accountLabel(tx) ?? undefined}>{accountLabel(tx)}</div>
                              )}
                            </TableCell>
                            <TableCell
                              aria-label={`${t(`txType.${tx.type}`)} ${USD.format(tx.amount_usd)}`}
                              className={cn(
                                "text-right text-sm font-semibold tabular-nums whitespace-nowrap",
                                txAmountClass(tx.type)
                              )}>
                              {/* Compact has no Type column: colour and sign tell expense
                                  from income, and a transfer gets the ⇄ icon. */}
                              {isCompactTable && tx.type === "transfer" && <TransferIcon />}
                              {txSign(tx.type)}{USD.format(tx.amount_usd)}
                            </TableCell>
                            <TableCell className="text-sm">
                              {/* Category is the primary line ("Uncategorized", muted, when there is
                                  none: a payee such as "Amazon" must never read as a category);
                                  the merchant/note (description) is the secondary line. */}
                              <div className="line-clamp-2 break-words">
                                {catText
                                  ? catText
                                  : <span className="text-muted-foreground">{t("tx.uncategorized")}</span>}
                              </div>
                              <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
                                {tx.description && (
                                  <span className="min-w-0 max-w-full text-xs text-muted-foreground line-clamp-1 break-all" title={tx.description}>{tx.description}</span>
                                )}
                                <SplitBadge tx={tx} />
                                <ImportBadges tx={tx} t={t} duplicate={false} />
                                <WhyCategory tx={tx} />
                                <TransferChip tx={tx} onLink={linkSuggested} onDismiss={dismissSuggested} disabled={reviewBusy} compact />
                                {directionHint(tx)}
                                <UsuallySplitChip tx={tx} onOpen={() => setSplitTx(tx)} disabled={reviewBusy} compact />
                                <DuplicateActions tx={tx} t={t} onKeep={keepBoth} onDiscard={discardImport} />
                                <SuggestionChips tx={tx} suggestions={rowSuggestions.get(tx.id)} categories={categories}
                                  onPick={setRowCategory} disabled={reviewBusy} compact />
                                {tx.exclude_from_reports && (
                                  <Badge variant="outline" className="text-[10px] gap-1 text-amber-600 border-amber-300">
                                    <EyeOff className="w-2.5 h-2.5" /> {t("tx.notInReports")}
                                  </Badge>
                                )}
                                {/* Compact: the Labels column folds in here (edited in the
                                    edit sheet). */}
                                {isCompactTable && tx.tags.map((tag) => (
                                  <span key={tag.id} className={cn("max-w-[8rem] truncate rounded-full px-2 text-[10px] leading-4", tagColor(tag.id))}
                                    title={tag.name}>
                                    {tag.name}
                                  </span>
                                ))}
                              </div>
                            </TableCell>
                            {!isCompactTable && <>
                              <TableCell className="text-sm text-muted-foreground">
                                {/* A block with a max width: a table cell ignores max-width. */}
                                <div className="max-w-[10rem] 2xl:max-w-[16rem] truncate" title={accountLabel(tx) ?? undefined}>{accountLabel(tx)}</div>
                              </TableCell>
                              <TableCell className="w-[180px] max-w-[180px]">
                                <TagPicker
                                  singleLine
                                  allTags={allTags}
                                  selectedIds={tx.tags.map((t) => t.id)}
                                  onChange={(ids) => handleTagChange(tx.id, ids)}
                                  onCreate={createTag}
                                />
                              </TableCell>
                              <TableCell>
                                <Badge variant="outline" className="text-xs">
                                  {t(`txType.${tx.type}`)}
                                </Badge>
                              </TableCell>
                            </>}
                            <TableCell className="w-px">
                              {isCompactTable ? (
                                // Compact: just ⋯ (Approve first, then Edit), plus the small
                                // ✓ on a row that needs review.
                                <div className="flex items-center justify-end gap-0.5">
                                  <ApproveButton tx={tx} t={t} onApprove={handleApprove} disabled={reviewBusy} />
                                  <RowActionsMenu label={`More actions for ${tx.description || "transaction"}`} actions={[
                                    ...(tx.needs_review ? [{ label: t("tx.approve"), ariaLabel: `Approve ${tx.description || "transaction"}`,
                                      icon: <Check />, disabled: reviewBusy, onSelect: () => void handleApprove(tx) }] : []),
                                    { label: "Edit", ariaLabel: "Edit transaction", icon: <Pencil />, onSelect: () => openEdit(tx) },
                                    ...moreActions,
                                  ]} />
                                </div>
                              ) : (
                                /* At most Edit plus [Approve | ⋯]: everything else is in the ⋯ menu,
                                   so the row never forces the table to scroll sideways. */
                                <div className="flex items-center justify-end gap-0.5">
                                  <Button aria-label="Edit transaction" variant="ghost" size="icon" className="h-7 w-7" onClick={() => openEdit(tx)}>
                                    <Pencil className="w-3.5 h-3.5" />
                                  </Button>
                                  <div className={cn("flex items-center", tx.needs_review && "rounded-md border")}>
                                    <ApproveButton tx={tx} t={t} onApprove={handleApprove} disabled={reviewBusy} />
                                    <RowActionsMenu label={`More actions for ${tx.description || "transaction"}`} actions={moreActions} />
                                  </div>
                                </div>
                              )}
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
                )}

                {/* List view (< 768px): tappable rows open the edit form */}
                {isPhone && (
                <div className="rounded-lg border divide-y">
                  {(() => {
                    // Rows are date-desc; insert a date-group header whenever the day
                    // changes ("Today" / "Yesterday" / "12 Jun 2025").
                    let lastDate: string | null = null;
                    const out: React.ReactNode[] = [];
                    for (const row of displayRows) {
                      const rowDate = row.kind === "pair" ? row.from.date : row.tx.date;
                      if (rowDate !== lastDate) {
                        lastDate = rowDate;
                        out.push(
                          <div key={`h-${rowDate}`} className="bg-muted/40 px-4 py-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                            {dateGroupLabel(rowDate)}
                          </div>,
                        );
                      }
                      if (row.kind === "pair") {
                        const { from, to } = row;
                        out.push(
                          <button
                            key={`m-pair-${from.id}`}
                            onClick={() => openEditTransfer(from, to)}
                            className="flex w-full items-center gap-3 px-4 py-2.5 text-left min-h-[44px] active:bg-muted"
                          >
                            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-secondary text-muted-foreground">
                              <ArrowLeftRight className="h-4 w-4" />
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-sm font-medium">{from.description || t("txType.transfer")}</div>
                              <div className="truncate text-xs text-muted-foreground">{from.account_name} → {to.account_name}</div>
                            </div>
                            <div className="shrink-0 whitespace-nowrap text-base font-semibold tabular-nums"
                              aria-label={`${t("txType.transfer")} ${USD.format(from.amount_usd)}`}>
                              {USD.format(from.amount_usd)}
                            </div>
                          </button>,
                        );
                        continue;
                      }
                      const { tx } = row;
                      const catText = categoryText(tx, t("txType.transfer"));
                      const monoLabel = catText || tx.description || t("tx.uncategorized");
                      // Category · account. The category slot says "Uncategorized"
                      // rather than staying empty.
                      const sub = [catText ?? t("tx.uncategorized"), accountLabel(tx)].filter(Boolean).join(" · ");
                      out.push(
                        <div key={`m-${tx.id}`}>
                        <button
                          onClick={() => openEdit(tx)}
                          className={cn(
                            "flex w-full items-center gap-3 px-4 py-2.5 text-left min-h-[44px] active:bg-muted",
                            tx.exclude_from_reports && "opacity-60",
                          )}
                        >
                          <span className={cn("flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-xs font-semibold", monogramColor(monoLabel))}>
                            {monogram(monoLabel)}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-sm font-medium">{tx.description || catText || "--"}</div>
                            <div className="truncate text-xs text-muted-foreground">{sub}</div>
                            {(tx.needs_review || tx.pending || isPossibleDuplicate(tx)) && (
                              <div className="mt-0.5 flex flex-wrap gap-1"><ImportBadges tx={tx} t={t} /></div>
                            )}
                          </div>
                          <div className={cn("shrink-0 whitespace-nowrap text-base font-semibold tabular-nums", txAmountClass(tx.type))}
                            aria-label={`${t(`txType.${tx.type}`)} ${USD.format(tx.amount_usd)}`}>
                            {txSign(tx.type)}{USD.format(tx.amount_usd)}
                          </div>
                        </button>
                        {(tx.transfer_suggestion || tx.suggested_transfer_account_id) && !isSplitTx(tx) && tx.type !== "transfer" && (
                          <div className="px-4 pb-2 pl-[4.25rem]">
                            <TransferChip tx={tx} onLink={linkSuggested} onDismiss={dismissSuggested} disabled={reviewBusy} />
                            {directionHint(tx)}
                          </div>
                        )}
                        {tx.category_id == null && !!rowSuggestions.get(tx.id)?.length && (
                          <div className="px-4 pb-2 pl-[4.25rem]">
                            <SuggestionChips tx={tx} suggestions={rowSuggestions.get(tx.id)} categories={categories}
                              onPick={setRowCategory} disabled={reviewBusy} />
                          </div>
                        )}
                        {tx.split_suggestion && !(tx.transfer_suggestion || tx.suggested_transfer_account_id) && !isSplitTx(tx) && tx.type !== "transfer" && (
                          <div className="px-4 pb-2 pl-[4.25rem]">
                            <UsuallySplitChip tx={tx} onOpen={() => setSplitTx(tx)} disabled={reviewBusy} />
                          </div>
                        )}
                        <DuplicateButtons tx={tx} onKeep={keepBoth} onDiscard={discardImport} />
                        </div>,
                      );
                    }
                    return out;
                  })()}
                </div>
                )}
              </>
            )}

            {hasMore && (
              <div ref={sentinelRef} className="py-3 text-center text-xs text-muted-foreground">
                {loadingMore ? t("tx.loadingMore") : t("tx.scrollForMore")} ({txList.length} / {total})
              </div>
            )}
          </div>

          {/* Persistent accounts rail (>= 1280px) */}
          <aside className="hidden xl:block w-52 2xl:w-60 shrink-0 rounded-lg border p-3">
            <AccountFilter
              accounts={accounts}
              selected={selectedAccountIds}
              onChange={setSelectedAccountIds}
            />
          </aside>
        </div>
      </div>

      {/* Consolidated filter -- a centered popup, like Add Multiple Transactions */}
      <Dialog open={filterOpen} onOpenChange={setFilterOpen}>
        <DialogContent className="sm:max-w-lg max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Filter transactions</DialogTitle>
          </DialogHeader>
          <TransactionFilterPanel
            categories={categories}
            allTags={allTags}
            advanced={advanced}
            datePreset={datePreset} setDatePreset={setDatePreset}
            dateFrom={dateFrom} setDateFrom={setDateFrom}
            dateTo={dateTo} setDateTo={setDateTo}
            selectedTypes={selectedTypes} setSelectedTypes={setSelectedTypes}
            selectedCategoryIds={selectedCategoryIds} setSelectedCategoryIds={setSelectedCategoryIds}
            uncategorizedOnly={uncategorizedOnly} setUncategorizedOnly={setUncategorizedOnly}
            filterTagId={filterTagId} setFilterTagId={setFilterTagId}
            amountMin={filterAmountMin} setAmountMin={setFilterAmountMin}
            amountExact={filterAmountExact} setAmountExact={setFilterAmountExact}
            amountMax={filterAmountMax} setAmountMax={setFilterAmountMax}
            excluded={filterExcluded} setExcluded={setFilterExcluded}
            recent={filterRecent} setRecent={setFilterRecent}
            reviewOnly={reviewOnly} setReviewOnly={setReviewOnly}
            onClear={clearFilters}
          />
        </DialogContent>
      </Dialog>

      {/* Bulk import -- pick the bank, then the CSV file */}
      <Dialog open={bulkImportOpen} onOpenChange={setBulkImportOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Bulk import from CSV</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <p className="text-sm font-medium">Which bank is this CSV from?</p>
              <div className="grid grid-cols-2 gap-2">
                <Button variant={bulkBank === "chase" ? "default" : "outline"} onClick={() => setBulkBank("chase")}>Chase</Button>
                <Button variant={bulkBank === "bofa" ? "default" : "outline"} onClick={() => setBulkBank("bofa")}>Bank of America</Button>
              </div>
            </div>
            <Button
              className="w-full"
              disabled={importing}
              onClick={() => {
                setBulkImportOpen(false);
                (bulkBank === "chase" ? formatAFileRef : formatBFileRef).current?.click();
              }}
            >
              <Upload className="w-4 h-4 mr-1" /> Choose CSV file…
            </Button>
            {(advanced || desktopBridge) && (
              <div className="space-y-2 border-t pt-3">
                <p className="text-xs uppercase tracking-widest text-muted-foreground">Experimental</p>
                {advanced && (
                  <Button variant="outline" className="w-full" onClick={() => { setBulkImportOpen(false); budgetAppFileRef.current?.click(); }}>
                    Existing ledger CSV
                  </Button>
                )}
                {desktopBridge && (
                  <Button variant="outline" className="w-full" onClick={() => { setBulkImportOpen(false); setPendingAmazonOpen(true); }}>
                    Pending Amazon
                  </Button>
                )}
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>

      {/* Accounts drawer (< 1280px): slides down from the top */}
      <Sheet open={accountsDrawerOpen} onOpenChange={setAccountsDrawerOpen}>
        <SheetContent side="top" className="xl:hidden">
          <SheetTitle className="sr-only">Accounts</SheetTitle>
          <AccountFilter
            accounts={accounts}
            selected={selectedAccountIds}
            onChange={setSelectedAccountIds}
            onSelect={() => setAccountsDrawerOpen(false)}
          />
        </SheetContent>
      </Sheet>

      {/* One-tap entry: coral FAB → speed dial (mobile). */}
      <Fab
        actions={[
          { label: t("txType.debit"), onClick: () => openAdd("debit") },
          { label: t("txType.credit"), onClick: () => openAdd("credit") },
          { label: t("txType.transfer"), onClick: () => openAdd("transfer") },
        ]}
        label={t("tx.addTransaction")}
      />

      <SplitDialog
        open={splitTx !== null}
        onClose={() => setSplitTx(null)}
        tx={splitTarget}
        categories={categories}
        suggestion={splitTx?.split_suggestion?.category_ids ?? null}
        onSave={handleSplitSave}
        onUnsplit={handleUnsplit}
      />
      <TransactionForm
        open={formOpen}
        onClose={closeForm}
        onSave={handleSave}
        accounts={accounts}
        categories={categories}
        allTags={allTags}
        onCreateTag={createTag}
        defaultAccountId={singleSelectedAccountId ?? undefined}
        onDelete={editingTx ? () => handleDelete([editingTx.id]) : undefined}
        initial={editingTx ?? undefined}
        defaultType={newTxType}
        title={editingTx ? "Edit Transaction" : "Add Transaction"}
        onSaveAsTransfer={saveAsTransfer}
        onConvertBack={saveAsOrdinary}
        startAsTransfer={editAsTransfer}
        onMakeRule={editingTx ? () => {
          const id = editingTx.id;
          closeForm();
          void startRuleFrom(id);
        } : undefined}
      />
      <RuleEditor
        open={ruleDraft !== null}
        onClose={() => setRuleDraft(null)}
        initial={ruleDraft}
        categories={categories}
        tags={allTags}
        accounts={accounts}
        canEdit
        onSaved={() => setImportMsg("Rule saved on this Mac. Matching transactions will get its category as a suggestion.")}
        onApplied={(n) => {
          setImportMsg(n === 0
            ? "Rule applied. Those transactions already matched it, so nothing changed."
            : `Rule applied: updated ${n} transaction${n === 1 ? "" : "s"}.`);
          refreshAccounts();
          reload();
        }}
      />
      <MultiTransactionForm
        open={multiFormOpen}
        onClose={() => { setMultiFormOpen(false); setImportedRows([]); }}
        onSave={handleMultiSave}
        accounts={accounts}
        categories={categories}
        allTags={allTags}
        onCreateTag={createTag}
        defaultAccountId={singleSelectedAccountId ?? undefined}
        initialRows={importedRows.length > 0 ? importedRows : undefined}
      />
      <PendingAmazonDialog
        open={pendingAmazonOpen}
        onClose={() => setPendingAmazonOpen(false)}
        onImport={(rows) => { setImportedRows(rows); setPendingAmazonOpen(false); setMultiFormOpen(true); }}
      />
    </div>
  );
}
