import { apiFetch } from "@/lib/api";

// Convert to Transfer and Transfer Matching (server: lib/transfers.ts), as
// on Balance Cloud. On a Synced Desktop the resulting legs sync to Cloud.
// Amounts in dollars, like every transaction API.

// A Review Queue row that looks like one side of a transfer carries the
// other side (GET /api/transactions transfer_suggestion). Never applied
// until the person links it.
export interface TransferSuggestion {
  counterpart_transaction_id: number;
  counterpart_account_id: number;
  counterpart_account_name: string | null;
  date: string;
  amount: number;
  description?: string;
}

// The bits of a transaction the convert flow needs.
export interface ConvertSource {
  pending?: boolean;
  id: number;
  account_id: number;
  account_name: string | null;
  type: "debit" | "credit" | "transfer";
  amount_fx: number;
  date: string;
  description: string;
}

// An existing row that could be the other side.
export interface CounterpartCandidate {
  pending?: boolean;
  id: number;
  date: string;
  description: string;
  amount_fx: number;
}

const json = { "Content-Type": "application/json" };

async function requireOk(response: Response, fallback: string): Promise<Response> {
  if (response.ok) return response;
  const body = await response.json().catch(() => ({} as { error?: string }));
  throw new Error(typeof body?.error === "string" && body.error.trim() ? body.error : fallback);
}

async function post(url: string, body: unknown, fallback: string): Promise<Response> {
  return requireOk(await apiFetch(url, { method: "POST", headers: json, body: JSON.stringify(body) }), fallback);
}

export async function convertToTransfer(id: number, counterpartAccountId: number, counterpartTransactionId?: number | null): Promise<void> {
  await post(`/api/transactions/${id}/convert-to-transfer`, {
    counterpart_account_id: counterpartAccountId,
    ...(counterpartTransactionId ? { counterpart_transaction_id: counterpartTransactionId } : {}),
  }, "Couldn't convert to a transfer");
}

export async function linkTransfer(id: number, counterpartTransactionId: number): Promise<void> {
  await post(`/api/transactions/${id}/link-transfer`, { counterpart_transaction_id: counterpartTransactionId }, "Couldn't link the transfer");
}

export async function dismissTransfer(id: number, counterpartTransactionId: number): Promise<void> {
  await post(`/api/transactions/${id}/dismiss-transfer`, { counterpart_transaction_id: counterpartTransactionId }, "Couldn't dismiss the suggestion");
}

export async function convertFromTransfer(id: number, categoryId: number | null = null): Promise<void> {
  await post(`/api/transactions/${id}/convert-from-transfer`, { category_id: categoryId }, "Couldn't convert the transfer back");
}

export const COUNTERPART_WINDOW_DAYS = 7;

export function shiftDate(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Rows in accountId that could be the other side of tx: the opposite
// direction, the same amount, within ±7 days, not split. Closest date first.
export async function findCounterparts(tx: ConvertSource, accountId: number): Promise<CounterpartCandidate[]> {
  const opposite = tx.type === "debit" ? "credit" : "debit";
  const params = new URLSearchParams({
    account_ids: String(accountId), types: opposite, limit: "50",
    date_from: shiftDate(tx.date, -COUNTERPART_WINDOW_DAYS), date_to: shiftDate(tx.date, COUNTERPART_WINDOW_DAYS),
  });
  const res = await requireOk(await apiFetch(`/api/transactions?${params}`), "Couldn't look for matching transactions");
  const body = await res.json() as { rows?: (CounterpartCandidate & { type: string; splits?: unknown[] })[] };
  const cents = (n: number) => Math.round(n * 100);
  const day = (iso: string) => Date.parse(`${iso}T00:00:00Z`);
  return (body.rows ?? [])
    .filter((r) => r.type === opposite && cents(r.amount_fx) === cents(tx.amount_fx) && !(r.splits?.length))
    .sort((a, b) => Math.abs(day(a.date) - day(tx.date)) - Math.abs(day(b.date) - day(tx.date)) || b.id - a.id)
    .map(({ id, date, description, amount_fx, pending }) => ({ id, date, description, amount_fx, pending }));
}
