import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import Transactions from "@/pages/Transactions";

// Convert to transfer, Convert back and the Transfer Matching chip on the
// Desktop transactions page. Every action goes through the local server, so
// a Synced Desktop syncs the resulting transfer legs.

function row(id: number, description: string, extra: Record<string, unknown> = {}) {
  return {
    id, account_id: 2, account_name: "Sapphire Card", category_id: null, category_name: null,
    date: "2026-11-20", description, amount_fx: 42.1, exchange_rate: 1, amount_usd: 42.1, type: "debit",
    exclude_from_reports: false, created_at: "2026-11-20T00:00:00.000Z", tags: [],
    imported: false, pending: false, needs_review: false, possible_duplicate_of: null,
    splits: [], split_suggestion: null, transfer_suggestion: null,
    ...extra,
  };
}

const ACCOUNTS = [
  { id: 1, name: "Everyday Checking", base_currency: "USD", account_type: "Checking", liquidity_type: "Liquid", balance: 0, balance_usd: 0 },
  { id: 2, name: "Sapphire Card", base_currency: "USD", account_type: "CC", liquidity_type: "Liquid", balance: 0, balance_usd: 0 },
  { id: 3, name: "Amazon balance", base_currency: "USD", account_type: "Checking", liquidity_type: "Liquid", balance: 0, balance_usd: 0 },
];

let rows: ReturnType<typeof row>[] = [];
let candidates: ReturnType<typeof row>[] = [];
const calls: { url: string; init?: RequestInit }[] = [];
const posts = () => calls.filter((c) => c.init?.method === "POST").map((c) => ({ url: c.url, body: JSON.parse(String(c.init?.body ?? "{}")) }));

beforeEach(() => {
  calls.length = 0;
  candidates = [];
  rows = [
    row(10, "PAYMENT THANK YOU", {
      type: "credit", amount_fx: 500, amount_usd: 500, needs_review: true, imported: true,
      transfer_suggestion: { counterpart_transaction_id: 11, counterpart_account_id: 1, counterpart_account_name: "Everyday Checking", date: "2026-11-18", amount: 500 },
    }),
    row(11, "ONLINE PMT SAPPHIRE", {
      account_id: 1, account_name: "Everyday Checking", amount_fx: 500, amount_usd: 500, needs_review: true, imported: true,
      transfer_suggestion: { counterpart_transaction_id: 10, counterpart_account_id: 2, counterpart_account_name: "Sapphire Card", date: "2026-11-20", amount: 500 },
    }),
    row(5, "AMAZON MKTPLACE"),
    row(3, "Card payment", { type: "transfer", transfer_group_id: "g1", transfer_direction: "out", account_id: 1, account_name: "Everyday Checking" }),
    row(4, "Card payment", { type: "transfer", transfer_group_id: "g1", transfer_direction: "in" }),
  ];
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("confirm", vi.fn(() => true));
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    let body: unknown = [];
    if (url === "/api/accounts") body = ACCOUNTS;
    else if (url.startsWith("/api/transactions?")) {
      const p = new URL(url, "http://localhost").searchParams;
      body = p.get("account_ids") && p.get("date_from") ? { rows: candidates, total: candidates.length } : { rows, total: rows.length };
    } else if (init?.method === "POST") body = {};
    return { ok: true, status: 200, json: async () => body };
  }) as unknown as typeof fetch);
});

afterEach(() => vi.unstubAllGlobals());

const renderPage = () => render(<MemoryRouter><Transactions /></MemoryRouter>);
const rowOf = (text: string) => screen.getByText(text).closest("tr") as HTMLElement;

describe("Transfer suggestions", () => {
  it("links both rows from the chip", async () => {
    renderPage();
    await screen.findByText("PAYMENT THANK YOU");
    const chip = within(rowOf("PAYMENT THANK YOU")).getByRole("button", { name: "Link PAYMENT THANK YOU as a transfer with Everyday Checking" });
    expect(chip).toHaveTextContent("Link as transfer → Everyday Checking");
    expect(within(rowOf("AMAZON MKTPLACE")).queryByText(/Link as transfer/)).not.toBeInTheDocument();
    fireEvent.click(chip);
    await waitFor(() => expect(posts()).toContainEqual({ url: "/api/transactions/10/link-transfer", body: { counterpart_transaction_id: 11 } }));
  });

  it("Not a transfer dismisses the suggestion on both rows", async () => {
    renderPage();
    await screen.findByText("PAYMENT THANK YOU");
    fireEvent.click(within(rowOf("ONLINE PMT SAPPHIRE")).getByRole("button", { name: "Not a transfer: ONLINE PMT SAPPHIRE" }));
    await waitFor(() => expect(screen.queryByText(/Link as transfer/)).not.toBeInTheDocument());
    expect(posts()).toContainEqual({ url: "/api/transactions/11/dismiss-transfer", body: { counterpart_transaction_id: 10 } });
    expect(screen.getByText("PAYMENT THANK YOU")).toBeInTheDocument();
  });
});

describe("Convert to transfer", () => {
  it("shows the resulting transfer and offers to link a matching row within a week", async () => {
    candidates = [row(20, "AMAZON REFUND", { account_id: 3, account_name: "Amazon balance", type: "credit", date: "2026-11-22" })];
    renderPage();
    await screen.findByText("AMAZON MKTPLACE");
    // Convert to transfer lives in the row's ⋯ menu, not as its own row icon.
    expect(within(rowOf("AMAZON MKTPLACE")).queryByRole("button", { name: /to a transfer/ })).not.toBeInTheDocument();
    fireEvent.click(within(rowOf("AMAZON MKTPLACE")).getByRole("button", { name: "More actions for AMAZON MKTPLACE" }));
    fireEvent.click(await screen.findByRole("button", { name: "Convert AMAZON MKTPLACE to a transfer" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Other account"), { target: { value: "3" } });
    expect(within(dialog).getByLabelText("Resulting transfer")).toHaveTextContent("$42.10 from Sapphire Card → Amazon balance");
    const linkRadio = await within(dialog).findByRole("radio", { name: /Link with this existing transaction/ });
    expect(linkRadio).toBeChecked();
    const lookup = calls.find((c) => c.url.includes("account_ids=3"))!.url;
    expect(lookup).toContain("types=credit");
    expect(lookup).toContain("date_from=2026-11-13");
    expect(lookup).toContain("date_to=2026-11-27");

    fireEvent.click(within(dialog).getByRole("button", { name: "Convert to transfer" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(posts()).toContainEqual({
      url: "/api/transactions/5/convert-to-transfer", body: { counterpart_account_id: 3, counterpart_transaction_id: 20 },
    });
  });

  it("creates a new leg when asked, from the edit form too", async () => {
    candidates = [row(20, "AMAZON REFUND", { account_id: 3, account_name: "Amazon balance", type: "credit" })];
    renderPage();
    await screen.findByText("AMAZON MKTPLACE");
    fireEvent.click(within(rowOf("AMAZON MKTPLACE")).getByRole("button", { name: "Edit transaction" }));
    fireEvent.click(await screen.findByRole("button", { name: "Convert to transfer…" }));
    const dialog = await screen.findByRole("dialog", { name: "Convert to transfer" });
    fireEvent.change(within(dialog).getByLabelText("Other account"), { target: { value: "3" } });
    fireEvent.click(await within(dialog).findByRole("radio", { name: /Create a new transaction in Amazon balance/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Convert to transfer" }));
    await waitFor(() => expect(posts()).toContainEqual({
      url: "/api/transactions/5/convert-to-transfer", body: { counterpart_account_id: 3 },
    }));
  });

  it("converts a transfer back to expense/income", async () => {
    renderPage();
    await screen.findByText("AMAZON MKTPLACE");
    fireEvent.click(screen.getByRole("button", { name: "More actions for Card payment" }));
    fireEvent.click(await screen.findByRole("button", { name: "Convert transfer back to expense/income" }));
    await waitFor(() => expect(posts()).toContainEqual({ url: "/api/transactions/3/convert-from-transfer", body: { category_id: null } }));
  });
});

describe("Uncategorized rows", () => {
  it("show Uncategorized as the primary line and the payee as the secondary line", async () => {
    rows = [row(7, "Amazon", { imported: true })];
    renderPage();
    const payee = await screen.findByText("Amazon");
    const cell = payee.closest("td") as HTMLElement;
    const [primary, secondary] = Array.from(cell.children) as HTMLElement[];
    expect(primary).toHaveTextContent(/^Uncategorized$/);
    expect(primary.querySelector(".text-muted-foreground")).not.toBeNull();
    expect(secondary).toHaveTextContent("Amazon");
  });
});
