import { useState } from "react";
import { Check, Clock3, Copy, Inbox, Split } from "lucide-react";
import { cn } from "@/lib/utils";
import { badgeVariants } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { txAmountClass, txSign } from "@/lib/money";

// Row markers for what Balance Cloud replicates onto a Synced Desktop: bank
// import state (Needs review, Pending, Possible duplicate) and Split
// Transactions. Ported from Cloud's Transactions page so both editions show
// the same thing. A Standalone Desktop never sets these, so nothing renders.

export interface SplitPart {
  category_id: number | null;
  category_name: string | null;
  amount: number;
  amount_usd: number;
}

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
}

type T = (key: string) => string;

const USD = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2 });

export const isSplitTx = (tx: MarkedTransaction) => (tx.splits?.length ?? 0) > 0;

export function splitLabel(tx: MarkedTransaction): string {
  return `Split · ${tx.splits?.length ?? 0} categories`;
}

const SPLIT_BADGE = "text-[10px] gap-1 whitespace-nowrap text-violet-700 border-violet-300 dark:text-violet-300 dark:border-violet-800";
const DUPLICATE_BADGE = "text-[10px] gap-1 whitespace-nowrap text-orange-600 border-orange-300 dark:text-orange-300 dark:border-orange-800";

// Needs review and Pending change nothing about the numbers: the row already
// counts in balances and reports.
export function ImportBadges({ tx, t }: { tx: MarkedTransaction; t: T }) {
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
      {tx.imported && tx.possible_duplicate_of && (
        <span className={cn(badgeVariants({ variant: "outline" }), DUPLICATE_BADGE)}
          title={`This imported transaction looks like one already in ${tx.account_name ?? "this account"}. Keep or discard it in Balance Cloud.`}>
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
