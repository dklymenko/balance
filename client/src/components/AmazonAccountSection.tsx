import { useEffect, useRef, useState } from "react";
import { getDesktopBridge } from "@/lib/desktopBridge";

interface AccountOption {
  id: number;
  name: string;
  is_active?: boolean;
}

// Desktop-only: the account (card) the owner uses on Amazon. Amazon charges
// in it are offered for order matching, and CSV-imported Amazon matches are
// assigned to it. Stored on this machine only; never synced.
export default function AmazonAccountSection() {
  const desktop = getDesktopBridge() != null;
  const [accounts, setAccounts] = useState<AccountOption[] | null>(null);
  const [value, setValue] = useState<string>("");
  const [error, setError] = useState<string | null>(null);
  const sectionRef = useRef<HTMLElement>(null);

  // The Transactions banner links here with #amazon-account.
  useEffect(() => {
    if (accounts !== null && window.location.hash === "#amazon-account") {
      sectionRef.current?.scrollIntoView?.({ block: "center" });
    }
  }, [accounts]);

  useEffect(() => {
    if (!desktop) return;
    let active = true;
    void (async () => {
      try {
        const [accRes, setRes] = await Promise.all([fetch("/api/accounts"), fetch("/api/settings")]);
        if (!accRes.ok || !setRes.ok) throw new Error("load failed");
        const list = await accRes.json() as AccountOption[];
        const current = await setRes.json() as { amazon_account_id: number | null };
        if (!active) return;
        setAccounts(Array.isArray(list) ? list : []);
        setValue(current.amazon_account_id != null ? String(current.amazon_account_id) : "");
      } catch {
        if (active) setError("Couldn't load accounts.");
      }
    })();
    return () => { active = false; };
  }, [desktop]);

  if (!desktop) return null;

  async function save(next: string) {
    const previous = value;
    setValue(next);
    setError(null);
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amazon_account_id: next ? Number(next) : null }),
      });
      if (!res.ok) throw new Error("save failed");
    } catch {
      setValue(previous);
      setError("Couldn't save the Amazon account.");
    }
  }

  const options = (accounts ?? []).filter(a => a.is_active !== false || String(a.id) === value);

  return (
    <section id="amazon-account" ref={sectionRef} className="space-y-2">
      <h2 className="text-sm font-medium"><label htmlFor="amazon-account-select">Amazon account</label></h2>
      <p className="text-xs text-muted-foreground">
        The card you use on Amazon. Balance offers to match its Amazon charges, including ones imported
        from your bank, to your order history. Saved on this computer only.
      </p>
      <select
        id="amazon-account-select"
        value={value}
        disabled={accounts === null}
        onChange={(e) => void save(e.target.value)}
        className="rounded-md border bg-background px-3 py-1.5 text-sm"
      >
        <option value="">None</option>
        {options.map(a => <option key={a.id} value={String(a.id)}>{a.name}</option>)}
      </select>
      {error && <p role="alert" className="text-xs text-red-600">{error}</p>}
    </section>
  );
}
