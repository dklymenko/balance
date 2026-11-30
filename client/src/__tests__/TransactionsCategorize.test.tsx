import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import Transactions from "@/pages/Transactions";

function row(id: number, description: string, extra: Record<string, unknown> = {}) {
  return {
    id, account_id: 1, account_name: "Checking", category_id: null, category_name: null,
    date: "2026-11-20", description, amount_fx: 12.5, exchange_rate: 1, amount_usd: 12.5, type: "debit",
    exclude_from_reports: false, created_at: "2026-11-20T00:00:00.000Z", tags: [],
    imported: true, pending: false, needs_review: false, possible_duplicate_of: null,
    splits: [], split_suggestion: null, transfer_suggestion: null, category_source: null,
    ...extra,
  };
}

const CATEGORIES = [
  { id: 10, name: "Rent", parent_id: null, kind: "expense" },
  { id: 11, name: "Groceries", parent_id: null, kind: "expense" },
  { id: 12, name: "Coffee", parent_id: null, kind: "expense" },
  { id: 13, name: "Salary", parent_id: null, kind: "income" },
];

const ROWS = [
  row(6, "ACME PROPERTY", { category_id: 10, category_name: "Rent", category_source: "rule", needs_review: true }),
  // As Balance Cloud replicates a row it categorized on import.
  row(5, "WHOLE FOODS #12", { category_id: 11, category_name: "Groceries", needs_review: true }),
  row(4, "BLUE BOTTLE", { category_id: 12, category_name: "Coffee", category_source: "user" }),
  row(3, "CORNER SHOP"),
  row(2, "MYSTERY CHARGE"),
  row(1, "OLD COFFEE", { category_id: 12, category_name: "Coffee", category_source: "model", category_confidence: 0.9, needs_review: false }),
];

const calls: { url: string; method: string; body?: unknown }[] = [];

beforeEach(() => {
  calls.length = 0;
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, body });
    let reply: unknown = [];
    if (url === "/api/me") reply = { user: { id: 1, email: null, name: null, role: "admin" }, household: { id: "local", name: "Home" } };
    else if (url === "/api/categories") reply = CATEGORIES;
    else if (url === "/api/transactions/suggest-categories") {
      reply = {
        suggestions: body.rows.map(() => null),
        predictions: body.rows.map((r: { description: string }) => r.description === "CORNER SHOP"
          ? { category_id: null, source: null, confidence: 0.4, rule_id: null, alternatives: [{ category_id: 11, p: 0.4 }, { category_id: 13, p: 0.3 }, { category_id: 12, p: 0.2 }, { category_id: 10, p: 0.05 }] }
          : { category_id: null, source: null, confidence: 0, rule_id: null, alternatives: [] }),
      };
    } else if (url.startsWith("/api/transaction-rules/from-transaction/")) {
      reply = { name: "Blue Bottle", priority: 0, enabled: true, desc_contains: "blue bottle", desc_starts_with: null, desc_equals: null,
        amount_min_cents: null, amount_max_cents: null, direction: "out", account_id: null, set_category_id: 12, set_label_ids: [], rename: null };
    } else if (url === "/api/transaction-rules/preview") reply = { count: 4, sample: [], ids: [1, 4] };
    else if (/^\/api\/transactions\/\d+$/.test(url) && method === "PATCH") reply = { ...ROWS.find((r) => url.endsWith(`/${r.id}`)), ...body };
    else if (url.startsWith("/api/transactions?")) reply = { rows: ROWS, total: ROWS.length };
    return { ok: true, status: 200, json: async () => reply };
  }) as unknown as typeof fetch);
});
afterEach(() => vi.unstubAllGlobals());

const renderPage = () => render(<MemoryRouter><Transactions /></MemoryRouter>);
const rowOf = (text: string) => screen.getByText(text).closest("tr") as HTMLElement;

describe("Transactions -- categorization on this Mac", () => {
  it("explains a machine-chosen category while the row still needs review", async () => {
    renderPage();
    await screen.findByText("ACME PROPERTY");
    expect(within(rowOf("ACME PROPERTY")).getByText("Rule: Rent")).toBeInTheDocument();
    expect(within(rowOf("WHOLE FOODS #12")).getByText("Set automatically")).toBeInTheDocument();
    expect(within(rowOf("BLUE BOTTLE")).queryByTitle("Chosen automatically")).toBeNull();
  });

  it("offers up to three fitting suggestions on an uncategorized row and sets one with a click", async () => {
    renderPage();
    const chips = await within(await waitFor(() => rowOf("CORNER SHOP"))).findByLabelText("Suggested categories");
    // Salary (income) doesn't fit money out.
    expect(within(chips).getAllByRole("button").map((b) => b.textContent)).toEqual(["Groceries", "Coffee", "Rent"]);
    expect(within(rowOf("MYSTERY CHARGE")).queryByLabelText("Suggested categories")).toBeNull();
    const asked = calls.find((c) => c.url === "/api/transactions/suggest-categories")!;
    expect((asked.body as { rows: { description: string }[] }).rows.map((r) => r.description)).toEqual(["CORNER SHOP", "MYSTERY CHARGE"]);
    fireEvent.click(within(chips).getByRole("button", { name: "Set category Groceries on CORNER SHOP" }));
    await waitFor(() => expect(calls.find((c) => c.url === "/api/transactions/3" && c.method === "PATCH")?.body)
      .toMatchObject({ category_id: 11, amount_fx: 12.5, type: "debit" }));
  });

  it("starts a rule from a row with Always categorize like this", async () => {
    renderPage();
    await screen.findByText("BLUE BOTTLE");
    fireEvent.click(within(rowOf("BLUE BOTTLE")).getByRole("button", { name: "More actions for BLUE BOTTLE" }));
    fireEvent.click(await screen.findByRole("button", { name: "Always categorize like this: BLUE BOTTLE" }));
    const dialog = await screen.findByRole("dialog");
    expect(calls.some((c) => c.url === "/api/transaction-rules/from-transaction/4" && c.method === "POST")).toBe(true);
    expect(within(dialog).getByDisplayValue("blue bottle")).toBeInTheDocument();
  });
});
