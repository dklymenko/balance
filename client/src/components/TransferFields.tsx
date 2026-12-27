import { useEffect, useState } from "react";
import { ArrowLeftRight } from "lucide-react";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { Account } from "@/components/TransactionForm";
import { ACCOUNT_GROUPS } from "@/lib/accountGroups";
import { findCounterparts, type ConvertSource, type CounterpartCandidate } from "@/lib/transfers";

// Turning an expense or income into a transfer, inside the edit dialog: an
// expense becomes money moving out of its account into another of your
// accounts (income: into its account from another). A new transaction is
// created in the other account, or, when one with the same amount already
// sits there within a week, the person can link that one instead. The
// original's amount, date and account never change in the conversion itself.

interface Props {
  // The row being converted, with the amount and date as currently entered.
  source: ConvertSource;
  // Every account, to find the row's own account and its currency.
  accounts: Account[];
  // The accounts the other side can be in (never the row's own).
  choices: Account[];
  otherId: number | null;
  onOtherIdChange: (id: number | null) => void;
  // The existing row to link, or null to create a new one.
  linkId: number | null;
  onCheckingChange: (checking: boolean) => void;
  onLinkIdChange: (id: number | null) => void;
}

function money(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
}

export default function TransferFields({ source, accounts, choices, otherId, onOtherIdChange, linkId, onLinkIdChange, onCheckingChange }: Props) {
  const [checking, setChecking] = useState(false);
  const [lookupFailed, setLookupFailed] = useState(false);
  const [candidates, setCandidates] = useState<CounterpartCandidate[]>([]);

  const own = accounts.find((a) => a.id === source.account_id);
  const other = accounts.find((a) => a.id === otherId);
  const currency = own?.base_currency ?? "USD";
  const sameCurrency = !!other && other.base_currency === currency;
  const incoming = source.type === "credit";

  useEffect(() => {
    setLookupFailed(false);
    setChecking(false);
    setCandidates([]);
    onLinkIdChange(null);
    if (otherId == null || !sameCurrency) {
      onCheckingChange(false);
      return;
    }
    onCheckingChange(true);
    setChecking(true);
    let live = true;
    findCounterparts(source, otherId).then((found) => {
      if (!live) return;
      onCheckingChange(false);
      setChecking(false);
      setCandidates(found);
      onLinkIdChange(found[0]?.id ?? null);
    }).catch(() => {
      if (!live) return;
      setLookupFailed(true);
    });
    return () => { live = false; };
  }, [source, otherId, sameCurrency]); // eslint-disable-line react-hooks/exhaustive-deps -- onLinkIdChange is a state setter

  const ordered = ACCOUNT_GROUPS.flatMap(({ filter }) => choices.filter(filter));
  const ownName = source.account_name ?? own?.name ?? "this account";
  const [fromName, toName] = incoming ? [other?.name ?? "…", ownName] : [ownName, other?.name ?? "…"];
  const accountLabel = incoming ? "From account" : "To account";

  return (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <Label>{accountLabel}</Label>
        <Select value={otherId != null ? String(otherId) : ""} onValueChange={(v) => onOtherIdChange(v ? Number(v) : null)}>
          <SelectTrigger aria-label={accountLabel}>
            <SelectValue placeholder="Choose an account…" />
          </SelectTrigger>
          <SelectContent position="popper" className="max-h-72 overflow-y-auto">
            {ordered.map((a) => <SelectItem key={a.id} value={String(a.id)}>{a.name}</SelectItem>)}
          </SelectContent>
        </Select>
        <p className="text-xs text-muted-foreground">
          {incoming
            ? "Money that came in from another of your accounts. It won't count as income."
            : "Money that went to another of your accounts. It won't count as spending."}
        </p>
      </div>

      <p className="flex items-center gap-2 rounded-md bg-muted/50 px-3 py-2 text-sm" aria-label="Resulting transfer">
        <ArrowLeftRight className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span>{money(source.amount_fx, currency)} from {fromName} → {toName}</span>
      </p>

      {source.pending && otherId != null && !checking && !lookupFailed && candidates.length === 0 && (
        <p className="text-sm text-muted-foreground">
          Choose an account with a matching transaction to link this pending payment.
        </p>
      )}
      {lookupFailed && <p role="alert" className="text-sm text-destructive">
        Couldn't check for existing transactions. Choose the account again to retry.
      </p>}
      {candidates.length > 0 && (
        <fieldset className="space-y-2">
          <legend className="mb-1 text-sm font-medium">The other side</legend>
          {candidates.slice(0, 3).map((c) => (
            <label key={c.id} className="flex items-start gap-2 text-sm">
              <input type="radio" name="counterpart" className="mt-1" checked={linkId === c.id} onChange={() => onLinkIdChange(c.id)} />
              <span>
                Link with this existing transaction
                <span className="block text-xs text-muted-foreground">
                  {c.date} · {c.description || "No description"} · {money(c.amount_fx, currency)}{c.pending && " · Pending"}
                </span>
              </span>
            </label>
          ))}
          {!source.pending && (
            <label className="flex items-start gap-2 text-sm">
              <input type="radio" name="counterpart" className="mt-1" checked={linkId === null} onChange={() => onLinkIdChange(null)} />
              <span>Create a new transaction in {other?.name}</span>
            </label>
          )}
        </fieldset>
      )}
    </div>
  );
}
