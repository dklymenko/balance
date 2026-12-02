import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowDown, ArrowUp, ChevronLeft, ListFilter, Pencil, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import PageContainer from "@/components/PageContainer";
import RuleEditor, { describeActions, type RuleDraft } from "@/components/RuleEditor";
import type { Account, Category, Tag } from "@/components/TransactionForm";
import { apiFetch, getMe, requireOk, type Me } from "@/lib/api";
import {
  deleteRule, describeConditions, fetchRules, reorderRules, saveRule, type TransactionRule,
} from "@/lib/categorization";
import { cn } from "@/lib/utils";

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim() ? error.message : fallback;
}

async function listOf<T>(path: string, fallback: string): Promise<T[]> {
  const res = await requireOk(await apiFetch(path), fallback);
  const rows = await res.json();
  return Array.isArray(rows) ? rows : [];
}

const NEW_RULE: RuleDraft = {
  name: "", priority: 0, enabled: true, desc_contains: null, desc_starts_with: null, desc_equals: null,
  amount_min_cents: null, amount_max_cents: null, direction: null, account_id: null, set_category_id: null,
  set_label_ids: [], rename: null,
};

export default function TransactionRules() {
  const [me, setMe] = useState<Me | null>(null);
  const [rules, setRules] = useState<TransactionRule[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<RuleDraft | null>(null);

  const isAdmin = me?.user.role === "admin";

  async function load() {
    try {
      const [m, list, cats, tagList, accs] = await Promise.all([
        getMe(), fetchRules(),
        listOf<Category>("/api/categories", "Couldn't load categories."),
        listOf<Tag>("/api/tags", "Couldn't load labels."),
        listOf<Account>("/api/accounts", "Couldn't load accounts."),
      ]);
      setMe(m);
      setRules(list);
      setCategories(cats);
      setTags(tagList);
      setAccounts(accs);
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause, "Couldn't load rules."));
    }
  }

  useEffect(() => { load().finally(() => setLoading(false)); }, []);

  const categoryName = (id: number) => categories.find((c) => c.id === id)?.name;
  const tagName = (id: number) => tags.find((t) => t.id === id)?.name;
  const accountName = (id: number) => accounts.find((a) => a.id === id)?.name;

  async function run(action: () => Promise<void>, fallback: string) {
    setBusy(true);
    setNotice(null);
    try {
      await action();
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause, fallback));
    } finally {
      setBusy(false);
    }
  }

  const toggle = (rule: TransactionRule) => run(async () => {
    const updated = await saveRule({ enabled: !rule.enabled }, rule.id);
    setRules((prev) => prev.map((r) => (r.id === rule.id ? updated : r)));
  }, "Couldn't change the rule.");

  const move = (index: number, delta: number) => run(async () => {
    const ids = rules.map((r) => r.id);
    const [id] = ids.splice(index, 1);
    ids.splice(index + delta, 0, id);
    setRules(await reorderRules(ids));
  }, "Couldn't reorder the rules.");

  const remove = (rule: TransactionRule) => {
    if (!window.confirm(`Delete the rule "${rule.name}"? Transactions it already changed stay as they are.`)) return;
    void run(async () => {
      await deleteRule(rule.id);
      setRules((prev) => prev.filter((r) => r.id !== rule.id));
    }, "Couldn't delete the rule.");
  };

  return (
    <PageContainer width="max-w-3xl" className="py-6 space-y-6">
      <div className="space-y-1">
        <Link to="/settings/household" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
          <ChevronLeft className="h-4 w-4" /> Settings
        </Link>
        <div className="flex items-center justify-between gap-3">
          <h1 className="text-xl font-bold tracking-tight">Transaction rules</h1>
          {isAdmin && rules.length > 0 && (
            <Button size="sm" className="shrink-0" onClick={() => setEditing(NEW_RULE)} aria-label="New rule">
              <Plus className="h-4 w-4" /> <span className="hidden sm:inline">New rule</span>
            </Button>
          )}
        </div>
        <p className="text-sm text-muted-foreground">
          Rules suggest the category, labels or name for transactions that match, and you can apply them to
          existing ones. They run in order; the first rule that matches wins.
        </p>
        <p className="text-xs text-muted-foreground">Rules on this Mac: they aren't shared with Balance Cloud.</p>
      </div>

      {error && (
        <p role="alert" className="rounded-md border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/30 dark:text-red-300">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="rounded-md border border-green-300 bg-green-50 px-3 py-2 text-sm text-green-700 dark:border-green-900 dark:bg-green-950/30 dark:text-green-300">
          {notice}
        </p>
      )}

      {loading ? (
        <div className="space-y-2">
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-16 w-full" />
        </div>
      ) : rules.length === 0 ? (
        <div className="rounded-lg border px-6 py-10 text-center space-y-3">
          <ListFilter className="mx-auto h-6 w-6 text-muted-foreground" />
          <p className="font-medium">No rules yet</p>
          <p className="mx-auto max-w-md text-sm text-muted-foreground">
            Tip: on any transaction, choose "Always categorize like this" to start a rule from it.
          </p>
          {isAdmin ? (
            <Button size="sm" onClick={() => setEditing(NEW_RULE)}>
              <Plus className="h-4 w-4" /> New rule
            </Button>
          ) : (
            <p className="text-xs text-muted-foreground">Only a household admin can add rules.</p>
          )}
        </div>
      ) : (
        <ol className="divide-y rounded-lg border" aria-label="Rules">
          {rules.map((rule, i) => (
            <li key={rule.id} className={cn("flex items-start gap-3 px-3 py-3 sm:px-4", !rule.enabled && "opacity-60")}>
              <span className="mt-0.5 w-5 shrink-0 text-right text-xs tabular-nums text-muted-foreground">{i + 1}</span>
              <button type="button" className="min-w-0 flex-1 text-left" onClick={() => setEditing(rule)}>
                <span className="block truncate text-sm font-medium">{rule.name}</span>
                <span className="block text-xs text-muted-foreground">
                  If {describeConditions(rule, accountName) || "—"}
                </span>
                <span className="block text-xs text-muted-foreground">
                  Then {describeActions(rule, categoryName, tagName) || "—"}
                </span>
              </button>
              <div className="flex shrink-0 items-center gap-0.5">
                {isAdmin ? (
                  <>
                    <label className="mr-1 flex items-center gap-1.5 text-xs text-muted-foreground">
                      <input type="checkbox" className="h-4 w-4" checked={rule.enabled} disabled={busy}
                        aria-label={`Enabled: ${rule.name}`} onChange={() => toggle(rule)} />
                      <span className="hidden sm:inline">On</span>
                    </label>
                    <Button variant="ghost" size="icon" className="h-7 w-7" disabled={busy || i === 0}
                      aria-label={`Move ${rule.name} up`} onClick={() => move(i, -1)}>
                      <ArrowUp className="h-3.5 w-3.5" />
                    </Button>
                    <Button variant="ghost" size="icon" className="h-7 w-7" disabled={busy || i === rules.length - 1}
                      aria-label={`Move ${rule.name} down`} onClick={() => move(i, 1)}>
                      <ArrowDown className="h-3.5 w-3.5" />
                    </Button>
                    <Button variant="ghost" size="icon" className="hidden h-7 w-7 sm:inline-flex" aria-label={`Edit ${rule.name}`} onClick={() => setEditing(rule)}>
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button variant="ghost" size="icon" className="h-7 w-7 text-muted-foreground hover:text-destructive" disabled={busy}
                      aria-label={`Delete ${rule.name}`} onClick={() => remove(rule)}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </>
                ) : (
                  <span className="text-xs text-muted-foreground">{rule.enabled ? "On" : "Off"}</span>
                )}
              </div>
            </li>
          ))}
        </ol>
      )}

      {!loading && rules.length > 0 && !isAdmin && (
        <p className="text-xs text-muted-foreground">Only a household admin can change rules.</p>
      )}

      <RuleEditor
        open={editing !== null}
        onClose={() => setEditing(null)}
        initial={editing}
        categories={categories}
        tags={tags}
        accounts={accounts}
        canEdit={isAdmin}
        onSaved={(rule) => setRules((prev) => prev.some((r) => r.id === rule.id)
          ? prev.map((r) => (r.id === rule.id ? rule : r))
          : [...prev, rule])}
        onApplied={(n) => setNotice(n === 0
          ? "Those transactions already matched the rule, so nothing changed."
          : `Updated ${n} transaction${n === 1 ? "" : "s"}.`)}
      />
    </PageContainer>
  );
}
