import { useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";

// Review list shared by the Amazon match dialogs: one row per charge with a
// checkbox, the matched item summary and an expander for the full item list
// (shown in-process only, never saved).

export interface AmazonMatchRow {
  id: string;
  date: string;
  amount: number;
  matched: boolean;
  summary: string;
  items: string[];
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
}

export default function AmazonMatchList({ rows, selected, onToggle, canSelect = () => true }: Props) {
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
              ) : (
                <span className="text-muted-foreground">matched (no item details)</span>
              )
            ) : (
              <span className="text-muted-foreground italic">no Amazon order found</span>
            )}
          </div>
          {r.matched && expanded.has(r.id) && r.items.length > 0 && (
            <ul className="mt-1 ml-[9rem] text-xs text-muted-foreground list-disc pl-4 leading-tight space-y-0.5">
              {r.items.map((it, i) => <li key={i}>{it}</li>)}
            </ul>
          )}
        </div>
      ))}
    </div>
  );
}
