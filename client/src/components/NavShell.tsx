import { NavLink, Outlet, useLocation } from "react-router-dom";
import { Suspense, useEffect } from "react";
import { Receipt, PieChart, Wallet, Settings, type LucideIcon } from "lucide-react";
import ThemeToggle from "@/components/ThemeToggle";
import { useT } from "@/lib/i18n";

// Primary navigation, in daily-use order: Transactions is home; Accounts is
// visited rarely. Categories management lives inside Settings. (Balance has no
// Plans/Debt, so those design tabs are dropped.)
const ITEMS: { to: string; labelKey: string; icon: LucideIcon }[] = [
  { to: "/transactions", labelKey: "nav.transactions", icon: Receipt },
  { to: "/reports", labelKey: "nav.reports", icon: PieChart },
  { to: "/accounts", labelKey: "nav.accounts", icon: Wallet },
  { to: "/settings/household", labelKey: "nav.settings", icon: Settings },
];

// App shell: a horizontal top bar at every window width (icons only below
// 768px). Active tab is tinted with the brand coral (text-primary); inactive
// tabs recede.
// Per-route document title (browser tab / PWA), so open tabs and history are
// distinguishable instead of every screen reading "Balance".
const TITLE_KEYS: Record<string, string> = {
  "/transactions": "nav.transactions",
  "/reports": "nav.reports",
  "/accounts": "nav.accounts",
  "/categories": "settings.categories",
  "/settings/household": "nav.settings",
};

export default function NavShell() {
  const location = useLocation();
  const t = useT();
  useEffect(() => {
    const key = TITLE_KEYS[location.pathname];
    document.title = key ? `Balance -- ${t(key)}` : "Balance";
  }, [location.pathname, t]);

  return (
    <div className="min-h-screen">
      {/* Top navigation bar, at every window width. The bar spans full width
          (border) but its contents are constrained to the page column, with the
          tabs left-aligned directly above the content column and actions pushed
          right. Below md (768px) the tabs are icons only, each keeping its name
          as an accessible label and tooltip; below lg the theme control does
          the same. */}
      <header className="sticky top-0 z-30 flex h-14 items-center border-b border-border bg-background">
        <div className="mx-auto flex w-full min-w-0 max-w-6xl 2xl:max-w-[96rem] items-center gap-2 px-4 sm:px-6">
          {/* The wordmark makes room for the tabs in the narrowest windows. */}
          <span className="mr-2 hidden shrink-0 select-none text-lg font-bold tracking-tight text-primary sm:inline lg:mr-6">Balance</span>
          <nav aria-label="Primary" className="-ml-2.5 flex min-w-0 items-center gap-0.5 sm:ml-0 text-sm lg:gap-1 lg:text-base">
            {ITEMS.map(({ to, labelKey, icon: Icon }) => (
              <NavLink
                key={to}
                to={to}
                aria-label={t(labelKey)}
                title={t(labelKey)}
                className={({ isActive }) =>
                  "flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 transition-colors md:px-2 lg:gap-2 lg:px-3 " +
                  (isActive ? "text-primary font-medium" : "text-muted-foreground hover:bg-secondary hover:text-foreground")
                }
              >
                <Icon className="h-5 w-5 md:h-4 md:w-4" />
                <span className="hidden md:inline">{t(labelKey)}</span>
              </NavLink>
            ))}
          </nav>
          <div className="ml-auto shrink-0">
            <ThemeToggle compact />
          </div>
        </div>
      </header>

      {/* Page content. Pad for the safe areas. */}
      <main className="pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]">
        <Suspense fallback={<div className="p-8 text-sm text-muted-foreground">Loading…</div>}>
          <Outlet />
        </Suspense>
      </main>
    </div>
  );
}
