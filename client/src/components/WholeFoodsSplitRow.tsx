import { useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { CategoryCell } from "@/components/MultiTransactionForm";
import type { Category } from "@/components/TransactionForm";
import { WIDE_INDENT, WIDE_PICKER } from "@/components/AmazonMatchList";
import type { Proposal, WholeFoodsMatch } from "@/lib/wholeFoods";
import { useCompactLayout } from "@/lib/useMediaQuery";
import { cn } from "@/lib/utils";

// One matched Whole Foods order in the Amazon match review: the charge, and
// behind "Split into N parts" every receipt item with its category (editable;
// the parts regroup as categories change) and the proposed parts with their
// amounts. Nothing is saved from here: the dialog's confirm button does that.
// From 1024px the charge is one line in the list's columns, and each item is
// one line too: name | price | category picker, the picker lined up with the
// Amazon rows' pickers.

const USD = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const fmtDate = (iso: string) => new Date(iso + "T00:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" });
const money = (cents: number) => USD.format(cents / 100);

interface Props {
  match: WholeFoodsMatch;
  categories: Category[];
  itemCategories: (number | null)[];
  proposal: Proposal | null;
  selected: boolean;
  onToggle: () => void;
  onItemCategory: (index: number, categoryId: number | null) => void;
}

export default function WholeFoodsSplitRow({ match, categories, itemCategories, proposal, selected, onToggle, onItemCategory }: Props) {
  const [open, setOpen] = useState(false);
  const wide = !useCompactLayout();
  const { order, transaction: tx } = match;
  const name = (id: number | null) => (id === null ? "Uncategorized" : categories.find(c => c.id === id)?.name ?? "Category");
  const parts = proposal?.parts ?? [];
  const label = parts.length > 1 ? `Split into ${parts.length} parts` : parts.length === 1 ? `One category: ${name(parts[0].categoryId)}` : "Preparing parts…";
  const extras = proposal
    ? [proposal.bagFeeCents ? `${money(proposal.bagFeeCents)} bag fee` : null,
       proposal.taxCents > 0 ? `${money(proposal.taxCents)} tax${proposal.taxSpread === "taxed" ? " on taxed categories" : " spread across all parts"}` : null,
       proposal.taxCents < 0 ? `${money(-proposal.taxCents)} less than the items, spread across all parts` : null].filter(Boolean)
    : [];

  const toggle = (
    <button type="button" onClick={() => setOpen(v => !v)} aria-expanded={open}
      className="flex shrink-0 items-center gap-1 text-left text-muted-foreground hover:text-foreground">
      {open ? <ChevronDown className="w-4 h-4 shrink-0" /> : <ChevronRight className="w-4 h-4 shrink-0" />}
      {label}
    </button>
  );
  // The parts and their amounts, while the item list is closed.
  const partsLine = (className: string) => !open && parts.length > 0 && (
    <p className={cn("text-xs text-muted-foreground", className)}>
      {parts.map(p => `${name(p.categoryId)} ${money(p.amountCents)}`).join(" · ")}
    </p>
  );

  return (
    <div className={cn("px-3 text-sm", wide ? "py-1.5" : "py-2")} data-testid={`wholefoods-${tx.id}`}
      data-layout={wide ? "wide" : "stacked"}>
      <div className={cn("flex items-center gap-2", wide && "min-h-7")}>
        <input
          type="checkbox" checked={selected} onChange={onToggle} className="h-4 w-4 shrink-0 rounded border"
          aria-label={`Include ${USD.format(tx.amount_fx)} charge from ${fmtDate(tx.date)}`}
        />
        <span className="tabular-nums text-muted-foreground w-14 shrink-0">{fmtDate(tx.date)}</span>
        <span className="tabular-nums font-medium w-20 shrink-0">{USD.format(tx.amount_fx)}</span>
        <span className={cn("truncate", wide && "shrink-0")}>Split Whole Foods order ({order.items.length} items)</span>
        {wide && (
          <>
            {toggle}
            {partsLine("min-w-0 flex-1 truncate")}
          </>
        )}
      </div>
      {!wide && (
        <>
          <div className="mt-1 ml-[9rem]">{toggle}</div>
          {partsLine("ml-[9rem]")}
        </>
      )}
      {open && (
        <div className={cn("mt-2 space-y-3", wide ? WIDE_INDENT : "ml-[9rem]")}>
          <ul aria-label="Parts" className={cn("space-y-0.5", wide && "max-w-md")}>
            {parts.map(p => (
              <li key={String(p.categoryId)} className={`flex justify-between gap-2 ${p.categoryId === null ? "text-amber-700 dark:text-amber-300" : ""}`}>
                <span>{name(p.categoryId)} <span className="text-xs text-muted-foreground">({p.itemCount} {p.itemCount === 1 ? "item" : "items"})</span></span>
                <span className="tabular-nums font-medium">{money(p.amountCents)}</span>
              </li>
            ))}
          </ul>
          {extras.length > 0 && <p className="text-xs text-muted-foreground">Includes {extras.join(" and ")}.</p>}
          <ul aria-label="Items" className="space-y-1">
            {order.items.map((it, i) => (
              <li key={i} className={cn("flex items-center gap-2", !wide && "flex-wrap")}>
                <span className="min-w-0 flex-1 truncate" title={it.title}>{it.title}</span>
                <span className={cn("tabular-nums text-muted-foreground", wide && "w-20 shrink-0 text-right")}>{money(it.priceCents)}</span>
                <CategoryCell
                  categories={categories} value={itemCategories[i] ?? null} type="debit"
                  onChange={id => onItemCategory(i, id)} ariaLabel={`Category for ${it.title}`}
                  className={wide ? cn(WIDE_PICKER, "shrink-0") : undefined}
                />
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
