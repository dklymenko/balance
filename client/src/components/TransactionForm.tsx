import { useState, useEffect, useMemo, useRef } from "react";
import { suggestOne, type Alternative } from "@/lib/categorization";
import { Check, ChevronsUpDown, Split } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import TagPicker from "@/components/TagPicker";
import { txTypeLabel } from "@/lib/txType";
import { ACCOUNT_GROUPS } from "@/lib/accountGroups";
import { hasOperator, parseAmountInput } from "@/lib/calc";
import { getRecentCategoryIds, pushRecentCategory } from "@/lib/recentCategories";
import { categoryColor } from "@/lib/categoryColors";
import { rankCategoryMatches } from "@/lib/categorySearch";
import SplitDialog, { type SplitTarget } from "@/components/SplitDialog";
import { toCents, type SplitPart, type SplitPartInput } from "@/lib/splits";
import TransferFields from "@/components/TransferFields";
import type { ConvertSource } from "@/lib/transfers";

export interface Tag {
  id: number;
  name: string;
}

export interface Account {
  id: number;
  name: string;
  base_currency: string;
  exchange_rate?: number;
  account_type: string;
  liquidity_type: "Liquid" | "Invested" | "Locked";
  is_default?: boolean;
  is_active?: boolean;
}

// Accounts the user can book a new transaction against. Inactive (legacy/closed)
// accounts are excluded -- they only exist to hold imported history.
export function selectableAccounts(accounts: Account[]): Account[] {
  return accounts.filter((a) => a.is_active !== false);
}

// Returns id of the user-marked default account, or first selectable account, or "".
export function findDefaultAccountId(accounts: Account[]): string {
  const selectable = selectableAccounts(accounts);
  const def = selectable.find(a => a.is_default);
  if (def) return String(def.id);
  return selectable[0]?.id ? String(selectable[0].id) : "";
}

export interface Category {
  id: number;
  name: string;
  parent_id: number | null;
  kind?: "income" | "expense" | "both";
}

type TransactionType = "debit" | "credit" | "transfer";

export function categoryMatchesType(category: Category, type: TransactionType): boolean {
  if (type === "credit") return category.kind === "income" || category.kind === "both";
  if (type === "debit") return category.kind !== "income";
  return false;
}

export interface TransactionPayload {
  account_id: number;
  category_id: number | null;
  date: string;
  description: string;
  amount_fx: number;
  exchange_rate: number;
  amount_usd: number;
  type: "debit" | "credit" | "transfer";
  to_account_id?: number;
  exclude_from_reports?: boolean;
  needs_review?: boolean;
  // Split Transactions: the parts to save (omitted = leave the split as it
  // is, [] = remove it so category_id applies).
  splits?: SplitPartInput[];
}

export interface InitialTransaction {
  suggestedId?: number;
  id: number;
  account_id: number;
  category_id: number | null;
  date: string;
  description: string;
  amount_fx: number;
  exchange_rate: number;
  type: "debit" | "credit" | "transfer";
  to_account_id?: number;
  transfer_group_id?: string;
  // Which way the opened transfer leg moves money: out of its account
  // (converts back to an expense) or into it (back to income).
  transfer_direction?: "out" | "in" | null;
  exclude_from_reports?: boolean;
  tag_ids?: number[];
  // A pending row can link to an existing counterpart.
  pending?: boolean;
  // Bank-imported: amount, date, type and account come from the bank feed
  // and can't be edited (the server refuses it); the rest stays editable.
  imported?: boolean;
  account_name?: string | null;
  // Split Transactions: the parts ([] or absent = not split), and a usually
  // split merchant's categories to start a split with.
  splits?: SplitPart[];
  split_suggestion?: number[] | null;
}

interface Props {
  open: boolean;
  onDelete?: () => Promise<void>;
  onClose: () => void;
  onSave: (data: TransactionPayload, tagIds: number[]) => Promise<void>;
  accounts: Account[];
  categories: Category[];
  allTags: Tag[];
  onCreateTag?: (name: string) => Promise<Tag | null>;
  defaultAccountId?: number;
  initial?: InitialTransaction;
  title?: string;
  // Preselect the type for a NEW transaction (e.g. from the FAB speed dial).
  defaultType?: "debit" | "credit" | "transfer";
  // Editing an expense/income: Transfer in the Type dropdown. Save stores the
  // edits (without a category), then converts the row into one leg of a
  // transfer with the chosen account (linking an existing row, or creating
  // one when counterpartTransactionId is null).
  onSaveAsTransfer?: (data: TransactionPayload, tagIds: number[], counterpartAccountId: number, counterpartTransactionId: number | null) => Promise<void>;
  // Editing a transfer: Expense/Income in the Type dropdown. Save converts
  // the opened leg back to an ordinary transaction.
  onConvertBack?: () => Promise<void>;
  // Editing: open with Transfer already chosen in the Type dropdown.
  startAsTransfer?: boolean;
  // Editing: "Always categorize like this" (start a rule from this row).
  onMakeRule?: () => void;
}

// Local (device-time) YYYY-MM-DD, offset by `days`. Uses the browser's timezone
// so "Today" matches the user's calendar, not the server's/UTC date.
function localDateStr(days = 0): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  const tzMs = d.getTime() - d.getTimezoneOffset() * 60000;
  return new Date(tzMs).toISOString().slice(0, 10);
}

function AccountSelect({ value, onChange, accounts, placeholder, ariaLabel, disabled }: {
  value: string;
  onChange: (v: string) => void;
  accounts: Account[];
  placeholder: string;
  ariaLabel: string;
  disabled?: boolean;
}) {
  return (
    <Select value={value} onValueChange={onChange} disabled={disabled}>
      <SelectTrigger aria-label={ariaLabel}>
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      {/* Accounts listed in a fixed order (Credit, Banking, Invested, Locked) with no
          type headings -- the account name alone is what the user picks. */}
      <SelectContent position="popper" className="max-h-72 overflow-y-auto">
        {ACCOUNT_GROUPS.flatMap(({ filter }) => selectableAccounts(accounts).filter(filter)).map((a) => (
          <SelectItem key={a.id} value={String(a.id)}>{a.name}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export default function TransactionForm({
  open, onClose, onSave, accounts, categories, allTags, onCreateTag, defaultAccountId, initial, title, defaultType,
  onSaveAsTransfer, onConvertBack, startAsTransfer, onMakeRule, onDelete,
}: Props) {
  const isEditing = !!initial;
  const bankOwned = !!initial?.imported;
  const originalType = initial?.type;
  const initialSplit = !!initial?.splits?.length;
  // Editing an ordinary row: Transfer is offered next to its own type (a
  // bank-imported row keeps Expense/Income locked). Split rows must be unsplit first.
  const canBecomeTransfer = isEditing && originalType !== "transfer" && !!onSaveAsTransfer && !initialSplit;
  // Editing a transfer: the type its opened leg goes back to, the same way
  // the server decides it (money out -> Expense, in -> Income).
  const backType: "debit" | "credit" | null = isEditing && originalType === "transfer" && !!initial?.transfer_group_id && !!onConvertBack
    ? (initial?.transfer_direction === "out" ? "debit" : "credit")
    : null;
  // What the Type dropdown offers (fewer than two = locked on the current type).
  const typeOptions: TransactionType[] = (["debit", "credit", "transfer"] as const).filter((t) => {
    if (!isEditing) return true;
    if (originalType === "transfer") return backType != null && (t === "transfer" || t === backType);
    if (t === "transfer") return canBecomeTransfer;
    return !bankOwned || t === originalType;
  });
  const typeLocked = typeOptions.length < 2;

  const [accountId, setAccountId] = useState("");
  const [toAccountId, setToAccountId] = useState("");
  const [categoryId, setCategoryId] = useState<number | null>(null);
  const [categoryOpen, setCategoryOpen] = useState(false);
  const [categorySearch, setCategorySearch] = useState("");
  const [date, setDate] = useState(localDateStr(0));
  const [description, setDescription] = useState("");
  const [amount, setAmount] = useState("");
  const [type, setType] = useState<TransactionType>("debit");
  const [exchangeRate, setExchangeRate] = useState("1");
  const [excludeFromReports, setExcludeFromReports] = useState(false);
  const [tagIds, setTagIds] = useState<number[]>([]);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // The split as edited here (null = one category); saved with the form.
  const [splits, setSplits] = useState<SplitPart[] | null>(null);
  const [splitOpen, setSplitOpen] = useState(false);
  // Automatic categorization: a category the person picked is never replaced;
  // one the engine filled in (autoCategoryId) may be, by a newer suggestion.
  const [categoryTouched, setCategoryTouched] = useState(false);
  const categoryExplicitlySelected = useRef(false);
  const [autoCategoryId, setAutoCategoryId] = useState<number | null>(null);
  const [suggested, setSuggested] = useState<Alternative[]>([]);
  // Transfer chosen on an ordinary row: the other side's account, and the
  // existing row there to link (null = create a new one).
  const [checkingTransfer, setCheckingTransfer] = useState(false);
  const [otherAccountId, setOtherAccountId] = useState<number | null>(null);
  const [linkId, setLinkId] = useState<number | null>(null);

  useEffect(() => {
    if (open) {
      if (initial) {
        setAccountId(String(initial.account_id));
        setToAccountId(initial.to_account_id ? String(initial.to_account_id) : "");
        setCategoryId(initial.category_id);
        setDate(initial.date);
        setDescription(initial.description);
        setAmount(String(initial.amount_fx));
        setType(startAsTransfer && canBecomeTransfer ? "transfer" : initial.type);
        setExchangeRate(String(initial.exchange_rate));
        setExcludeFromReports(initial.exclude_from_reports ?? false);
        setTagIds(initial.tag_ids ?? []);
      } else {
        setAccountId(defaultAccountId ? String(defaultAccountId) : findDefaultAccountId(accounts));
        setCategoryId(null);
        setDate(localDateStr(0));
        setDescription("");
        setAmount("");
        setType(defaultType ?? "debit");
        setExchangeRate("1");
        setExcludeFromReports(false);
        setTagIds([]);
        setToAccountId("");
      }
      setCategoryOpen(false);
      setCategorySearch("");
      setSaveError(null);
      setSplits(initial?.splits?.length ? initial.splits : null);
      setSplitOpen(false);
      setCategoryTouched(initial?.category_id != null);
      categoryExplicitlySelected.current = false;
      setAutoCategoryId(null);
      setSuggested([]);
      setOtherAccountId(initial?.suggestedId ?? null);
      setLinkId(null);
    }
  }, [open, initial, defaultAccountId, accounts, defaultType, startAsTransfer]); // eslint-disable-line react-hooks/exhaustive-deps -- canBecomeTransfer follows initial

  // Transfer chosen on an expense/income being edited.
  const toTransfer = isEditing && originalType !== "transfer" && type === "transfer";
  // Expense/Income chosen on a transfer being edited.
  const backFromTransfer = isEditing && originalType === "transfer" && type !== "transfer";
  // A transfer's own form: a new one, or editing one that stays a transfer.
  const isTransfer = type === "transfer" && !toTransfer;
  // Amount, date and account can't change: owned by the bank, or the row is
  // only being converted back.
  const fieldsLocked = bankOwned || backFromTransfer;
  const selectedAccount = accounts.find((a) => a.id === Number(accountId));
  const isNonUSD = !isTransfer && !backFromTransfer && selectedAccount && selectedAccount.base_currency !== "USD";
  // Categories follow the row's own type while Transfer is only being
  // considered, so switching back keeps the category.
  const categoryType: TransactionType = toTransfer && originalType ? originalType : type;

  const compatibleCategories = useMemo(
    () => categories.filter(category => categoryMatchesType(category, categoryType)),
    [categories, categoryType],
  );
  const compatibleCategoryIds = useMemo(
    () => new Set(compatibleCategories.map(category => category.id)),
    [compatibleCategories],
  );
  const selectedCategory = compatibleCategories.find(c => c.id === categoryId);

  useEffect(() => {
    if (categoryId !== null && !compatibleCategoryIds.has(categoryId)) setCategoryId(null);
  }, [categoryId, compatibleCategoryIds]);

  const categoryLabel = selectedCategory
    ? selectedCategory.parent_id
      ? `${categories.find(c => c.id === selectedCategory.parent_id)?.name ?? ""} › ${selectedCategory.name}`
      : selectedCategory.name
    : "Select category…";

  const parentCategories = useMemo(
    () => categories.filter(parent => parent.parent_id === null && (
      compatibleCategoryIds.has(parent.id)
      || compatibleCategories.some(child => child.parent_id === parent.id)
    )),
    [categories, compatibleCategories, compatibleCategoryIds],
  );
  const compatibleCategoryById = useMemo(
    () => new Map(compatibleCategories.map(c => [c.id, c])),
    [compatibleCategories],
  );

  // While typing, a flat ranked list (top-level matches first, then prefix
  // before substring, then A–Z); with no query, the grouped tree.
  const categoryMatches = useMemo(
    () => (categorySearch.trim() ? rankCategoryMatches(compatibleCategories, categorySearch, categories) : null),
    [categorySearch, compatibleCategories, categories],
  );

  // Quick-pick chips: the selected category (if any) first, then recently used
  // categories, padded with top-level categories -- deduped, capped at 6.
  const chipCategories = useMemo(() => {
    const seen = new Set<number>();
    const out: Category[] = [];
    const add = (c?: Category) => {
      if (c && !seen.has(c.id)) { seen.add(c.id); out.push(c); }
    };
    if (selectedCategory) add(selectedCategory);
    for (const id of getRecentCategoryIds()) add(compatibleCategoryById.get(id));
    for (const p of parentCategories) add(compatibleCategoryById.get(p.id));
    return out.slice(0, 6);
  }, [selectedCategory, compatibleCategoryById, parentCategories]);

  const { value: amountValue, currencyError } = parseAmountInput(
    amount,
    selectedAccount?.base_currency ?? "USD",
  );
  const amountExpression = amount.trim().replace(/^[€$£₴]/, "").trim();
  const amountFormatError = amountExpression && amountValue === null && !currencyError && !/[+\-*/]\s*$/.test(amountExpression)
    ? "Invalid amount format. Use commas in groups of three digits, for example 1,553.41."
    : null;
  const amountValid = amountValue !== null && amountValue > 0;

  const isSplit = !isTransfer && !toTransfer && !!splits?.length;
  const splitCents = splits?.reduce((sum, p) => sum + toCents(p.amount), 0) ?? 0;
  const splitTarget = useMemo<SplitTarget | null>(() => (initial ? {
    date, description, type, account_name: selectedAccount?.name ?? initial.account_name ?? null,
    amount_fx: amountValid ? (amountValue as number) : initial.amount_fx,
    currency: selectedAccount?.base_currency ?? "USD",
    category_id: categoryId, splits: splits ?? undefined,
  } : null), [splitOpen]); // eslint-disable-line react-hooks/exhaustive-deps -- a snapshot per opening

  function applySplit(parts: SplitPartInput[]) {
    const rate = Number(exchangeRate) || 1;
    setSplits(parts.map((p) => ({
      category_id: p.category_id, amount: p.amount, amount_usd: Math.round(p.amount * rate * 100) / 100,
      category_name: categories.find((c) => c.id === p.category_id)?.name ?? null,
    })));
    setCategoryId(null);
    setSaveError(null);
    setSplitOpen(false);
    return Promise.resolve();
  }

  function applyUnsplit(id: number | null) {
    setSplits(null);
    if (id != null) setCategoryId(id);
    setSaveError(null);
    setSplitOpen(false);
    return Promise.resolve();
  }

  function pickCategory(id: number) {
    setCategoryId(id);
    setCategoryTouched(true);
    categoryExplicitlySelected.current = true;
    setAutoCategoryId(null);
    setSuggested([]);
  }

  // Once description, amount and type are in (debounced), ask this Mac's
  // categorizer. Fill the category in only when it is confident and the
  // person hasn't chosen one; otherwise offer its top guesses as chips.
  const compatibleRef = useRef(compatibleCategoryIds);
  const autoRef = useRef(autoCategoryId);
  useEffect(() => {
    compatibleRef.current = compatibleCategoryIds;
    autoRef.current = autoCategoryId;
  });
  const suggestKey = open && type !== "transfer" && !backFromTransfer && !isSplit && amountValid && description.trim().length >= 2
    ? JSON.stringify([description.trim(), Math.round((amountValue ?? 0) * 100), type, accountId, date])
    : null;
  useEffect(() => {
    if (!suggestKey || categoryTouched) { setSuggested([]); return; }
    const [desc, cents, txType, account, day] = JSON.parse(suggestKey) as [string, number, "debit" | "credit", string, string];
    const ctrl = new AbortController();
    const timer = setTimeout(() => {
      void suggestOne({
        description: desc, amount_cents: cents, type: txType, date: day,
        ...(Number(account) > 0 ? { account_id: Number(account) } : {}),
      }, ctrl.signal).then((p) => {
        if (ctrl.signal.aborted || !p) return;
        const ok = (id: number) => compatibleRef.current.has(id);
        const auto = autoRef.current;
        if (p.category_id != null && ok(p.category_id)) {
          const id = p.category_id;
          setCategoryId((prev) => (prev === null || prev === auto ? id : prev));
          setAutoCategoryId(id);
          setSuggested([]);
        } else {
          if (auto != null) {
            setCategoryId((prev) => (prev === auto ? null : prev));
            setAutoCategoryId(null);
          }
          setSuggested(p.alternatives.filter((a) => ok(a.category_id)).slice(0, 3));
        }
      });
    }, 400);
    return () => { clearTimeout(timer); ctrl.abort(); };
  }, [suggestKey, categoryTouched]);

  const canSubmit = backFromTransfer || (!!accountId && amountValid && (
    toTransfer ? otherAccountId != null && !checkingTransfer && (!initial?.pending || linkId != null)
      : !isTransfer || (!!toAccountId && toAccountId !== accountId)
  ));

  // The row as it would be converted: the amount and date as entered.
  const convertCents = amountValid ? Math.round((amountValue as number) * 100) : null;
  const convertSource = useMemo<ConvertSource | null>(() => (initial && toTransfer ? {
    id: initial.id, account_id: initial.account_id, account_name: initial.account_name ?? null,
    type: initial.type, amount_fx: convertCents != null ? convertCents / 100 : initial.amount_fx,
    date: date || initial.date, description, pending: initial.pending,
  } : null), [initial, toTransfer, convertCents, date]); // eslint-disable-line react-hooks/exhaustive-deps -- the description doesn't change the match
  const transferChoices = useMemo(
    () => (initial ? selectableAccounts(accounts).filter((a) => a.id !== initial.account_id) : []),
    [accounts, initial],
  );

  async function convertBack() {
    if (!onConvertBack) return;
    setSaveError(null);
    setSaving(true);
    try {
      await onConvertBack();
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "Couldn't convert the transfer back. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    if (backFromTransfer) { await convertBack(); return; }
    // A split row's parts must add up to its amount: a new amount needs
    // new parts, so open the split to share it out again.
    if (isSplit && splitCents !== toCents(amountValue ?? 0)) {
      setSaveError("The amount changed: edit the split so the parts add up to the new amount.");
      setSplitOpen(true);
      return;
    }
    setSaveError(null);
    setSaving(true);
    const amountFx = amountValue ?? 0;
    const rate = isTransfer ? (selectedAccount?.exchange_rate ?? 1) : Number(exchangeRate);
    const finalCategoryId = isTransfer || toTransfer || isSplit ? null : categoryId;
    // Send the split only when this row has (or had) one.
    const splitField = isSplit
      ? { splits: splits!.map((p) => ({ category_id: p.category_id as number, amount: p.amount })) }
      : initial?.splits?.length ? { splits: [] } : {};
    // Becoming a transfer: the edits are saved as the row's own type first.
    const payload: TransactionPayload = {
      account_id: Number(accountId),
      category_id: finalCategoryId,
      ...(categoryExplicitlySelected.current && initial?.imported && finalCategoryId != null ? { needs_review: false } : {}),
      date,
      description,
      amount_fx: amountFx,
      exchange_rate: rate,
      amount_usd: amountFx * rate,
      type: toTransfer && originalType ? originalType : type,
      to_account_id: isTransfer ? Number(toAccountId) : undefined,
      exclude_from_reports: isTransfer ? false : excludeFromReports,
      ...splitField,
    };
    try {
      if (toTransfer && onSaveAsTransfer && otherAccountId != null) {
        await onSaveAsTransfer(payload, tagIds, otherAccountId, linkId);
      } else {
        await onSave(payload, tagIds);
      }
      if (finalCategoryId) pushRecentCategory(finalCategoryId);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "Couldn't save the transaction. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  function handleFormKeyDown(e: React.KeyboardEvent<HTMLFormElement>) {
    if (e.key !== "Enter" || e.defaultPrevented || e.nativeEvent.isComposing) return;

    const target = e.target as HTMLElement;
    if (!(target instanceof HTMLInputElement)) return;
    if (target.closest("[cmdk-input-wrapper]") || target.placeholder === "New label…") return;

    // Keyboard save is deliberately stricter than the button: it only fires for
    // categorized income/expense entries. Transfers have no category field.
    if (!canSubmit || (categoryId === null && !isSplit) || type === "transfer" || backFromTransfer) e.preventDefault();
  }

  return (
    <>
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="grid-cols-1 sm:max-w-md max-h-[92dvh] overflow-y-auto overscroll-contain p-4 sm:p-6">
        <DialogHeader>
          <DialogTitle>{title ?? "Add Transaction"}</DialogTitle>
        </DialogHeader>
        <form onSubmit={handleSubmit} onKeyDown={handleFormKeyDown} className="min-w-0 space-y-4 [overflow-wrap:anywhere] [&_button]:max-w-full [&_button]:whitespace-normal [&_input]:min-w-0">

          {/* Amount -- the most important field: shown first and large. Accepts a
              plain number or a chained expression ("27+13-9"), calculated live. */}
          <div className="space-y-1.5">
            <Label htmlFor="amount" className="text-base font-semibold">
              Amount ({selectedAccount?.base_currency ?? "USD"})
            </Label>
            <div className="flex items-center gap-2">
              <Input
                id="amount"
                type="text"
                inputMode="text"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                placeholder="0.00 or 27+13-9"
                autoComplete="off"
                required
                aria-invalid={currencyError || amountFormatError ? true : undefined}
                aria-describedby={currencyError ? "amount-currency-error" : amountFormatError ? "amount-format-error" : bankOwned ? "bank-owned-hint" : undefined}
                className="h-12 flex-1 text-2xl font-semibold tabular-nums"
                disabled={fieldsLocked}
              />
              {hasOperator(amount) && amountValue !== null && (
                <span className="shrink-0 text-right text-2xl font-semibold text-muted-foreground tabular-nums">
                  = {amountValue.toLocaleString(undefined, { maximumFractionDigits: 2 })}
                </span>
              )}
            </div>
            {bankOwned && (
              <p id="bank-owned-hint" className="text-xs text-muted-foreground">
                {canBecomeTransfer
                  ? "Imported from your bank: amount, date and account can't be changed, and the type can only become Transfer."
                  : "Imported from your bank: amount, date, type and account can't be changed."}
              </p>
            )}
            {currencyError && (
              <p id="amount-currency-error" role="alert" className="text-sm text-destructive">
                {currencyError}
              </p>
            )}
            {amountFormatError && (
              <p id="amount-format-error" role="alert" className="text-sm text-destructive">
                {amountFormatError}
              </p>
            )}
            {isNonUSD && (
              <div className="pt-1">
                <Label htmlFor="rate" className="text-xs text-muted-foreground">Exchange Rate</Label>
                <Input
                  id="rate"
                  type="number"
                  step="0.0001"
                  value={exchangeRate}
                  onChange={(e) => setExchangeRate(e.target.value)}
                  placeholder="1.0"
                />
              </div>
            )}
          </div>

          <div className="space-y-1.5">
            <Label>Type</Label>
            <Select value={type} onValueChange={(v) => { setType(v as TransactionType); setSaveError(null); }} disabled={typeLocked || isSplit}>
              <SelectTrigger aria-label="Type"><SelectValue /></SelectTrigger>
              <SelectContent>
                {(typeLocked ? [type] : typeOptions).map((t) => (
                  <SelectItem key={t} value={t}>{txTypeLabel(t)}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            {backFromTransfer && (
              <p className="text-xs text-muted-foreground">
                A transaction created for the other side is deleted; an existing one becomes an ordinary transaction again.
              </p>
            )}
          </div>

          <div className="space-y-1.5">
            <Label>{isTransfer ? "From Account" : "Account"}</Label>
            <AccountSelect
              value={accountId}
              onChange={setAccountId}
              accounts={accounts}
              placeholder="Select account"
              ariaLabel={isTransfer ? "From Account" : "Account"}
              disabled={fieldsLocked}
            />
          </div>

          {toTransfer && convertSource && (
            <TransferFields
              source={convertSource}
              accounts={accounts}
              choices={transferChoices}
              otherId={otherAccountId}
              onOtherIdChange={(id) => { setOtherAccountId(id); setSaveError(null); }}
              linkId={linkId}
              onLinkIdChange={setLinkId}
              onCheckingChange={setCheckingTransfer}
            />
          )}

          {isTransfer && (
            <div className="space-y-1.5">
              <Label>To Account</Label>
              <AccountSelect
                value={toAccountId}
                onChange={setToAccountId}
                accounts={accounts}
                placeholder="Select account"
                ariaLabel="To Account"
              />
            </div>
          )}

          {/* Category (required) sits above Description (optional). */}
          {isSplit && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <Label>Split · {splits!.length} categories</Label>
                <Button type="button" variant="ghost" size="sm" className="h-auto px-0 text-sm text-primary hover:bg-transparent hover:underline"
                  onClick={() => setSplitOpen(true)}>
                  Edit split
                </Button>
              </div>
              <ul className="divide-y rounded-md border text-sm" aria-label="Split parts">
                {splits!.map((p, i) => (
                  <li key={i} className="flex items-center justify-between gap-3 px-3 py-1.5">
                    <span className="truncate">{p.category_name ?? categories.find((c) => c.id === p.category_id)?.name ?? "Uncategorized"}</span>
                    <span className="shrink-0 tabular-nums">{p.amount.toFixed(2)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {!isTransfer && !toTransfer && !backFromTransfer && !isSplit && (
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
                <Label>Category</Label>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                  {isEditing && onMakeRule && initial?.type !== "transfer" && (
                    <Button type="button" variant="ghost" size="sm" className="h-auto px-0 text-sm text-primary hover:bg-transparent hover:underline"
                      onClick={onMakeRule}>
                      Always categorize like this
                    </Button>
                  )}
                  {isEditing && initial?.type !== "transfer" && (
                    <Button type="button" variant="ghost" size="sm" className="h-auto gap-1 px-0 text-sm text-primary hover:bg-transparent hover:underline"
                      disabled={!amountValid} onClick={() => setSplitOpen(true)}>
                      <Split className="h-3.5 w-3.5" /> {initial?.split_suggestion?.length ? "Usually split" : "Split"}
                    </Button>
                  )}
                </div>
              </div>
              {categoryId === null && suggested.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5" aria-label="Suggested categories">
                  <span className="text-xs text-muted-foreground">Suggested:</span>
                  {suggested.map((a) => {
                    const c = compatibleCategoryById.get(a.category_id);
                    if (!c) return null;
                    return (
                      <button key={a.category_id} type="button" onClick={() => pickCategory(c.id)}
                        className="rounded-full border border-dashed border-sky-300 px-2.5 py-0.5 text-xs text-sky-700 hover:bg-sky-50 dark:border-sky-800 dark:text-sky-300 dark:hover:bg-sky-950/30">
                        {c.name}
                      </button>
                    );
                  })}
                </div>
              )}
              {autoCategoryId !== null && categoryId === autoCategoryId && (
                <p className="text-xs text-muted-foreground">Filled in automatically. Pick another to change it.</p>
              )}
              {/* Quick-pick chips: selected + recently used + top-level categories,
                  so a repeat purchase is one tap. Full search stays below. */}
              {chipCategories.length > 0 && (
                <div className="flex flex-wrap gap-2">
                  {chipCategories.map((c, i) => {
                    const active = categoryId === c.id;
                    return (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => pickCategory(c.id)}
                        className={cn(
                          "flex items-center gap-2 rounded-full border px-3 py-1.5 text-sm font-medium transition-colors",
                          active ? "border-primary bg-primary text-primary-foreground" : "border-border text-foreground hover:bg-secondary",
                        )}
                      >
                        <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: categoryColor(i) }} />
                        {c.name}
                      </button>
                    );
                  })}
                </div>
              )}
              <Popover
                open={categoryOpen}
                onOpenChange={(nextOpen) => {
                  setCategoryOpen(nextOpen);
                  if (!nextOpen) setCategorySearch("");
                }}
              >
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    variant="outline"
                    role="combobox"
                    aria-label="Category"
                    className="w-full justify-between font-normal"
                  >
                    <span className={cn(!categoryId && "text-muted-foreground")}>{categoryLabel}</span>
                    <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
                  </Button>
                </PopoverTrigger>
                <PopoverContent
                  className="max-h-[var(--radix-popover-content-available-height)] overflow-hidden p-0"
                  style={{
                    width: "var(--radix-popover-trigger-width)",
                    maxHeight: "var(--radix-popover-content-available-height)",
                  }}
                  align="start"
                >
                  <Command shouldFilter={false}>
                    <CommandInput
                      placeholder="Search categories…"
                      value={categorySearch}
                      onValueChange={setCategorySearch}
                    />
                    <CommandList
                      className="min-h-0 overscroll-contain touch-pan-y"
                      style={{
                        // Keep the searchable list within the space Radix leaves
                        // on screen after positioning the popover. The input row
                        // uses about 3rem, so reserve that before allowing the
                        // results themselves to scroll (especially on mobile).
                        maxHeight: "max(0px, min(300px, calc(var(--radix-popover-content-available-height) - 3rem)))",
                      }}
                    >
                      <CommandEmpty>No category found.</CommandEmpty>
                      {categoryMatches
                        ? categoryMatches.map(({ category, label }) => (
                            <CommandItem
                              key={category.id}
                              value={`${category.id}`}
                              onSelect={() => { pickCategory(category.id); setCategoryOpen(false); }}
                            >
                              <Check className={cn("mr-2 h-4 w-4", categoryId === category.id ? "opacity-100" : "opacity-0")} />
                              {label}
                            </CommandItem>
                          ))
                        : parentCategories.map((parent) => {
                        const children = compatibleCategories.filter(c => c.parent_id === parent.id);
                        return (
                          <CommandGroup key={parent.id} heading={parent.name}>
                            {compatibleCategoryIds.has(parent.id) && (
                              <CommandItem
                                value={parent.name}
                                onSelect={() => { pickCategory(parent.id); setCategoryOpen(false); }}
                              >
                                <Check className={cn("mr-2 h-4 w-4", categoryId === parent.id ? "opacity-100" : "opacity-0")} />
                                {parent.name}
                              </CommandItem>
                            )}
                            {children.map(child => (
                              <CommandItem
                                key={child.id}
                                value={`${parent.name} ${child.name}`}
                                onSelect={() => { pickCategory(child.id); setCategoryOpen(false); }}
                                className="pl-8"
                              >
                                <Check className={cn("mr-2 h-4 w-4", categoryId === child.id ? "opacity-100" : "opacity-0")} />
                                {child.name}
                              </CommandItem>
                            ))}
                          </CommandGroup>
                        );
                      })}
                    </CommandList>
                  </Command>
                </PopoverContent>
              </Popover>
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="description">Description</Label>
            <Input
              id="description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Merchant or note…"
              disabled={backFromTransfer}
            />
          </div>

          {/* Labels -- styled to match the other input fields (same border/height). */}
          {!isTransfer && !backFromTransfer && (
            <div className="space-y-1.5">
              <Label>Labels</Label>
              <div className="flex min-h-9 w-full items-center rounded-md border border-input bg-transparent px-3 py-1">
                <TagPicker allTags={allTags} selectedIds={tagIds} onChange={setTagIds} onCreate={onCreateTag} />
              </div>
            </div>
          )}

          {/* Date -- Today / Yesterday quick picks (device time), plus a full picker. */}
          <div className="space-y-1.5">
            <Label htmlFor="date">Date</Label>
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setDate(localDateStr(0))}
                disabled={fieldsLocked}
                className={cn("h-9 shrink-0 rounded-md border px-2.5 text-xs transition-colors",
                  date === localDateStr(0) ? "border-primary text-primary" : "text-muted-foreground hover:text-foreground")}
              >
                Today
              </button>
              <button
                type="button"
                onClick={() => setDate(localDateStr(-1))}
                disabled={fieldsLocked}
                className={cn("h-9 shrink-0 rounded-md border px-2.5 text-xs transition-colors",
                  date === localDateStr(-1) ? "border-primary text-primary" : "text-muted-foreground hover:text-foreground")}
              >
                Yesterday
              </button>
              <Input
                id="date"
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                required
                disabled={fieldsLocked}
                aria-describedby={bankOwned ? "bank-owned-hint" : undefined}
                className="w-0 min-w-0 flex-1 max-sm:basis-full"
              />
            </div>
          </div>

          {!isTransfer && !toTransfer && !backFromTransfer && (
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={excludeFromReports}
                onChange={(e) => setExcludeFromReports(e.target.checked)} />
              Exclude from reports
            </label>
          )}

          {saveError && <p role="alert" className="text-sm text-destructive">{saveError}</p>}

          <DialogFooter>
            {initial && onDelete && (
              <Button type="button" variant="ghost" className="text-destructive sm:mr-auto" disabled={saving}
                onClick={async () => {
                  setSaving(true);
                  try { await onDelete(); } finally { setSaving(false); }
                }}>
                Delete
              </Button>
            )}
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={saving || !canSubmit}>
              {saving ? "Saving…" : "Save"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
    <SplitDialog
      open={splitOpen}
      onClose={() => setSplitOpen(false)}
      tx={splitTarget}
      categories={categories}
      suggestion={splits ? null : initial?.split_suggestion}
      onSave={applySplit}
      onUnsplit={applyUnsplit}
    />
    </>
  );
}
