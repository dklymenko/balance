import ServiceActivity, { type Service } from "./ServiceActivity";
import { useEffect, useState } from "react";
import { Repeat } from "lucide-react";

interface Subscription {
  merchant: string;
  description: string;
  category_name: string | null;
  monthly_usd: number;
  last_charge: string;
  charges: number;
}

const USD = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
});

// Recurring charges detected from the household's own ledger (monthly cadence,
// stable amount). Read-only insight -- the retention answer to "what am I
// actually paying for every month?". Rendered as a report view inside the
// Reports page (rail entry "subscriptions").
export default function SubscriptionsReport() {
  const [services, setServices] = useState<Service[]>([]);
  const [retry, setRetry] = useState(0);
  const [subs, setSubs] = useState<Subscription[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setLoading(true);
    setError(null);
    const controller = new AbortController();
    fetch("/api/insights/subscriptions", { signal: controller.signal })
      .then((r) => {
        if (!r.ok) throw new Error(`Request failed (${r.status})`);
        return r.json();
      })
      .then((d: { subscriptions?: Subscription[]; total_monthly_usd?: number; services?: Service[] }) => {
        if (!Array.isArray(d.subscriptions) || typeof d.total_monthly_usd !== "number" ||
            (d.services !== undefined && !Array.isArray(d.services))) throw new Error("Invalid subscriptions response");
        if (controller.signal.aborted) return;
        setServices(d.services ?? []);
        setSubs(d.subscriptions);
        setTotal(d.total_monthly_usd);
        setError(null);
      })
      .catch(() => { if (!controller.signal.aborted) setError("Couldn't load recurring charges. Please try again."); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [retry]);

  return (
    <div className="max-w-2xl space-y-6">
      <p className="text-sm text-muted-foreground">
        Keep one Streaming category and put the service name in each transaction description.
      </p>

      {error ? (
        <p role="alert" className="rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/30 dark:text-red-300">
          {error} <button type="button" className="underline" onClick={() => setRetry((n) => n + 1)}>Retry</button>
        </p>
      ) : loading ? (
        <p className="text-sm text-muted-foreground">Looking for recurring charges…</p>
      ) : subs.length === 0 ? (
        <div className="rounded-lg border py-10 px-6 text-center text-sm text-muted-foreground">
          No subscriptions detected yet. Monthly estimates need three regularly spaced posted charges
          at a similar price. Excluded charges are hidden. Use the Streaming or Subscriptions category
          to see individual services even before a monthly pattern emerges.
        </div>
      ) : (
        <>
          <div className="rounded-lg border p-4">
            <p className="text-xs font-medium uppercase tracking-widest text-muted-foreground">
              {subs.length} recurring charge{subs.length !== 1 ? "s" : ""}
            </p>
            <p className="mt-1 text-3xl font-bold tabular-nums">
              {USD.format(total)}<span className="text-base font-medium text-muted-foreground"> / month</span>
            </p>
          </div>

          <ul className="rounded-lg border divide-y">
            {subs.map((s) => (
              <li key={s.merchant} className="flex items-center gap-3 px-4 py-3">
                <Repeat className="h-4 w-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{s.description}</p>
                  <p className="truncate text-xs text-muted-foreground">
                    {[s.category_name, `${s.charges} charges`, `last on ${s.last_charge}`]
                      .filter(Boolean).join(" · ")}
                  </p>
                </div>
                <p className="shrink-0 text-sm font-semibold tabular-nums">
                  {USD.format(s.monthly_usd)}<span className="text-xs font-normal text-muted-foreground">/mo</span>
                </p>
              </li>
            ))}
          </ul>
        </>
      )}
      {!loading && !error && <ServiceActivity services={services} />}
    </div>
  );
}
