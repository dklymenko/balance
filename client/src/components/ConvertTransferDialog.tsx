import { useEffect, useState } from "react";
import { ArrowLeftRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { selectableAccounts, type Account } from "@/components/TransactionForm";
import { convertToTransfer, findCounterparts, type ConvertSource, type CounterpartCandidate } from "@/lib/transfers";

// "Convert to transfer…": an expense becomes money moving out of its account
// into another of your accounts (income: into its account from
// another). A new transaction is created in the other account, or, when one
// with the same amount already sits there within a week, the person can link
// that one instead. The original's amount, date and account never change.

interface Props {
  open: boolean;
  onClose: () => void;
  tx: ConvertSource | null;
  accounts: Account[];
  onDone: () => void;
}

function money(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
}

export default function ConvertTransferDialog({ open, onClose, tx, accounts, onDone }: Props) {
  const [otherId, setOtherId] = useState<number | null>(null);
  const [candidates, setCandidates] = useState<CounterpartCandidate[]>([]);
  // The existing row to link, or null to create a new one.
  const [linkId, setLinkId] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setOtherId(null);
    setCandidates([]);
    setLinkId(null);
    setError(null);
  }, [open, tx?.id]);

  const own = accounts.find((a) => a.id === tx?.account_id);
  const other = accounts.find((a) => a.id === otherId);
  const currency = own?.base_currency ?? "USD";
  const sameCurrency = !!other && other.base_currency === currency;

  useEffect(() => {
    if (!open || !tx || otherId == null || !sameCurrency) {
      setCandidates([]);
      setLinkId(null);
      return;
    }
    let live = true;
    findCounterparts(tx, otherId).then((found) => {
      if (!live) return;
      setCandidates(found);
      setLinkId(found[0]?.id ?? null);
    }).catch(() => { if (live) setCandidates([]); });
    return () => { live = false; };
  }, [open, tx, otherId, sameCurrency]);

  if (!tx) return null;
  const choices = selectableAccounts(accounts).filter((a) => a.id !== tx.account_id);
  const ownName = tx.account_name ?? own?.name ?? "this account";
  const [fromName, toName] = tx.type === "credit" ? [other?.name ?? "…", ownName] : [ownName, other?.name ?? "…"];

  async function submit() {
    if (otherId == null || !tx) return;
    setSaving(true);
    setError(null);
    try {
      await convertToTransfer(tx.id, otherId, linkId);
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't convert to a transfer");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Convert to transfer</DialogTitle>
          <DialogDescription>
            {tx.type === "credit"
              ? "Money that came in from another of your accounts. It won't count as income."
              : "Money that went to another of your accounts. It won't count as spending."}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <label className="block space-y-1.5">
            <span className="text-sm font-medium">{tx.type === "credit" ? "From account" : "To account"}</span>
            <select aria-label="Other account" value={otherId ?? ""}
              onChange={(e) => setOtherId(e.target.value ? Number(e.target.value) : null)}
              className="h-10 w-full rounded-md border border-input bg-background px-2 text-base md:text-sm">
              <option value="">Choose an account…</option>
              {choices.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          </label>

          <p className="flex items-center gap-2 rounded-md bg-muted/50 px-3 py-2 text-sm" aria-label="Resulting transfer">
            <ArrowLeftRight className="h-4 w-4 shrink-0 text-muted-foreground" />
            <span>{money(tx.amount_fx, currency)} from {fromName} → {toName}</span>
          </p>

          {candidates.length > 0 && (
            <fieldset className="space-y-2">
              <legend className="mb-1 text-sm font-medium">The other side</legend>
              {candidates.slice(0, 3).map((c) => (
                <label key={c.id} className="flex items-start gap-2 text-sm">
                  <input type="radio" name="counterpart" className="mt-1" checked={linkId === c.id} onChange={() => setLinkId(c.id)} />
                  <span>
                    Link with this existing transaction
                    <span className="block text-xs text-muted-foreground">
                      {c.date} · {c.description || "No description"} · {money(c.amount_fx, currency)}
                    </span>
                  </span>
                </label>
              ))}
              <label className="flex items-start gap-2 text-sm">
                <input type="radio" name="counterpart" className="mt-1" checked={linkId === null} onChange={() => setLinkId(null)} />
                <span>Create a new transaction in {other?.name}</span>
              </label>
            </fieldset>
          )}

          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
          <Button type="button" disabled={otherId == null || saving} onClick={submit}>
            {saving ? "Converting…" : "Convert to transfer"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
