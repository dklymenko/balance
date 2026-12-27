import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import userEvent from "@testing-library/user-event";
import Transactions from "@/pages/Transactions";

// Convert to transfer and back (Transfer in the edit dialog's Type, and the
// row menu) and the Transfer Matching chip on the Desktop transactions page. Every action goes through the local server, so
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
let failConvert = false;
const calls: { url: string; init?: RequestInit }[] = [];
const posts = () => calls.filter((c) => c.init?.method === "POST").map((c) => ({ url: c.url, body: JSON.parse(String(c.init?.body ?? "{}")) }));

beforeEach(() => {
  calls.length = 0;
  candidates = [];
  failConvert = false;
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
    } else if (failConvert && url.endsWith("/convert-to-transfer")) {
      return { ok: false, status: 400, json: async () => ({ error: "Both sides of a transfer can't be in the same account." }) };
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
    expect(chip).toHaveTextContent("Link as transfer from Everyday Checking");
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

it("offers transfer links and learned destinations outside the queue without saving automatically", async () => {
  rows.push(row(15, "AMAZON TOPUP", { needs_review: true, suggested_transfer_account_id: 3 }));
  renderPage();
  await screen.findByText("PAYMENT THANK YOU");
  expect(within(rowOf("ONLINE PMT SAPPHIRE")).getByText("Link as transfer to Sapphire Card")).toBeInTheDocument();
  fireEvent.click(await screen.findByRole("button", { name: "Usually a transfer to Amazon balance" }));
  const dialog = await screen.findByRole("dialog");
  await waitFor(() => expect(within(dialog).getByLabelText("Resulting transfer")).toHaveTextContent("Sapphire Card → Amazon balance"));
  expect(posts().filter((p) => p.url.endsWith("convert-to-transfer"))).toEqual([]);
});

describe("Convert to transfer", () => {
  it("opens the edit dialog with Transfer chosen from the row menu, saves the edits and links a matching row", async () => {
    const user = userEvent.setup();
    candidates = [row(20, "AMAZON REFUND", { account_id: 3, account_name: "Amazon balance", type: "credit", date: "2026-11-22" })];
    renderPage();
    await screen.findByText("AMAZON MKTPLACE");
    // Convert to transfer lives in the row's ⋯ menu, not as its own row icon.
    expect(within(rowOf("AMAZON MKTPLACE")).queryByRole("button", { name: /to a transfer/ })).not.toBeInTheDocument();
    fireEvent.click(within(rowOf("AMAZON MKTPLACE")).getByRole("button", { name: "More actions for AMAZON MKTPLACE" }));
    fireEvent.click(await screen.findByRole("button", { name: "Convert AMAZON MKTPLACE to a transfer" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit Transaction" });
    expect(within(dialog).getByRole("combobox", { name: "Type" })).toHaveTextContent("Transfer");
    expect(within(dialog).queryByRole("combobox", { name: "Category" })).not.toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Save" })).toBeDisabled();

    await user.click(within(dialog).getByRole("combobox", { name: "To account" }));
    await user.click(await screen.findByRole("option", { name: "Amazon balance" }));
    expect(within(dialog).getByLabelText("Resulting transfer")).toHaveTextContent("$42.10 from Sapphire Card → Amazon balance");
    const linkRadio = await within(dialog).findByRole("radio", { name: /Link with this existing transaction/ });
    expect(linkRadio).toBeChecked();
    const lookup = calls.find((c) => c.url.includes("account_ids=3"))!.url;
    expect(lookup).toContain("types=credit");
    expect(lookup).toContain("date_from=2026-11-13");
    expect(lookup).toContain("date_to=2026-11-27");

    await user.clear(within(dialog).getByLabelText("Description"));
    await user.type(within(dialog).getByLabelText("Description"), "Gift card top-up");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    const patch = calls.find((c) => c.init?.method === "PATCH" && c.url === "/api/transactions/5")!;
    expect(JSON.parse(String(patch.init!.body))).toMatchObject({ description: "Gift card top-up", category_id: null, type: "debit" });
    expect(posts()).toContainEqual({
      url: "/api/transactions/5/convert-to-transfer", body: { counterpart_account_id: 3, counterpart_transaction_id: 20 },
    });
    expect(calls.indexOf(patch)).toBeLessThan(calls.findIndex((c) => c.url.endsWith("/convert-to-transfer")));
    expect(await screen.findByText("Converted to a transfer.")).toBeInTheDocument();
  });

  it("creates a new leg when asked, choosing Transfer in the edit form's Type", async () => {
    const user = userEvent.setup();
    candidates = [row(20, "AMAZON REFUND", { account_id: 3, account_name: "Amazon balance", type: "credit" })];
    renderPage();
    await screen.findByText("AMAZON MKTPLACE");
    fireEvent.click(within(rowOf("AMAZON MKTPLACE")).getByRole("button", { name: "Edit transaction" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit Transaction" });
    expect(within(dialog).queryByRole("button", { name: /Convert to transfer/ })).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole("combobox", { name: "Type" }));
    await user.click(await screen.findByRole("option", { name: "Transfer" }));
    await user.click(within(dialog).getByRole("combobox", { name: "To account" }));
    await user.click(await screen.findByRole("option", { name: "Amazon balance" }));
    await user.click(await within(dialog).findByRole("radio", { name: /Create a new transaction in Amazon balance/ }));
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(posts()).toContainEqual({
      url: "/api/transactions/5/convert-to-transfer", body: { counterpart_account_id: 3 },
    }));
  });

  it("keeps the dialog open with the error when the conversion fails", async () => {
    const user = userEvent.setup();
    failConvert = true;
    renderPage();
    await screen.findByText("AMAZON MKTPLACE");
    fireEvent.click(within(rowOf("AMAZON MKTPLACE")).getByRole("button", { name: "More actions for AMAZON MKTPLACE" }));
    fireEvent.click(await screen.findByRole("button", { name: "Convert AMAZON MKTPLACE to a transfer" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit Transaction" });
    await user.click(within(dialog).getByRole("combobox", { name: "To account" }));
    await user.click(await screen.findByRole("option", { name: "Everyday Checking" }));
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Both sides of a transfer can't be in the same account.");
    expect(screen.getByRole("dialog", { name: "Edit Transaction" })).toBeInTheDocument();
  });

  it("converts a transfer back from its edit dialog, without a confirm prompt", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("AMAZON MKTPLACE");
    fireEvent.click(screen.getByRole("button", { name: "Edit transfer" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit Transaction" });
    expect(within(dialog).queryByRole("button", { name: /Convert back/ })).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole("combobox", { name: "Type" }));
    expect((await screen.findAllByRole("option")).map((o) => o.textContent)).toEqual(["Expense", "Transfer"]);
    await user.click(screen.getByRole("option", { name: "Expense" }));
    expect(within(dialog).getByText(/A transaction created for the other side is deleted/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(posts()).toContainEqual({ url: "/api/transactions/3/convert-from-transfer", body: { category_id: null } }));
    expect(window.confirm).not.toHaveBeenCalled();
    expect(await screen.findByText("Converted back. Pick a category for it.")).toBeInTheDocument();
  });

  it("converts a transfer back from the row menu", async () => {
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
