import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import Transactions from "@/pages/Transactions";

// Rows a Synced Desktop replicates from Balance Cloud carry the same markers
// Cloud shows, and Approve clears needs_review through the local server.
const base = {
  account_id: 1, account_name: "Checking", category_id: null, category_name: null, date: "2026-03-10",
  amount_fx: 100, exchange_rate: 1, amount_usd: 100, type: "debit", exclude_from_reports: false,
  created_at: "2026-03-10T00:00:00.000Z", tags: [], imported: true, pending: false, needs_review: false,
  possible_duplicate_of: null, splits: [],
};
const ROWS = [
  { ...base, id: 3, description: "Costco", needs_review: true, pending: true,
    splits: [
      { category_id: 1, category_name: "Groceries", amount: 60, amount_usd: 60 },
      { category_id: 2, category_name: "Home", amount: 40, amount_usd: 40 },
    ] },
  { ...base, id: 2, description: "Coffee", category_id: 1, category_name: "Groceries", possible_duplicate_of: "other-uuid" },
  { ...base, id: 1, description: "Manual", imported: false, category_id: 1, category_name: "Groceries" },
];

let calls: { url: string; init?: RequestInit }[] = [];
beforeEach(() => {
  calls = [];
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const u = String(url);
    calls.push({ url: u, init });
    let body: unknown = [];
    if (u.startsWith("/api/transactions/review")) body = { reviewed: 1 };
    else if (u.startsWith("/api/transactions?")) {
      const reviewOnly = new URL(u, "http://localhost").searchParams.get("needs_review") === "1";
      const rows = reviewOnly ? ROWS.filter((r) => r.needs_review) : ROWS;
      body = { rows, total: rows.length };
    }
    return { ok: true, status: 200, json: async () => body };
  }) as unknown as typeof fetch);
});
afterEach(() => vi.unstubAllGlobals());

describe("Transactions -- Cloud-replicated markers", () => {
  it("shows Needs review, Pending, Possible duplicate and the split badge", async () => {
    render(<MemoryRouter><Transactions /></MemoryRouter>);
    expect((await screen.findAllByText("Costco")).length).toBeGreaterThan(0);
    expect(screen.getAllByText("Needs review").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Pending").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Possible duplicate").length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Split · 2 categories/).length).toBeGreaterThan(0);
    // Only the Unreviewed row offers Approve.
    expect(screen.getAllByRole("button", { name: /^Approve / })).toHaveLength(1);
  });

  it("approves a row through the review endpoint", async () => {
    render(<MemoryRouter><Transactions /></MemoryRouter>);
    const approve = await screen.findByRole("button", { name: "Approve Costco" });
    await userEvent.click(approve);
    const review = calls.find((c) => c.url === "/api/transactions/review");
    expect(review?.init?.method).toBe("POST");
    expect(JSON.parse(String(review?.init?.body))).toEqual({ ids: [3] });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Approve Costco" })).not.toBeInTheDocument());
    // The row badge is gone (the review bar's toggle keeps its label).
    expect(screen.queryAllByText("Needs review").filter((el) => !el.closest("[role='group']"))).toHaveLength(0);
  });
});
