import { useState } from "react";
import { ArrowLeftRight, Check, Clock3, Copy, Inbox, Split } from "lucide-react";
import { cn } from "@/lib/utils";
import { badgeVariants } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { txAmountClass, txSign } from "@/lib/money";
import type { SplitPart } from "@/lib/splits";
import type { TransferSuggestion } from "@/lib/transfers";

// Row markers for what Balance Cloud replicates onto a Synced Desktop: bank
// import state (Needs review, Pending, Possible duplicate) and Split
// Transactions. Ported from Cloud's Transactions page so both editions show
// the same thing. A Standalone Desktop has no bank import, so only its own
// splits (and Usually split suggestions) render there.

export type { SplitPart };

export interface MarkedTransaction {
  id: number;
  description: string;
  account_name: string | null;
  type: "debit" | "credit" | "transfer";
  imported?: boolean;
  pending?: boolean;
  needs_review?: boolean;
  possible_duplicate_of?: string | null;
  splits?: SplitPart[];
  split_suggestion?: { category_ids: number[] } | null;
  // Transfer Matching: for review rows, the other side of a likely transfer.
  transfer_suggestion?: TransferSuggestion | null;
}

type T = (key: string) => string;

const USD = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2 });

export const isSplitTx = (tx: MarkedTransaction) => (tx.splits?.length ?? 0) > 0;

export function splitLabel(tx: MarkedTransaction): string {
  return `Split · ${tx.splits?.length ?? 0} categories`;
}

const SPLIT_BADGE = "text-[10px] gap-1 whitespace-nowrap text-violet-700 border-violet-300 dark:text-violet-300 dark:border-violet-800";
const DUPLICATE_BADGE = "text-[10px] gap-1 whitespace-nowrap text-orange-600 border-orange-300 dark:text-orange-300 dark:border-orange-800";

export const isPossibleDuplicate = (tx: MarkedTransaction) => !!(tx.imported && tx.possible_duplicate_of);

// Needs review and Pending change nothing about the numbers: the row already
// counts in balances and reports. `duplicate={false}` leaves the Possible
// duplicate badge to DuplicateActions.
export function ImportBadges({ tx, t, duplicate = true }: { tx: MarkedTransaction; t: T; duplicate?: boolean }) {
  return (
    <>
      {tx.needs_review && (
        <span className={cn(badgeVariants({ variant: "outline" }), "text-[10px] gap-1 whitespace-nowrap text-sky-700 border-sky-300 dark:text-sky-300 dark:border-sky-800")}>
          <Inbox className="w-2.5 h-2.5" /> {t("tx.needsReview")}
        </span>
      )}
      {tx.pending && (
        <span className={cn(badgeVariants({ variant: "outline" }), "text-[10px] gap-1 whitespace-nowrap text-muted-foreground")}>
          <Clock3 className="w-2.5 h-2.5" /> {t("tx.pending")}
        </span>
      )}
      {duplicate && isPossibleDuplicate(tx) && (
        <span className={cn(badgeVariants({ variant: "outline" }), DUPLICATE_BADGE)}>
          <Copy className="w-2.5 h-2.5" /> {t("tx.possibleDuplicate")}
        </span>
      )}
    </>
  );
}

// The parts of a split row: category and amount, in order.
export function SplitPartsList({ tx, className }: { tx: MarkedTransaction; className?: string }) {
  return (
    <ul className={cn("space-y-0.5 text-xs", className)} aria-label={`Split parts of ${tx.description || "transaction"}`}>
      {(tx.splits ?? []).map((p, i) => (
        <li key={i} className="flex items-baseline justify-between gap-3">
          <span className="truncate">{p.category_name ?? "Uncategorized"}</span>
          <span className={cn("shrink-0 tabular-nums", txAmountClass(tx.type))}>{txSign(tx.type)}{USD.format(p.amount_usd)}</span>
        </li>
      ))}
    </ul>
  );
}

// "Split · N categories" badge; the parts show on hover (or click).
export function SplitBadge({ tx }: { tx: MarkedTransaction }) {
  const [open, setOpen] = useState(false);
  if (!isSplitTx(tx)) return null;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" onMouseEnter={() => setOpen(true)} onMouseLeave={() => setOpen(false)}
          onClick={(e) => e.stopPropagation()}
          className={cn(badgeVariants({ variant: "outline" }), SPLIT_BADGE, "cursor-pointer")}>
          <Split className="w-2.5 h-2.5" /> {splitLabel(tx)}
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-64 p-3" align="start" onOpenAutoFocus={(e) => e.preventDefault()}>
        <SplitPartsList tx={tx} className="text-sm" />
      </PopoverContent>
    </Popover>
  );
}

// Per-row Approve: clears needs_review (and syncs on a Synced Desktop).
export function ApproveButton({ tx, t, onApprove, disabled }: {
  tx: MarkedTransaction; t: T; onApprove: (tx: MarkedTransaction) => void; disabled?: boolean;
}) {
  if (!tx.needs_review) return null;
  return (
    <Button variant="ghost" size="icon" className="h-7 w-7 text-sky-700 dark:text-sky-300" disabled={disabled}
      title={t("tx.approve")} aria-label={`Approve ${tx.description || "transaction"}`}
      onClick={(e) => { e.stopPropagation(); onApprove(tx); }}>
      <Check className="w-3.5 h-3.5" />
    </Button>
  );
}

// Possible duplicate (imported rows only): the badge opens the choice of
// Keep both or Discard import, as on Cloud.
export function DuplicateActions({ tx, t, onKeep, onDiscard }: {
  tx: MarkedTransaction; t: T; onKeep: (tx: MarkedTransaction) => void; onDiscard: (tx: MarkedTransaction) => void;
}) {
  if (!isPossibleDuplicate(tx)) return null;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" title="Choose what to keep"
          className={cn(badgeVariants({ variant: "outline" }), DUPLICATE_BADGE, "cursor-pointer hover:bg-orange-50 dark:hover:bg-orange-950/30")}>
          <Copy className="w-2.5 h-2.5" /> {t("tx.possibleDuplicate")}
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-72 space-y-3 p-3" align="start">
        <p className="text-sm">
          This imported transaction looks like one already in {tx.account_name ?? "this account"}.
        </p>
        <div className="flex gap-2">
          <Button size="sm" variant="outline" onClick={() => onKeep(tx)}>Keep both</Button>
          <Button size="sm" variant="ghost" className="text-destructive" onClick={() => onDiscard(tx)}>Discard import</Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

// The same two actions as inline buttons, for the narrow list.
export function DuplicateButtons({ tx, onKeep, onDiscard }: {
  tx: MarkedTransaction; onKeep: (tx: MarkedTransaction) => void; onDiscard: (tx: MarkedTransaction) => void;
}) {
  if (!isPossibleDuplicate(tx)) return null;
  return (
    <div className="flex items-center gap-2 px-4 pb-2 pl-[4.25rem]">
      <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => onKeep(tx)}>Keep both</Button>
      <Button size="sm" variant="ghost" className="h-7 text-xs text-destructive" onClick={() => onDiscard(tx)}>Discard import</Button>
    </div>
  );
}

// A usually split merchant gets one chip that opens the split dialog with
// its usual categories (amounts blank).
export function UsuallySplitChip({ tx, onOpen, disabled, compact }: {
  tx: MarkedTransaction; onOpen: (tx: MarkedTransaction) => void; disabled?: boolean; compact?: boolean;
}) {
  if (!tx.split_suggestion || tx.transfer_suggestion || tx.type === "transfer" || isSplitTx(tx)) return null;
  return (
    <button type="button" disabled={disabled}
      onClick={(e) => { e.stopPropagation(); onOpen(tx); }}
      aria-label={`Usually split: split ${tx.description || "transaction"}`}
      className={cn(
        "inline-flex items-center gap-1 rounded-full border border-dashed border-sky-300 text-sky-700 hover:bg-sky-50 disabled:opacity-50 dark:border-sky-800 dark:text-sky-300 dark:hover:bg-sky-950/30",
        compact ? "whitespace-nowrap px-1.5 text-[10px] leading-4" : "px-2 py-0.5 text-[11px]",
      )}>
      <Split className={compact ? "h-2.5 w-2.5" : "h-3 w-3"} /> Usually split
    </button>
  );
}

// A review row that looks like one side of a transfer gets one chip that
// links both sides (ahead of Usually split and category chips, which it
// replaces), and a small "Not a transfer" to dismiss the suggestion.
export function TransferChip({ tx, onLink, onDismiss, disabled, compact }: {
  tx: MarkedTransaction;
  onLink: (tx: MarkedTransaction) => void;
  onDismiss: (tx: MarkedTransaction) => void;
  disabled?: boolean;
  compact?: boolean;
}) {
  const s = tx.transfer_suggestion;
  if (!s || tx.type === "transfer" || isSplitTx(tx)) return null;
  const other = s.counterpart_account_name ?? "other account";
  return (
    <span className={cn("inline-flex flex-wrap items-center", compact ? "gap-1" : "gap-1.5")}>
      <button type="button" disabled={disabled}
        onClick={(e) => { e.stopPropagation(); onLink(tx); }}
        title={`${s.date} · ${s.description || other}`}
        aria-label={`Link ${tx.description || "transaction"} as a transfer with ${other}`}
        className={cn(
          "inline-flex max-w-full items-center gap-1 rounded-full border border-dashed border-emerald-300 [overflow-wrap:anywhere] text-emerald-700 hover:bg-emerald-50 disabled:opacity-50 dark:border-emerald-800 dark:text-emerald-300 dark:hover:bg-emerald-950/30",
          compact ? "px-1.5 text-[10px] leading-4" : "px-2 py-0.5 text-[11px]",
        )}>
        <ArrowLeftRight className={compact ? "h-2.5 w-2.5" : "h-3 w-3"} /> Link as transfer {tx.type === "credit" ? "from" : "to"} {other}
      </button>
      <button type="button" disabled={disabled}
        onClick={(e) => { e.stopPropagation(); onDismiss(tx); }}
        aria-label={`Not a transfer: ${tx.description || "transaction"}`}
        className={cn("text-muted-foreground underline-offset-2 hover:underline disabled:opacity-50", compact ? "text-[10px]" : "text-[11px]")}>
        Not a transfer
      </button>
    </span>
  );
}
