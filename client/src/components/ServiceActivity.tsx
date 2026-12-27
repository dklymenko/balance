import type { ReactNode } from "react";

export interface Service {
  key: string;
  name: string;
  total_cents: number;
  charges: { id: number; date: string; category_name: string | null; description: string; amount_usd: number }[];
  track_key?: string | null;
}

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export default function ServiceActivity({ services, actions }: {
  services: Service[];
  actions?: (service: Service) => ReactNode;
}) {
  if (!services.length) return null;
  return (
    <section aria-label="Spending by service" className="space-y-2">
      <h2 className="text-sm font-semibold">Spending by service</h2>
      <p className="text-xs text-muted-foreground">
        Posted charges over the last 365 days. Expand a service to see its charges.
        These totals include one-time purchases and are separate from monthly estimates.
      </p>
      <div className="divide-y rounded-lg border">
        {services.map((s) => (
          <details key={s.key}>
            <summary className="cursor-pointer px-4 py-3 text-sm">
              <span className="float-right ml-2 font-semibold tabular-nums">{usd.format(s.total_cents / 100)}</span>
              <span className="font-medium [overflow-wrap:anywhere]">{s.name}</span>
              <span className="block pl-4 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {s.charges.length} charge{s.charges.length === 1 ? "" : "s"} · {s.charges[0].category_name || "Uncategorized"}
              </span>
            </summary>
            <ul className="max-h-56 space-y-2 overflow-y-auto px-4 pb-3">
              {s.charges.map((c) => (
                <li key={c.id} className="flex items-baseline justify-between gap-3 text-xs">
                  <span className="min-w-0 [overflow-wrap:anywhere]">
                    {c.description || "No description"}
                    <span className="block text-muted-foreground">{c.date} · {c.category_name || "Uncategorized"}</span>
                  </span>
                  <span className="shrink-0 tabular-nums">{usd.format(c.amount_usd / 100)}</span>
                </li>
              ))}
            </ul>
            {actions?.(s)}
          </details>
        ))}
      </div>
    </section>
  );
}
