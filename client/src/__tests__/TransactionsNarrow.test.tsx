import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import Transactions from "@/pages/Transactions";
import Reports from "@/pages/Reports";
import { resizeWindow, restoreWindowWidth, useWindowWidth } from "@/test/windowWidth";

// The Transactions page follows the window width: the full table from
// 1024px, the compact table at 768-1023px, and a card per row below 768px.

function row(id: number, description: string, extra: Record<string, unknown> = {}) {
  return {
    id, account_id: 1, account_name: "Everyday Checking", category_id: 5, category_name: "Groceries",
    date: "2026-11-29", description, amount_fx: 12.5, exchange_rate: 1, amount_usd: 12.5, type: "debit",
    exclude_from_reports: false, created_at: "2026-11-29T00:00:00.000Z", tags: [],
    imported: true, pending: false, needs_review: false, possible_duplicate_of: null,
    splits: [], split_suggestion: null, transfer_suggestion: null, category_source: null,
    ...extra,
  };
}

const ROWS = [
  row(3, "Corner Grocer", { needs_review: true }),
  row(2, "TechCo payroll", { type: "credit", category_name: "Salary", tags: [{ id: 1, name: "Reimbursable" }] }),
  row(1, "Card payment", { type: "transfer", category_id: null, category_name: null }),
];

beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const url = String(input);
    let reply: unknown = [];
    if (url === "/api/transactions?needs_review=1&limit=0") reply = { rows: [], total: 1 };
    else if (url.startsWith("/api/transactions?")) reply = { rows: ROWS, total: ROWS.length };
    else if (url.startsWith("/api/imports/amazon-candidates")) reply = { account_id: 1, candidates: [], wholefoods: [] };
    return { ok: true, status: 200, json: async () => reply };
  }) as unknown as typeof fetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
  restoreWindowWidth();
});

const renderPage = () => render(<MemoryRouter><Transactions /></MemoryRouter>);
const headers = () => screen.getAllByRole("columnheader").map((h) => h.textContent);

describe("Transactions at full width (≥ 1024px)", () => {
  it("keeps every column, Edit on each row and the inline add actions", async () => {
    useWindowWidth(1440);
    renderPage();
    await screen.findByText("Corner Grocer");
    expect(headers()).toEqual(expect.arrayContaining(["Date", "Amount", "Category", "Account", "Labels", "Type"]));
    expect(screen.getAllByRole("button", { name: "Edit transaction" }).length).toBe(3);
    expect(screen.getByRole("button", { name: /Add Multiple/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Bulk Import/ })).toBeInTheDocument();
  });
});

describe("Transactions compact table (768-1023px)", () => {
  beforeEach(() => useWindowWidth(900));

  it("drops the Type, Labels and Account columns, folding them into the other cells", async () => {
    renderPage();
    const grocer = await screen.findByText("Corner Grocer");
    expect(headers()).not.toContain("Type");
    expect(headers()).not.toContain("Labels");
    expect(headers()).not.toContain("Account");
    expect(headers()).toEqual(expect.arrayContaining(["Date", "Amount", "Category"]));
    // The account is a second line under the date.
    const grocerRow = grocer.closest("tr")!;
    expect(within(grocerRow).getAllByRole("cell")[0]).toHaveTextContent("Everyday Checking");
    // Labels show in the Category cell.
    const payrollRow = screen.getByText("TechCo payroll").closest("tr")!;
    expect(within(payrollRow).getAllByRole("cell")[2]).toHaveTextContent("Reimbursable");
    // Type is the amount's colour and sign, and a transfer gets the ⇄ icon.
    expect(within(payrollRow).getByLabelText(/Income/)).toHaveTextContent("+$12.50");
    expect(within(grocerRow).getByLabelText(/Expense/)).toHaveTextContent("−$12.50");
    const transferAmount = within(screen.getByText("Card payment").closest("tr")!).getByLabelText(/Transfer/);
    expect(transferAmount.querySelector("svg")).not.toBeNull();
  });

  it("shrinks row actions to ⋯, keeping ✓ visible on a row that needs review", async () => {
    renderPage();
    await screen.findByText("Corner Grocer");
    expect(screen.queryByRole("button", { name: "Edit transaction" })).toBeNull();
    expect(screen.getAllByRole("button", { name: /^More actions for / }).length).toBe(3);
    // ✓ only on the row that needs review.
    expect(screen.getByRole("button", { name: "Approve Corner Grocer" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve TechCo payroll" })).toBeNull();
  });

  it("puts Approve first in ⋯, then Edit", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "More actions for Corner Grocer" }));
    const items = (await screen.findByRole("button", { name: "Edit transaction" })).parentElement!;
    const labels = within(items).getAllByRole("button").map((b) => b.textContent);
    expect(labels.slice(0, 2)).toEqual(["Approve", "Edit"]);
    expect(labels).toContain("Delete");
  });

  it("moves Add Multiple and Bulk Import into the Add ▾ menu", async () => {
    renderPage();
    await screen.findByText("Corner Grocer");
    expect(screen.queryByRole("button", { name: /Add Multiple/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Bulk Import/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const menu = (await screen.findByRole("button", { name: /Add Multiple/ })).parentElement!;
    expect(within(menu).getAllByRole("button").map((b) => b.textContent?.trim()))
      .toEqual(["Add transaction", "Add Multiple", "Bulk Import…"]);
  });
});

describe("Transactions phone layout (< 768px)", () => {
  it("switches between table and cards as the window is resized", async () => {
    useWindowWidth(1440);
    renderPage();
    await screen.findByText("Corner Grocer");
    expect(screen.getByRole("table")).toBeInTheDocument();

    act(() => resizeWindow(600));
    expect(screen.queryByRole("table")).toBeNull();
    // A card: merchant, then category · account.
    const card = screen.getByText("Corner Grocer").closest("button")!;
    expect(card).toHaveTextContent("Groceries · Everyday Checking");

    act(() => resizeWindow(900));
    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(headers()).not.toContain("Type");
  });
});

describe("Reports phone drill-in (< 768px)", () => {
  it("lands on the list of reports, opens one, and goes back", async () => {
    useWindowWidth(420);
    render(<Reports />);
    fireEvent.click(await screen.findByRole("button", { name: "Spend Over Time" }));
    expect(await screen.findByRole("heading", { name: "Spend Over Time" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Income vs Spend" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reports" }));
    expect(screen.getByRole("button", { name: "Income vs Spend" })).toBeInTheDocument();
  });
});
