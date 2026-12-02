import { useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { CategoryCell } from "@/components/MultiTransactionForm";
import type { Category } from "@/components/TransactionForm";

// Review list shared by the Amazon match dialogs: one row per charge with a
// checkbox, the matched item summary and an expander for the full item list
// (shown in-process only, never saved). With `categoryPicker`, each matched
// row also gets a category picker.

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
}

export default function AmazonMatchList({
  rows, selected, onToggle, canSelect = () => true, categoryPicker, unmatchedText = "no Amazon order found", children,
}: Props) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  function toggleExpanded(id: string) {
    setExpanded(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  return (
    <div className="max-h-[40vh] overflow-auto rounded-md border divide-y">
      {rows.map(r => (
        <div key={r.id} className="px-3 py-2 text-sm">
          <div className="flex items-center gap-2">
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
                  className="flex items-center gap-1 text-left min-w-0 hover:text-foreground">
                  {expanded.has(r.id)
                    ? <ChevronDown className="w-4 h-4 shrink-0" />
                    : <ChevronRight className="w-4 h-4 shrink-0" />}
                  <span className="truncate">{r.summary}</span>
                </button>
              ) : r.summary ? (
                // A digital charge ("Prime Video ad-free") has a summary but no items.
                <span className="truncate">{r.summary}</span>
              ) : (
                <span className="text-muted-foreground">matched (no item details)</span>
              )
            ) : (
              <span className="text-muted-foreground italic">{unmatchedText}</span>
            )}
          </div>
          {categoryPicker && r.matched && r.summary && (
            <CategoryRow row={r} picker={categoryPicker} />
          )}
          {r.matched && expanded.has(r.id) && r.items.length > 0 && (
            <ul className="mt-1 ml-[9rem] text-xs text-muted-foreground list-disc pl-4 leading-tight space-y-0.5">
              {r.items.map((it, i) => <li key={i}>{it}</li>)}
            </ul>
          )}
        </div>
      ))}
      {children}
    </div>
  );
}

function CategoryRow({ row, picker }: { row: AmazonMatchRow; picker: AmazonCategoryPicker }) {
  const value = picker.value(row);
  const chips = value == null
    ? (picker.suggestions?.(row) ?? []).map(id => picker.categories.find(c => c.id === id)).filter((c): c is Category => !!c)
    : [];
  return (
    <div className="mt-1 ml-[9rem]">
      <CategoryCell
        categories={picker.categories}
        value={value}
        type={row.type}
        onChange={id => picker.onChange(row.id, id)}
        ariaLabel={`Category for ${USD.format(row.amount)} charge from ${fmtDate(row.date)}`}
      />
      {chips.length > 0 && (
        <div className="mt-1 flex flex-wrap gap-1" aria-label="Suggested categories">
          {chips.map(c => (
            <button key={c.id} type="button" onClick={() => picker.onChange(row.id, c.id)}
              className="rounded-full border border-dashed border-sky-300 px-2 py-0.5 text-[11px] text-sky-700 hover:bg-sky-50 dark:border-sky-800 dark:text-sky-300 dark:hover:bg-sky-950/30">
              {c.name}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
