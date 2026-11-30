import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Plus, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { categoryMatchesType, type Category } from "@/components/TransactionForm";
import {
  MAX_SPLIT_PARTS, canSaveSplit, centsToInput, draftToInput, initialDraft, largestPartCategory, partCents,
  remainingCents, toCents, type DraftPart, type SplitPart, type SplitPartInput,
} from "@/lib/splits";

// The transaction being split. Its account, amount, date and type never
// change here; only how the amount is shared across categories.
export interface SplitTarget {
  date: string;
  description: string;
  amount_fx: number;
  type: "debit" | "credit" | "transfer";
  currency: string;
  account_name?: string | null;
  category_id: number | null;
  splits?: SplitPart[];
}

interface Props {
  open: boolean;
  onClose: () => void;
  tx: SplitTarget | null;
  categories: Category[];
  // A usually-split merchant's categories, most used first (amounts blank).
  suggestion?: number[] | null;
  onSave: (parts: SplitPartInput[]) => Promise<void>;
  // Shown for an existing split: back to one category.
  onUnsplit?: (categoryId: number | null) => Promise<void>;
}

function money(cents: number, currency: string): string {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(cents / 100);
  } catch {
    return (cents / 100).toFixed(2);
  }
}

function formatDay(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

// Native select (the platform picker on phones), grouped by parent, limited
// to categories that fit the transaction's direction (income on money in).
function CategorySelect({ value, onChange, categories, type, label, autoFocus }: {
  value: number | null;
  onChange: (id: number | null) => void;
  categories: Category[];
  type: SplitTarget["type"];
  label: string;
  autoFocus?: boolean;
}) {
  const fits = useMemo(() => categories.filter((c) => categoryMatchesType(c, type as "debit" | "credit")), [categories, type]);
  const fitIds = new Set(fits.map((c) => c.id));
  const parents = categories.filter((p) => p.parent_id === null && (fitIds.has(p.id) || fits.some((c) => c.parent_id === p.id)));
  return (
    <select aria-label={label} value={value ?? ""} autoFocus={autoFocus}
      onChange={(e) => onChange(e.target.value ? Number(e.target.value) : null)}
      className={cn("h-10 w-full min-w-0 rounded-md border border-input bg-background px-2 text-base md:text-sm",
        value == null && "text-muted-foreground")}>
      <option value="">Category…</option>
      {parents.map((p) => {
        const children = fits.filter((c) => c.parent_id === p.id);
        if (children.length === 0) return <option key={p.id} value={p.id}>{p.name}</option>;
        return (
          <optgroup key={p.id} label={p.name}>
            {fitIds.has(p.id) && <option value={p.id}>{p.name}</option>}
            {children.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </optgroup>
        );
      })}
    </select>
  );
}

export default function SplitDialog({ open, onClose, tx, categories, suggestion, onSave, onUnsplit }: Props) {
  const [parts, setParts] = useState<DraftPart[]>([]);
  const [active, setActive] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unsplitOpen, setUnsplitOpen] = useState(false);
  const [unsplitCategory, setUnsplitCategory] = useState<number | null>(null);
  const amountRefs = useRef<(HTMLInputElement | null)[]>([]);
  const focusIndex = useRef<number | null>(null);

  const isSplit = !!tx?.splits?.length;
  useEffect(() => {
    if (!open || !tx) return;
    setParts(initialDraft(tx.splits, suggestion, tx.category_id));
    setActive(0);
    setSaving(false);
    setError(null);
    setUnsplitOpen(false);
    setUnsplitCategory(tx.splits?.length ? largestPartCategory(tx.splits) : null);
  }, [open, tx, suggestion]);

  // Focus the amount of a part just added from the keyboard.
  useEffect(() => {
    if (focusIndex.current !== null) {
      amountRefs.current[focusIndex.current]?.focus();
      focusIndex.current = null;
    }
  }, [parts.length]);

  if (!tx) return null;
  const currency = tx.currency || "USD";
  const totalCents = toCents(Math.abs(tx.amount_fx));
  const remaining = remainingCents(totalCents, parts.map((p) => p.amount), currency);
  const canSave = !saving && canSaveSplit(totalCents, parts, currency);

  const update = (i: number, patch: Partial<DraftPart>) =>
    setParts((prev) => prev.map((p, j) => (j === i ? { ...p, ...patch } : p)));
  const addPart = (focus = false) => {
    if (parts.length >= MAX_SPLIT_PARTS) return;
    if (focus) focusIndex.current = parts.length;
    setParts((prev) => [...prev, { category_id: null, amount: "" }]);
    setActive(parts.length);
  };
  const removePart = (i: number) => {
    setParts((prev) => prev.filter((_, j) => j !== i));
    setActive((a) => Math.max(0, a > i ? a - 1 : Math.min(a, parts.length - 2)));
  };
  // "Put remaining here": the part takes whatever is left (its amount + remaining).
  const putRemaining = (i: number) => {
    const next = (partCents(parts[i].amount, currency) ?? 0) + remaining;
    if (next > 0) update(i, { amount: centsToInput(next) });
  };

  async function save() {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      await onSave(draftToInput(parts, currency));
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : "Couldn't save the split.");
    } finally {
      setSaving(false);
    }
  }

  async function unsplit() {
    if (!onUnsplit) return;
    setSaving(true);
    setError(null);
    try {
      await onUnsplit(unsplitCategory);
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : "Couldn't unsplit the transaction.");
    } finally {
      setSaving(false);
    }
  }

  const activePart = parts[active];
  const activeRestCents = activePart ? (partCents(activePart.amount, currency) ?? 0) + remaining : 0;

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{isSplit ? "Edit split" : "Split transaction"}</DialogTitle>
          <DialogDescription asChild>
            <div className="flex items-baseline justify-between gap-3 text-left text-sm">
              <span className="min-w-0">
                <span className="block truncate font-medium text-foreground">{tx.description || "—"}</span>
                <span className="block truncate text-xs">{[formatDay(tx.date), tx.account_name].filter(Boolean).join(" · ")}</span>
              </span>
              <span className="shrink-0 text-base font-semibold tabular-nums text-foreground" aria-label="Total">{money(totalCents, currency)}</span>
            </div>
          </DialogDescription>
        </DialogHeader>

        {unsplitOpen ? (
          <div className="space-y-3">
            <p className="text-sm">Put the whole {money(totalCents, currency)} in one category:</p>
            <CategorySelect label="Unsplit category" value={unsplitCategory} onChange={setUnsplitCategory}
              categories={categories} type={tx.type} />
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            <DialogFooter className="gap-2">
              <Button type="button" variant="outline" onClick={() => setUnsplitOpen(false)}>Back</Button>
              <Button type="button" disabled={saving} onClick={() => void unsplit()}>{saving ? "Saving…" : "Unsplit"}</Button>
            </DialogFooter>
          </div>
        ) : (
          <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); void save(); }}>
            <ul className="space-y-2" aria-label="Parts">
              {parts.map((p, i) => (
                <li key={i} className="space-y-1" onFocus={() => setActive(i)}>
                  <div className="flex items-center gap-2">
                    <div className="min-w-0 flex-1">
                      <CategorySelect label={`Part ${i + 1} category`} value={p.category_id}
                        onChange={(id) => update(i, { category_id: id })} categories={categories} type={tx.type} />
                    </div>
                    <Input aria-label={`Part ${i + 1} amount`} inputMode="decimal" autoComplete="off"
                      ref={(el) => { amountRefs.current[i] = el; }}
                      value={p.amount} placeholder="0.00"
                      onChange={(e) => update(i, { amount: e.target.value })}
                      onKeyDown={(e) => {
                        if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
                        e.preventDefault();
                        if (i === parts.length - 1) addPart(true);
                        else amountRefs.current[i + 1]?.focus();
                      }}
                      className={cn("w-28 shrink-0 text-right tabular-nums",
                        p.amount.trim() && (partCents(p.amount, currency) ?? 0) <= 0 && "border-destructive")} />
                    <Button type="button" variant="ghost" size="icon" className="h-9 w-9 shrink-0 text-muted-foreground"
                      aria-label={`Remove part ${i + 1}`} disabled={parts.length <= 1} onClick={() => removePart(i)}>
                      <X className="h-4 w-4" />
                    </Button>
                  </div>
                  {i === active && remaining !== 0 && activeRestCents > 0 && (
                    <button type="button" onClick={() => putRemaining(i)}
                      className="text-xs font-medium text-primary hover:underline">
                      Put remaining here ({money(activeRestCents, currency)})
                    </button>
                  )}
                </li>
              ))}
            </ul>

            <div className="flex items-center justify-between gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => addPart(true)} disabled={parts.length >= MAX_SPLIT_PARTS}>
                <Plus className="h-4 w-4" /> Add part
              </Button>
              <span role="status" aria-live="polite"
                className={cn("flex items-center gap-1 text-sm font-medium tabular-nums",
                  remaining === 0 ? "text-income" : remaining < 0 ? "text-destructive" : "text-muted-foreground")}>
                {remaining === 0 && <Check className="h-4 w-4" aria-hidden />}
                {remaining < 0 ? `Over by ${money(-remaining, currency)}` : `Remaining ${money(remaining, currency)}`}
              </span>
            </div>

            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}

            <DialogFooter className="gap-2 sm:justify-between">
              {isSplit && onUnsplit ? (
                <Button type="button" variant="ghost" className="text-muted-foreground" onClick={() => { setError(null); setUnsplitOpen(true); }}>
                  Unsplit
                </Button>
              ) : <span className="hidden sm:block" />}
              <div className="flex gap-2 sm:justify-end">
                <Button type="button" variant="outline" className="flex-1 sm:flex-none" onClick={onClose}>Cancel</Button>
                <Button type="submit" className="flex-1 sm:flex-none" disabled={!canSave}>{saving ? "Saving…" : "Save split"}</Button>
              </div>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
