import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { Account } from "@/components/SortableAccountRow";
import { localYmd } from "@/lib/dateFilters";

export interface BalanceCorrectionPayload {
  balance: number;
  reason: string;
  date: string; // always today
}

interface Props {
  account: Account | null;
  onClose: () => void;
  onSave: (data: BalanceCorrectionPayload) => Promise<void>;
}

const DEFAULT_REASON = "Balance correction";

export default function BalanceCorrectionDialog({ account, onClose, onSave }: Props) {
  const [balance, setBalance] = useState("");
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!account) return;
    setBalance(String(account.balance));
    setReason("");
    setError(null);
  }, [account]);

  const target = balance.trim() === "" ? NaN : Number(balance);
  const difference = account && Number.isFinite(target) ? Math.round((target - account.balance) * 100) / 100 : null;

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!Number.isFinite(target)) {
      setError("Enter a valid balance.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      // Dated today (device time); the reason is optional.
      await onSave({ balance: target, reason: reason.trim() || DEFAULT_REASON, date: localYmd() });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't correct the balance.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={!!account} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Correct balance</DialogTitle>
          <DialogDescription>
            This creates a Correction transaction and keeps the account history intact. It is excluded from spending and income reports.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <Label>Account</Label>
            <p className="text-sm font-medium">{account?.name}</p>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="current-balance">Current balance</Label>
              <Input id="current-balance" value={account?.balance ?? ""} readOnly aria-readonly="true" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="corrected-balance">Real balance ({account?.base_currency})</Label>
              <Input id="corrected-balance" type="number" step="0.01" value={balance} onChange={(event) => setBalance(event.target.value)} required autoFocus />
            </div>
          </div>
          {difference !== null && difference !== 0 && (
            <p className="text-sm text-muted-foreground">
              Adds a {difference > 0 ? "+" : "−"}{Math.abs(difference).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} {account?.base_currency} Correction dated today.
            </p>
          )}
          <div className="space-y-1.5">
            <Label htmlFor="correction-reason">Note (optional)</Label>
            <Input id="correction-reason" value={reason} onChange={(event) => setReason(event.target.value)} placeholder="e.g. Reconciled with bank statement" maxLength={10000} />
          </div>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={saving}>{saving ? "Saving…" : "Save correction"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
