import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import Transactions from "@/pages/Transactions";

// Split Transactions, Usually split and possible-duplicate actions on the
// Desktop transactions page: everything goes through the local server
// (PATCH { splits }, keep-duplicate, discard-import) so a Synced Desktop
// syncs it.
const base = {
  account_id: 1, account_name: "Checking", category_id: null, category_name: null, date: "2026-03-10",
  amount_fx: 100, exchange_rate: 1, amount_usd: 100, type: "debit", exclude_from_reports: false,
  created_at: "2026-03-10T00:00:00.000Z", tags: [], imported: false, pending: false, needs_review: false,
  possible_duplicate_of: null, splits: [], split_suggestion: null,
};
const CATEGORIES = [
  { id: 1, name: "Groceries", parent_id: null, kind: "expense" },
  { id: 2, name: "Home", parent_id: null, kind: "expense" },
];
let ROWS: Record<string, unknown>[] = [];
let calls: { url: string; init?: RequestInit }[] = [];

beforeEach(() => {
  calls = [];
  ROWS = [
    { ...base, id: 4, description: "Costco", needs_review: true, imported: true, split_suggestion: { category_ids: [2, 1] } },
    { ...base, id: 3, description: "Target", category_id: 1, category_name: "Groceries", imported: true, possible_duplicate_of: "other-uuid" },
    { ...base, id: 2, description: "Manual dup", category_id: 1, category_name: "Groceries", possible_duplicate_of: "stray" },
    { ...base, id: 1, description: "Walmart", splits: [
      { category_id: 1, category_name: "Groceries", amount: 30, amount_usd: 30 },
      { category_id: 2, category_name: "Home", amount: 70, amount_usd: 70 },
    ] },
  ];
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("confirm", vi.fn(() => true));
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const u = String(url);
    calls.push({ url: u, init });
    let body: unknown = [];
    if (u === "/api/categories") body = CATEGORIES;
    else if (u === "/api/accounts") body = [{ id: 1, name: "Checking", base_currency: "USD", account_type: "Checking", liquidity_type: "Liquid", balance: 0, balance_usd: 0 }];
    else if (u.startsWith("/api/transactions?")) body = { rows: ROWS, total: ROWS.length };
    else if (init?.method === "PATCH") {
      const sent = JSON.parse(String(init.body));
      body = {
        ...ROWS.find((r) => u.endsWith(`/${r.id}`)), category_id: sent.category_id, needs_review: false,
        splits: sent.splits.map((p: { category_id: number; amount: number }) => ({
          ...p, amount_usd: p.amount, category_name: CATEGORIES.find((c) => c.id === p.category_id)?.name,
        })),
      };
    } else if (u.endsWith("/keep-duplicate")) body = { ...ROWS[1], possible_duplicate_of: null };
    return { ok: true, status: u.endsWith("/discard-import") ? 204 : 200, json: async () => body };
  }) as unknown as typeof fetch);
});
afterEach(() => vi.unstubAllGlobals());

const patchOf = (id: number) => calls.find((c) => c.url === `/api/transactions/${id}` && c.init?.method === "PATCH");

describe("Transactions -- Split Transactions", () => {
  it("splits a row from its actions and saves the parts through PATCH", async () => {
    render(<MemoryRouter><Transactions /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("button", { name: "More actions for Target" }));
    await userEvent.click(await screen.findByRole("button", { name: "Split Target" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Split transaction" })).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText("Part 2 category"), { target: { value: "2" } });
    fireEvent.change(within(dialog).getByLabelText("Part 1 amount"), { target: { value: "60" } });
    fireEvent.change(within(dialog).getByLabelText("Part 2 amount"), { target: { value: "40" } });
    await userEvent.click(within(dialog).getByRole("button", { name: "Save split" }));
    await waitFor(() => expect(patchOf(3)).toBeTruthy());
    expect(JSON.parse(String(patchOf(3)!.init!.body))).toMatchObject({
      account_id: 1, date: "2026-03-10", amount_fx: 100, type: "debit", category_id: null,
      splits: [{ category_id: 1, amount: 60 }, { category_id: 2, amount: 40 }],
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getAllByText(/Split · 2 categories/).length).toBeGreaterThanOrEqual(2);
  });

  it("unsplits an existing split to the largest part's category", async () => {
    render(<MemoryRouter><Transactions /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("button", { name: "More actions for Walmart" }));
    await userEvent.click(await screen.findByRole("button", { name: "Edit split of Walmart" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Unsplit" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Unsplit" }));
    await waitFor(() => expect(patchOf(1)).toBeTruthy());
    expect(JSON.parse(String(patchOf(1)!.init!.body))).toMatchObject({ category_id: 2, splits: [] });
  });

  it("opens the dialog from the Usually split chip with the usual categories and blank amounts", async () => {
    render(<MemoryRouter><Transactions /></MemoryRouter>);
    await screen.findByRole("button", { name: "Usually split: split Costco" });
    // Only the row carrying a suggestion gets the chip.
    expect(screen.getAllByRole("button", { name: /^Usually split/ })).toHaveLength(1);
    await userEvent.click(screen.getByRole("button", { name: "Usually split: split Costco" }));
    const dialog = await screen.findByRole("dialog");
    expect((within(dialog).getByLabelText("Part 1 category") as HTMLSelectElement).value).toBe("2");
    expect((within(dialog).getByLabelText("Part 2 category") as HTMLSelectElement).value).toBe("1");
    expect((within(dialog).getByLabelText("Part 1 amount") as HTMLInputElement).value).toBe("");
  });
});

describe("Transactions -- possible duplicates", () => {
  it("offers Keep both and Discard import on imported rows only", async () => {
    render(<MemoryRouter><Transactions /></MemoryRouter>);
    await screen.findAllByText("Target");
    // The manual row's stray flag shows nothing to act on.
    expect(screen.getAllByText("Possible duplicate")).toHaveLength(1);

    await userEvent.click(screen.getByRole("button", { name: /Possible duplicate/ }));
    await userEvent.click(await screen.findByRole("button", { name: "Keep both" }));
    await waitFor(() => expect(calls.some((c) => c.url === "/api/transactions/3/keep-duplicate" && c.init?.method === "POST")).toBe(true));
    await waitFor(() => expect(screen.queryAllByText("Possible duplicate")).toHaveLength(0));
  });

  it("discards the imported row after confirming", async () => {
    render(<MemoryRouter><Transactions /></MemoryRouter>);
    await screen.findAllByText("Target");
    await userEvent.click(screen.getByRole("button", { name: /Possible duplicate/ }));
    await userEvent.click(await screen.findByRole("button", { name: "Discard import" }));
    await waitFor(() => expect(calls.some((c) => c.url === "/api/transactions/3/discard-import" && c.init?.method === "POST")).toBe(true));
    expect(calls.some((c) => c.url.includes("/api/transactions/2/"))).toBe(false);
  });
});
