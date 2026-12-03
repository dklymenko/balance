import { useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { CategoryCell } from "@/components/MultiTransactionForm";
import type { Category } from "@/components/TransactionForm";
import { SuggestionChips, WIDE_CHIPS, WIDE_INDENT, WIDE_PICKER } from "@/components/AmazonMatchList";
import type { Proposal, WholeFoodsMatch } from "@/lib/wholeFoods";
import { useCompactLayout } from "@/lib/useMediaQuery";
import { cn } from "@/lib/utils";

// One matched Whole Foods order in the Amazon match review: the charge with
// one category for the whole order (the picker sits where the Amazon rows'
// pickers do, with the same suggestion chips), and behind "Split by item"
// every receipt item with its own category and the parts they make. Picking
// the order's category sets every item's; changing an item there overrides
// it for that item only, and items in two or more categories split the
// charge. Nothing is saved from here: the dialog's confirm button does that.
// From 1024px the charge is one line in the list's columns, and each item is
// one line too: name | price | category picker, the picker lined up with the
// Amazon rows' pickers.

const USD = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const fmtDate = (iso: string) => new Date(iso + "T00:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" });
const money = (cents: number) => USD.format(cents / 100);

interface Props {
  match: WholeFoodsMatch;
  categories: Category[];
  // The order's one category: what every item gets unless changed one by one.
  category: number | null;
  onCategory: (categoryId: number | null) => void;
  // Categories offered as chips while the order has none.
  suggestions?: number[];
  itemCategories: (number | null)[];
  proposal: Proposal | null;
  selected: boolean;
  onToggle: () => void;
  onItemCategory: (index: number, categoryId: number | null) => void;
}

export default function WholeFoodsSplitRow({
  match, categories, category, onCategory, suggestions = [], itemCategories, proposal, selected, onToggle, onItemCategory,
}: Props) {
  const [open, setOpen] = useState(false);
  const wide = !useCompactLayout();
  const { order, transaction: tx } = match;
  const name = (id: number | null) => (id === null ? "Uncategorized" : categories.find(c => c.id === id)?.name ?? "Category");
  const cats = order.items.map((_, i) => itemCategories[i] ?? null);
  const distinct = new Set(cats);
  const split = distinct.size > 1;
  const status = split ? `Split into ${distinct.size} categories` : cats[0] != null ? `One category: ${name(cats[0])}` : null;
  const parts = proposal?.parts ?? [];
  const extras = proposal
    ? [proposal.bagFeeCents ? `${money(proposal.bagFeeCents)} bag fee` : null,
       proposal.taxCents > 0 ? `${money(proposal.taxCents)} tax${proposal.taxSpread === "taxed" ? " on taxed categories" : " spread across all parts"}` : null,
       proposal.taxCents < 0 ? `${money(-proposal.taxCents)} less than the items, spread across all parts` : null].filter(Boolean)
    : [];
  const chips = category === null
    ? suggestions.map(id => categories.find(c => c.id === id)).filter((c): c is Category => !!c)
    : [];
  const pickerLabel = `Category for ${USD.format(tx.amount_fx)} charge from ${fmtDate(tx.date)}`;

  const statusText = status && (
    <span className={cn("shrink-0 text-muted-foreground", split && "text-foreground")}>{status}</span>
  );
  const toggle = (
    <button type="button" onClick={() => setOpen(v => !v)} aria-expanded={open}
      className="flex shrink-0 items-center gap-1 text-left text-muted-foreground hover:text-foreground">
      {open ? <ChevronDown className="w-4 h-4 shrink-0" aria-hidden /> : <ChevronRight className="w-4 h-4 shrink-0" aria-hidden />}
      Split by item
    </button>
  );
  // A split's parts and their amounts, while the item list is closed.
  const partsLine = (className: string) => !open && split && parts.length > 0 && (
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
        <span className={cn("truncate", wide && "shrink-0")}>Whole Foods order ({order.items.length} items)</span>
        {wide && (
          <>
            {statusText}
            {toggle}
            <span className="min-w-0 flex-1">{partsLine("truncate")}</span>
            {chips.length > 0 && <SuggestionChips chips={chips} onPick={onCategory} className={cn(WIDE_CHIPS, "shrink-0 justify-end")} />}
            <CategoryCell categories={categories} value={category} type="debit" onChange={onCategory} ariaLabel={pickerLabel}
              className={cn(WIDE_PICKER, "shrink-0")} />
          </>
        )}
      </div>
      {!wide && (
        <div className="ml-[9rem]">
          <div className="mt-1">
            <CategoryCell categories={categories} value={category} type="debit" onChange={onCategory} ariaLabel={pickerLabel} />
            {chips.length > 0 && <SuggestionChips chips={chips} onPick={onCategory} className="mt-1" />}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
            {statusText}
            {toggle}
          </div>
          {partsLine("")}
        </div>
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
          {split && extras.length > 0 && <p className="text-xs text-muted-foreground">Includes {extras.join(" and ")}.</p>}
          <ul aria-label="Items" className="space-y-1">
            {order.items.map((it, i) => (
              <li key={i} className={cn("flex items-center gap-2", !wide && "flex-wrap")}>
                <span className="min-w-0 flex-1 truncate" title={it.title}>{it.title}</span>
                <span className={cn("tabular-nums text-muted-foreground", wide && "w-20 shrink-0 text-right")}>{money(it.priceCents)}</span>
                <CategoryCell
                  categories={categories} value={cats[i]} type="debit"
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
