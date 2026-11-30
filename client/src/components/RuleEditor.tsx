import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import TagPicker from "@/components/TagPicker";
import type { Account, Category, Tag } from "@/components/TransactionForm";
import {
  applyRule, centsToDollars, dollarsToCents, previewRule, saveRule,
  type RuleFields, type RulePreview, type TransactionRule,
} from "@/lib/categorization";

const ANY = "any";
const NONE = "none";
const USD = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export type RuleDraft = RuleFields & { id?: number };

interface Props {
  open: boolean;
  onClose: () => void;
  initial: RuleDraft | null;
  categories: Category[];
  tags: Tag[];
  accounts: Account[];
  canEdit: boolean;
  onSaved?: (rule: TransactionRule) => void;
  // After "Apply to these N" changed rows.
  onApplied?: (count: number) => void;
}

// Category list with children labelled under their parent.
export function categoryOptions(categories: Category[]): { id: number; label: string; kind?: Category["kind"] }[] {
  const byId = new Map(categories.map((c) => [c.id, c]));
  return categories
    .map((c) => {
      const parent = c.parent_id != null ? byId.get(c.parent_id) : undefined;
      return { id: c.id, label: parent ? `${parent.name} / ${c.name}` : c.name, kind: c.kind };
    })
    .sort((a, b) => a.label.localeCompare(b.label));
}

// What a saved rule does to a row, in words ("set the category to Rent, add the label Home").
export function describeActions(r: RuleFields, categoryName: (id: number) => string | undefined, tagName: (id: number) => string | undefined): string {
  const parts: string[] = [];
  if (r.set_category_id != null) parts.push(`set the category to ${categoryName(r.set_category_id) ?? "the chosen category"}`);
  if (r.set_label_ids.length) {
    const names = r.set_label_ids.map((id) => tagName(id) ?? "a label");
    parts.push(`add the label${names.length === 1 ? "" : "s"} ${names.join(", ")}`);
  }
  if (r.rename) parts.push(`rename it to "${r.rename}"`);
  return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts.join("");
}

export default function RuleEditor({ open, onClose, initial, categories, tags, accounts, canEdit, onSaved, onApplied }: Props) {
  const [name, setName] = useState("");
  const [contains, setContains] = useState("");
  const [startsWith, setStartsWith] = useState("");
  const [equals, setEquals] = useState("");
  const [minAmount, setMinAmount] = useState("");
  const [maxAmount, setMaxAmount] = useState("");
  const [direction, setDirection] = useState<string>(ANY);
  const [accountId, setAccountId] = useState<string>(ANY);
  const [categoryId, setCategoryId] = useState<string>(NONE);
  const [labelIds, setLabelIds] = useState<number[]>([]);
  const [rename, setRename] = useState("");
  const [preview, setPreview] = useState<RulePreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // After saving: the rule and the rows it matched, for "Apply to these N".
  const [saved, setSaved] = useState<{ rule: TransactionRule; preview: RulePreview } | null>(null);

  useEffect(() => {
    if (!open) return;
    const r = initial;
    setName(r?.name ?? "");
    setContains(r?.desc_contains ?? "");
    setStartsWith(r?.desc_starts_with ?? "");
    setEquals(r?.desc_equals ?? "");
    setMinAmount(centsToDollars(r?.amount_min_cents ?? null));
    setMaxAmount(centsToDollars(r?.amount_max_cents ?? null));
    setDirection(r?.direction ?? ANY);
    setAccountId(r?.account_id != null ? String(r.account_id) : ANY);
    setCategoryId(r?.set_category_id != null ? String(r.set_category_id) : NONE);
    setLabelIds(r?.set_label_ids ?? []);
    setRename(r?.rename ?? "");
    setPreview(null);
    setPreviewError(null);
    setError(null);
    setSaved(null);
  }, [open, initial]);

  const amountError = (minAmount.trim() && dollarsToCents(minAmount) == null) || (maxAmount.trim() && dollarsToCents(maxAmount) == null)
    ? "Enter amounts in dollars, like 25 or 25.50."
    : null;

  const fields: RuleFields = useMemo(() => ({
    name: name.trim(),
    priority: initial?.priority ?? 0,
    enabled: initial?.enabled ?? true,
    desc_contains: contains.trim() || null,
    desc_starts_with: startsWith.trim() || null,
    desc_equals: equals.trim() || null,
    amount_min_cents: dollarsToCents(minAmount),
    amount_max_cents: dollarsToCents(maxAmount),
    direction: direction === ANY ? null : (direction as "out" | "in"),
    account_id: accountId === ANY ? null : Number(accountId),
    set_category_id: categoryId === NONE ? null : Number(categoryId),
    set_label_ids: labelIds,
    rename: rename.trim() || null,
  }), [name, initial, contains, startsWith, equals, minAmount, maxAmount, direction, accountId, categoryId, labelIds, rename]);

  const hasCondition = !!(fields.desc_contains || fields.desc_starts_with || fields.desc_equals ||
    fields.amount_min_cents != null || fields.amount_max_cents != null || fields.direction || fields.account_id != null);
  const hasAction = fields.set_category_id != null || fields.set_label_ids.length > 0 || !!fields.rename;

  // Live "Matches N existing transactions", debounced; conditions only.
  const conditionKey = JSON.stringify([fields.desc_contains, fields.desc_starts_with, fields.desc_equals,
    fields.amount_min_cents, fields.amount_max_cents, fields.direction, fields.account_id]);
  useEffect(() => {
    if (!open || saved || !hasCondition || amountError) { setPreview(null); setPreviewError(null); return; }
    const ctrl = new AbortController();
    const timer = setTimeout(() => {
      const { desc_contains, desc_starts_with, desc_equals, amount_min_cents, amount_max_cents, direction: dir, account_id } = fields;
      previewRule({ desc_contains, desc_starts_with, desc_equals, amount_min_cents, amount_max_cents, direction: dir, account_id }, ctrl.signal)
        .then((p) => { setPreview(p); setPreviewError(null); })
        .catch((e: unknown) => {
          if ((e as { name?: string })?.name === "AbortError") return;
          setPreview(null);
          setPreviewError(e instanceof Error ? e.message : "Couldn't check matches.");
        });
    }, 350);
    return () => { clearTimeout(timer); ctrl.abort(); };
    // fields is covered by conditionKey (actions don't change the matches).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, saved, conditionKey, hasCondition, amountError]);

  const categoryName = (id: number) => categories.find((c) => c.id === id)?.name;
  const tagName = (id: number) => tags.find((t) => t.id === id)?.name;
  const accountName = (id: number) => accounts.find((a) => a.id === id)?.name;
  const options = useMemo(() => categoryOptions(categories), [categories]);
  const readOnly = !canEdit;

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (readOnly || saving) return;
    if (!hasCondition) { setError("Add at least one condition."); return; }
    if (!hasAction) { setError("Choose a category, a label or a new name."); return; }
    setSaving(true);
    setError(null);
    try {
      // Priority and the on/off switch are the list's to change, not the editor's.
      const body: Partial<typeof fields> = { ...fields };
      delete body.priority;
      delete body.enabled;
      const rule = await saveRule(initial?.id ? body : { ...body, enabled: true }, initial?.id);
      onSaved?.(rule);
      // The matches as the saved conditions see them.
      const p = await previewRule(rule).catch(() => null);
      if (p && p.count > 0) setSaved({ rule, preview: p });
      else onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't save the rule.");
    } finally {
      setSaving(false);
    }
  }

  async function handleApply() {
    if (!saved) return;
    const n = saved.preview.ids.length;
    const what = describeActions(saved.rule, categoryName, tagName);
    if (!window.confirm(`This will ${what} on ${n} existing transaction${n === 1 ? "" : "s"}. Continue?`)) return;
    setSaving(true);
    setError(null);
    try {
      const applied = await applyRule(saved.rule.id, saved.preview.ids);
      onApplied?.(applied);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't apply the rule.");
    } finally {
      setSaving(false);
    }
  }

  const title = readOnly ? "Rule" : initial?.id ? "Edit rule" : "New rule";

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="sm:max-w-lg max-h-[92vh] overflow-y-auto">
        {saved ? (
          <>
            <DialogHeader>
              <DialogTitle>Rule saved</DialogTitle>
              <DialogDescription>
                New transactions that match will be categorized automatically.
              </DialogDescription>
            </DialogHeader>
            <p className="text-sm">
              {saved.preview.count} existing transaction{saved.preview.count === 1 ? "" : "s"} match.
              Applying will {describeActions(saved.rule, categoryName, tagName)} on each.
              {saved.preview.count > saved.preview.ids.length && ` Only the newest ${saved.preview.ids.length} can be updated at once.`}
            </p>
            <SampleList preview={saved.preview} categoryName={categoryName} />
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={onClose}>Not now</Button>
              <Button type="button" disabled={saving} onClick={handleApply}>
                Apply to these {saved.preview.ids.length} existing transaction{saved.preview.ids.length === 1 ? "" : "s"}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>{title}</DialogTitle>
              <DialogDescription>
                {readOnly ? "Only a household admin can change rules." : "When a transaction matches every condition, the rule sets what you choose."}
              </DialogDescription>
            </DialogHeader>
            <form onSubmit={handleSave} className="space-y-4">
              <fieldset disabled={readOnly} className="space-y-4">
                <div className="space-y-1.5">
                  <Label htmlFor="rule-name">Name</Label>
                  <Input id="rule-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Named after the description if blank" maxLength={100} />
                </div>

                <section className="space-y-3">
                  <h3 className="text-sm font-medium">If the transaction</h3>
                  <div className="grid gap-3 sm:grid-cols-3">
                    <div className="space-y-1.5">
                      <Label htmlFor="rule-contains" className="text-xs text-muted-foreground">Description contains</Label>
                      <Input id="rule-contains" value={contains} onChange={(e) => setContains(e.target.value)} maxLength={200} />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="rule-starts" className="text-xs text-muted-foreground">Starts with</Label>
                      <Input id="rule-starts" value={startsWith} onChange={(e) => setStartsWith(e.target.value)} maxLength={200} />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="rule-equals" className="text-xs text-muted-foreground">Is exactly</Label>
                      <Input id="rule-equals" value={equals} onChange={(e) => setEquals(e.target.value)} maxLength={200} />
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1.5">
                      <Label htmlFor="rule-min" className="text-xs text-muted-foreground">Amount from ($)</Label>
                      <Input id="rule-min" inputMode="decimal" value={minAmount} onChange={(e) => setMinAmount(e.target.value)} placeholder="Any" />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="rule-max" className="text-xs text-muted-foreground">Amount to ($)</Label>
                      <Input id="rule-max" inputMode="decimal" value={maxAmount} onChange={(e) => setMaxAmount(e.target.value)} placeholder="Any" />
                    </div>
                  </div>
                  {amountError && <p className="text-xs text-destructive">{amountError}</p>}
                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1.5">
                      <Label className="text-xs text-muted-foreground">Money</Label>
                      <Select value={direction} onValueChange={setDirection} disabled={readOnly}>
                        <SelectTrigger aria-label="Money in or out"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value={ANY}>In or out</SelectItem>
                          <SelectItem value="out">Money out</SelectItem>
                          <SelectItem value="in">Money in</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="space-y-1.5">
                      <Label className="text-xs text-muted-foreground">Account</Label>
                      <Select value={accountId} onValueChange={setAccountId} disabled={readOnly}>
                        <SelectTrigger aria-label="Account"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value={ANY}>Any account</SelectItem>
                          {accounts.map((a) => <SelectItem key={a.id} value={String(a.id)}>{a.name}</SelectItem>)}
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                  <MatchLine preview={preview} error={previewError} hasCondition={hasCondition} />
                  {preview && preview.count > 0 && <SampleList preview={preview} categoryName={categoryName} accountName={accountName} />}
                </section>

                <section className="space-y-3">
                  <h3 className="text-sm font-medium">Then</h3>
                  <div className="space-y-1.5">
                    <Label className="text-xs text-muted-foreground">Set category</Label>
                    <Select value={categoryId} onValueChange={setCategoryId} disabled={readOnly}>
                      <SelectTrigger aria-label="Set category"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value={NONE}>Don't change</SelectItem>
                        {options
                          .filter((c) => fields.direction !== "out" || c.kind !== "income")
                          .map((c) => <SelectItem key={c.id} value={String(c.id)}>{c.label}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <Label className="text-xs text-muted-foreground">Add labels</Label>
                    <div className="flex min-h-9 w-full items-center rounded-md border border-input bg-transparent px-3 py-1">
                      <TagPicker allTags={tags} selectedIds={labelIds} onChange={readOnly ? () => {} : setLabelIds} />
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="rule-rename" className="text-xs text-muted-foreground">Rename to</Label>
                    <Input id="rule-rename" value={rename} onChange={(e) => setRename(e.target.value)} placeholder="Keep the description" maxLength={200} />
                  </div>
                </section>
              </fieldset>

              {error && <p role="alert" className="text-sm text-destructive">{error}</p>}

              <DialogFooter>
                <Button type="button" variant="outline" onClick={onClose}>{readOnly ? "Close" : "Cancel"}</Button>
                {!readOnly && (
                  <Button type="submit" disabled={saving || !!amountError}>{saving ? "Saving…" : "Save rule"}</Button>
                )}
              </DialogFooter>
            </form>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function MatchLine({ preview, error, hasCondition }: { preview: RulePreview | null; error: string | null; hasCondition: boolean }) {
  if (!hasCondition) return <p className="text-xs text-muted-foreground">Add a condition to see which transactions match.</p>;
  if (error) return <p className="text-xs text-destructive">{error}</p>;
  if (!preview) return <p className="text-xs text-muted-foreground">Checking matches…</p>;
  return (
    <p role="status" className="text-sm font-medium">
      Matches {preview.count} existing transaction{preview.count === 1 ? "" : "s"}
    </p>
  );
}

function SampleList({ preview, categoryName, accountName }: {
  preview: RulePreview;
  categoryName: (id: number) => string | undefined;
  accountName?: (id: number) => string | undefined;
}) {
  return (
    <ul aria-label="Matching transactions" className="max-h-48 divide-y overflow-y-auto rounded-md border text-sm">
      {preview.sample.map((r) => (
        <li key={r.id} className="flex items-center gap-3 px-3 py-1.5">
          <span className="w-20 shrink-0 text-xs tabular-nums text-muted-foreground">{r.date}</span>
          <span className="min-w-0 flex-1">
            <span className="block truncate">{r.description || "—"}</span>
            <span className="block truncate text-xs text-muted-foreground">
              {[r.category_id != null ? categoryName(r.category_id) : "Uncategorized", accountName?.(r.account_id)].filter(Boolean).join(" · ")}
            </span>
          </span>
          <span className="shrink-0 tabular-nums">{r.type === "debit" ? "−" : "+"}{USD.format(r.amount_fx)}</span>
        </li>
      ))}
      {preview.count > preview.sample.length && (
        <li className="px-3 py-1.5 text-xs text-muted-foreground">and {preview.count - preview.sample.length} more</li>
      )}
    </ul>
  );
}
