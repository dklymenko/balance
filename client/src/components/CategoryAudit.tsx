import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

type Category = { id: number; name: string; parent_id: number | null; exclude_from_reports?: boolean };
type Usage = { id: number | null; total: number; recent: number };
type Preview = { version: string; count: number; parts: number; unreviewed: number; source: string; target: string };

async function request<T>(path: string, body?: object): Promise<T> {
  const response = await fetch("/api/categories/" + path, body ? {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  } : undefined);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? "Could not load category information.");
  return data;
}

function transactionCount(n: number) {
  return `${n} transaction${n === 1 ? "" : "s"}`;
}

export default function CategoryAudit({ categories }: { categories: Category[] }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [usage, setUsage] = useState<Usage[] | null>(null);
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState("frequent");
  const [source, setSource] = useState<Category | null>(null);
  const [to, setTo] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState("");
  const [result, setResult] = useState("");

  const byId = new Map(categories.map(c => [c.id, c]));
  function label(c: Category) {
    const parent = c.parent_id == null ? null : byId.get(c.parent_id);
    return parent ? `${parent.name} / ${c.name}` : c.name;
  }
  function excluded(c: Category) {
    return !!(c.exclude_from_reports || (c.parent_id && byId.get(c.parent_id)?.exclude_from_reports));
  }
  const counts = new Map(usage?.map(u => [u.id, u]));
  const parents = new Set(categories.map(c => c.parent_id));
  const all = categories.map(c => ({
    category: c, name: label(c), total: counts.get(c.id)?.total ?? 0, recent: counts.get(c.id)?.recent ?? 0,
  })).sort((a, b) => a.name.localeCompare(b.name));
  const rows = all.filter(row => row.name.toLowerCase().includes(search.trim().toLowerCase()))
    .sort((a, b) => sort === "frequent" ? b.recent - a.recent || b.total - a.total : a.recent - b.recent || a.total - b.total);
  const inactive = all.filter(r => !r.recent && !parents.has(r.category.id)).length;
  const destination = byId.get(Number(to));

  function resetMove() {
    setSource(null);
    setTo("");
    setPreview(null);
    setError("");
  }

  async function loadUsage() {
    setBusy(true);
    setUsage(null);
    try {
      const data = await request<{ rows: Usage[] }>("usage");
      setUsage(data.rows);
    } catch {
      setError("Could not load category usage. Reopen this window to retry.");
    } finally {
      setBusy(false);
    }
  }

  async function move() {
    if (!source || !destination || busy) return;
    setBusy(true);
    setError("");
    try {
      const data = await request<Preview>("remap", {
        from: source.id, to: destination.id, mode: preview ? "apply" : "preview", version: preview?.version,
      });
      if (!preview) {
        setPreview(data);
      } else {
        setResult(`Moved ${transactionCount(data.count)} from ${data.source} to ${data.target}.`);
        resetMove();
        await loadUsage();
      }
    } catch (err) {
      setPreview(null);
      setError(err instanceof Error ? err.message : "Could not move transactions.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button size="sm" variant="outline" onClick={() => {
        resetMove(); setResult(""); setSearch(""); setOpen(true); void loadUsage();
      }}>Review usage</Button>
      <Dialog open={open} onOpenChange={next => { if (!busy) setOpen(next); }}>
        <DialogContent className="max-h-[90dvh] max-w-2xl grid-cols-[minmax(0,1fr)] overflow-y-auto">
          <DialogHeader><DialogTitle>{source ? "Move past transactions" : "Category usage"}</DialogTitle></DialogHeader>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          {result && <p role="status" className="text-sm break-words">{result}</p>}
          {source ? (
            <>
              <p className="text-sm break-words">Move all transactions and split parts assigned directly to <strong>{label(source)}</strong>. Subcategories, rules and both categories stay in place.</p>
              <label className="grid min-w-0 gap-1 text-sm">
                Destination category
                <select className="w-full min-w-0 rounded-md border bg-background p-2" value={to}
                  disabled={busy} onChange={e => { setTo(e.target.value); setPreview(null); setError(""); }}>
                  <option value="">Choose a category…</option>
                  {all.filter(r => r.category.id !== source.id).map(r => (
                    <option key={r.category.id} value={r.category.id}>{r.name}</option>
                  ))}
                </select>
              </label>
              {preview && destination && (
                <div className="space-y-2 rounded-md border p-3 text-sm break-words">
                  <p><strong>{transactionCount(preview.count)}</strong> from {preview.source} to {preview.target}, including {preview.parts} matching split {preview.parts === 1 ? "part" : "parts"}.</p>
                  <p>Amounts and review status stay the same. {preview.unreviewed} {preview.unreviewed === 1 ? "still needs" : "still need"} review.</p>
                  {excluded(source) !== excluded(destination) && (
                    <p>Report totals may change. The destination category is {excluded(destination) ? "excluded from" : "included in"} reports.</p>
                  )}
                  <p>This move applies to all dates and cannot be automatically undone.</p>
                </div>
              )}
              <div className="flex flex-wrap justify-end gap-2">
                <Button variant="outline" disabled={busy} onClick={resetMove}>Back</Button>
                <Button disabled={busy || !destination} onClick={move}>
                  {busy ? "Working…" : preview ? "Confirm move" : "Preview move"}
                </Button>
              </div>
            </>
          ) : usage ? (
            <>
              <div className="space-y-1 text-sm text-muted-foreground">
                <p>{inactive} categories without children had no activity in the last 365 days. Check rules and seasonal expenses before consolidating them.</p>
                <p>For frequent categories, consider a subcategory if it would change how you budget.</p>
                <p>Counts include split transactions once per category. Parent counts exclude subcategories. Transactions with an uncategorized line: {counts.get(null)?.total ?? 0}.</p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Input className="min-w-32 flex-1" value={search} onChange={e => setSearch(e.target.value)}
                  aria-label="Search category usage" placeholder="Search categories" />
                <select className="rounded-md border bg-background px-2 py-1 text-sm" value={sort}
                  aria-label="Sort category usage" onChange={e => setSort(e.target.value)}>
                  <option value="frequent">Most used first</option>
                  <option value="rare">Least used first</option>
                </select>
              </div>
              <div className="max-h-[50dvh] divide-y overflow-y-auto">
                {!rows.length && <p className="text-sm">No matching categories.</p>}
                {rows.map(({ category, name, total, recent }) => (
                  <div key={category.id} className="flex items-center justify-between gap-2 py-2">
                    <div className="min-w-0 text-sm break-words">{name}
                      <p className="text-xs text-muted-foreground">{recent} in 365 days · {total} all time</p>
                    </div>
                    {total > 0 && <Button variant="outline" size="sm" aria-label={`Move transactions from ${name}`}
                      onClick={() => { setSource(category); setResult(""); }}>Move…</Button>}
                  </div>
                ))}
              </div>
            </>
          ) : busy && <p>Loading usage…</p>}
        </DialogContent>
      </Dialog>
    </>
  );
}
