import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Clock3, GripVertical, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { balanceClass } from "@/lib/money";
import { showTypeBadge } from "@/lib/accountTypeLabels";
import { useT } from "@/lib/i18n";

type AccountType =
  | "Cash" | "Checking" | "Savings" | "CC" | "Investment"
  | "Roth401k" | "401k" | "HSA" | "Asset-NonLiquid" | "RSU";

export interface Account {
  id: number;
  name: string;
  account_type: AccountType;
  base_currency: string;
  liquidity_type: "Liquid" | "Invested" | "Locked";
  balance: number;
  exchange_rate: number;
  balance_usd: number;
  ticker: string | null;
  shares_quantity: number | null;
  current_price_usd: number | null;
  market_value: number | null;
  sort_order: number | null;
  notes: string | null;
  is_default?: boolean;
  is_active?: boolean;
  exclude_from_reports?: boolean;
  last_activity_at?: string | null;
}

export const STALE_ACCOUNT_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

// Whole days since the account was last brought up to date (its newest
// transaction or balance change), or null when it shouldn't be flagged:
// inactive accounts, and investment/RSU accounts whose value moves with
// market prices rather than entries.
export function staleDays(
  account: Pick<Account, "is_active" | "last_activity_at" | "account_type" | "liquidity_type">,
  now = Date.now(),
): number | null {
  if (account.is_active === false || !account.last_activity_at) return null;
  if (account.account_type === "RSU" || account.liquidity_type === "Invested") return null;
  const updatedAt = Date.parse(account.last_activity_at);
  if (!Number.isFinite(updatedAt)) return null;
  const days = Math.floor((now - updatedAt) / DAY_MS);
  return days >= STALE_ACCOUNT_DAYS ? days : null;
}

export function isAccountStale(
  account: Pick<Account, "is_active" | "last_activity_at" | "account_type" | "liquidity_type">,
  now = Date.now(),
): boolean {
  return staleDays(account, now) !== null;
}

const USD = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
});

function formatNative(amount: number, currency: string) {
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency,
      minimumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
}

export function effectiveValue(account: Account): number {
  if (account.account_type === "RSU" && account.market_value != null) {
    return account.market_value;
  }
  return account.balance_usd;
}

interface Props {
  account: Account;
  editMode?: boolean;
  onEdit: (account: Account) => void;
  onDelete: (account: Account) => void;
}

export default function SortableAccountRow({ account, editMode = false, onEdit, onDelete }: Props) {
  const t = useT();
  const stale = staleDays(account);
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } =
    useSortable({ id: account.id });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.4 : 1,
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      className="flex items-center gap-2"
    >
      {/* Drag handle -- edit mode only */}
      {editMode && (
        <button
          {...attributes}
          {...listeners}
          aria-label="Reorder"
          className="shrink-0 cursor-grab active:cursor-grabbing touch-none text-muted-foreground"
          tabIndex={-1}
        >
          <GripVertical className="h-5 w-5" />
        </button>
      )}

      {/* Tap the row to edit; spans the full width */}
      <button
        type="button"
        onClick={() => onEdit(account)}
        className="grid min-w-0 flex-1 grid-cols-[minmax(0,max-content)_minmax(0.75rem,1fr)_auto] items-start gap-2 rounded-sm px-2 py-3 text-left transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <div className="min-w-0 space-y-1">
          <p className={`truncate text-[15px] font-medium leading-5 ${account.is_active === false ? "text-muted-foreground" : ""}`}>
            {account.name}
          </p>
          <div className="flex flex-wrap items-center gap-1.5">
            {/* Only show the type badge where it adds info the group heading doesn't
                already give (invested/locked sub-types); render it human-readable. */}
            {showTypeBadge(account.account_type) && (
              <Badge variant="outline" className="text-xs">{t(`accountType.${account.account_type}`)}</Badge>
            )}
            {account.is_active === false && (
              <Badge variant="secondary" className="text-xs">Inactive</Badge>
            )}
            {account.ticker && (
              <Badge variant="secondary" className="text-xs">{account.ticker}</Badge>
            )}
          </div>
        </div>

        {/* Dotted leader ties the name to its balance across the gap. */}
        <span aria-hidden="true" className="mt-[15px] border-b border-dotted border-muted-foreground/40" />

        <div className="shrink-0 text-right">
          <p className={`text-[15px] font-semibold leading-5 tabular-nums ${balanceClass(effectiveValue(account))}`}>
            {account.account_type === "RSU"
              ? USD.format(effectiveValue(account))
              : formatNative(account.balance, account.base_currency)}
          </p>
          {account.base_currency !== "USD" && account.account_type !== "RSU" && (
            <p className="mt-1 text-xs text-muted-foreground">≈ {USD.format(account.balance_usd)}</p>
          )}
          {account.account_type === "RSU" && account.shares_quantity != null && (
            <p className="mt-1 text-xs text-muted-foreground">
              {account.shares_quantity.toFixed(2)} sh @ {USD.format(account.current_price_usd ?? 0)}
            </p>
          )}
          {stale !== null && (
            <p className="mt-1 flex items-center justify-end gap-1 text-xs text-muted-foreground" title={`No transactions or balance changes in ${stale} days`}>
              <Clock3 className="h-3 w-3" aria-hidden="true" /> Not updated in {stale} days
            </p>
          )}
        </div>
      </button>

      {/* Delete -- edit mode only */}
      {editMode && (
        <button
          type="button"
          onClick={() => onDelete(account)}
          aria-label={`Delete ${account.name}`}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-red-500 hover:bg-red-500/10"
        >
          <Trash2 className="h-4 w-4" />
        </button>
      )}
    </div>
  );
}
