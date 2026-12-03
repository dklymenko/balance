import { useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { CategoryCell } from "@/components/MultiTransactionForm";
import type { Category } from "@/components/TransactionForm";
import { useCompactLayout } from "@/lib/useMediaQuery";
import { cn } from "@/lib/utils";

// Review list shared by the Amazon match dialogs: one row per charge with a
// checkbox, the matched item summary and an expander for the full item list
// (shown in-process only, never saved). With `categoryPicker`, each matched
// row also gets a category picker.
//
// From 1024px (the wide dialog) a charge is one line in aligned columns:
// checkbox | date | amount | summary | suggested categories | picker. Below
// that the picker and its suggestions stack under the summary.

// The picker column in the one-line layout, shared with the Whole Foods rows
// so their pickers line up with these. The suggestions before it take only
// the room they need, so a row without any keeps a longer summary.
export const WIDE_PICKER = "h-7 w-56 xl:w-64";
export const WIDE_CHIPS = "max-w-[22rem]";
// Indent of the lines under a charge, to the summary column.
export const WIDE_INDENT = "ml-[11rem]";

export interface AmazonMatchRow {
  id: string;
  date: string;
  amount: number;
  matched: boolean;
  summary: string;
  items: string[];
  // Transaction type, used to offer only compatible categories.
  type?: "debit" | "credit";
}

export interface AmazonCategoryPicker {
  categories: Category[];
  value: (row: AmazonMatchRow) => number | null;
  onChange: (rowId: string, categoryId: number | null) => void;
  // The categorizer's top guesses for a row it wasn't confident about,
  // offered as chips while no category is picked.
  suggestions?: (row: AmazonMatchRow) => number[];
}

const USD = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

function fmtDate(iso: string): string {
  return new Date(iso + "T00:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

interface Props {
  rows: AmazonMatchRow[];
  selected: Set<string>;
  onToggle: (id: string) => void;
  // Rows that can't be selected render a disabled checkbox.
  canSelect?: (row: AmazonMatchRow) => boolean;
  categoryPicker?: AmazonCategoryPicker;
  // What an unmatched row says.
  unmatchedText?: string;
  // Further rows of the same review (Whole Foods splits), after these.
  children?: ReactNode;
  // Extra classes for the scrolling list, e.g. a taller max height.
  className?: string;
}

export default function AmazonMatchList({
  rows, selected, onToggle, canSelect = () => true, categoryPicker, unmatchedText = "no Amazon order found", children, className,
}: Props) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const wide = !useCompactLayout();

  function toggleExpanded(id: string) {
    setExpanded(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  return (
    <div className={cn("max-h-[40vh] overflow-auto rounded-md border divide-y", className)}
      data-layout={wide ? "wide" : "stacked"}>
      {rows.map(r => (
        <div key={r.id} className={cn("px-3 text-sm", wide ? "py-1.5" : "py-2")} data-testid={`amazon-row-${r.id}`}>
          <div className={cn("flex items-center gap-2", wide && "min-h-7")}>
            <input
              type="checkbox"
              checked={selected.has(r.id)}
              disabled={!canSelect(r)}
              onChange={() => onToggle(r.id)}
              className="h-4 w-4 shrink-0 rounded border"
              aria-label={`Include ${USD.format(r.amount)} charge from ${fmtDate(r.date)}`}
            />
            <span className="tabular-nums text-muted-foreground w-14 shrink-0">{fmtDate(r.date)}</span>
            <span className="tabular-nums font-medium w-20 shrink-0">{USD.format(r.amount)}</span>
            {r.matched ? (
              r.items.length > 0 ? (
                <button type="button" onClick={() => toggleExpanded(r.id)}
                  className={cn("flex items-center gap-1 text-left min-w-0 hover:text-foreground", wide && "flex-1")}>
                  {expanded.has(r.id)
                    ? <ChevronDown className="w-4 h-4 shrink-0" />
                    : <ChevronRight className="w-4 h-4 shrink-0" />}
                  <span className="truncate">{r.summary}</span>
                </button>
              ) : r.summary ? (
                // A digital charge ("Prime Video ad-free") has a summary but no items.
                <span className={cn("truncate", wide && "min-w-0 flex-1")}>{r.summary}</span>
              ) : (
                <span className="min-w-0 flex-1 truncate text-muted-foreground">matched (no item details)</span>
              )
            ) : (
              <span className="min-w-0 flex-1 truncate text-muted-foreground italic">{unmatchedText}</span>
            )}
            {wide && categoryPicker && r.matched && r.summary && (
              <CategoryColumns row={r} picker={categoryPicker} />
            )}
          </div>
          {!wide && categoryPicker && r.matched && r.summary && (
            <CategoryRow row={r} picker={categoryPicker} />
          )}
          {r.matched && expanded.has(r.id) && r.items.length > 0 && (
            <ul className={cn("mt-1 text-xs text-muted-foreground list-disc pl-4 leading-tight space-y-0.5", wide ? WIDE_INDENT : "ml-[9rem]")}>
              {r.items.map((it, i) => <li key={i}>{it}</li>)}
            </ul>
          )}
        </div>
      ))}
      {children}
    </div>
  );
}

// The categorizer's guesses for a row, while no category is picked.
function suggestedChips(row: AmazonMatchRow, picker: AmazonCategoryPicker): Category[] {
  if (picker.value(row) != null) return [];
  return (picker.suggestions?.(row) ?? []).map(id => picker.categories.find(c => c.id === id)).filter((c): c is Category => !!c);
}

// The suggestion chips under or before a picker, shared with the Whole
// Foods rows.
export function SuggestionChips({ chips, onPick, className }: { chips: Category[]; onPick: (categoryId: number) => void; className?: string }) {
  return (
    <div className={cn("flex flex-wrap gap-1", className)} aria-label="Suggested categories">
      {chips.map(c => (
        <button key={c.id} type="button" onClick={() => onPick(c.id)}
          className="max-w-full truncate rounded-full border border-dashed border-sky-300 px-2 py-0.5 text-[11px] text-sky-700 hover:bg-sky-50 dark:border-sky-800 dark:text-sky-300 dark:hover:bg-sky-950/30">
          {c.name}
        </button>
      ))}
    </div>
  );
}

function Chips({ row, picker, chips, className }: { row: AmazonMatchRow; picker: AmazonCategoryPicker; chips: Category[]; className?: string }) {
  return <SuggestionChips chips={chips} onPick={id => picker.onChange(row.id, id)} className={className} />;
}

function Picker({ row, picker, className }: { row: AmazonMatchRow; picker: AmazonCategoryPicker; className?: string }) {
  return (
    <CategoryCell
      categories={picker.categories}
      value={picker.value(row)}
      type={row.type}
      onChange={id => picker.onChange(row.id, id)}
      ariaLabel={`Category for ${USD.format(row.amount)} charge from ${fmtDate(row.date)}`}
      className={className}
    />
  );
}

// Stacked layout: the picker under the summary, suggestions under the picker.
function CategoryRow({ row, picker }: { row: AmazonMatchRow; picker: AmazonCategoryPicker }) {
  const chips = suggestedChips(row, picker);
  return (
    <div className="mt-1 ml-[9rem]">
      <Picker row={row} picker={picker} />
      {chips.length > 0 && <Chips row={row} picker={picker} chips={chips} className="mt-1" />}
    </div>
  );
}

// One-line layout: suggestions, right-aligned, then the picker at the end.
function CategoryColumns({ row, picker }: { row: AmazonMatchRow; picker: AmazonCategoryPicker }) {
  const chips = suggestedChips(row, picker);
  return (
    <>
      {chips.length > 0 && <Chips row={row} picker={picker} chips={chips} className={cn(WIDE_CHIPS, "shrink-0 justify-end")} />}
      <Picker row={row} picker={picker} className={cn(WIDE_PICKER, "shrink-0")} />
    </>
  );
}
