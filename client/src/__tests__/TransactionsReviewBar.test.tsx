import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import Transactions from "@/pages/Transactions";

// The review bar ported from Balance Cloud: [Needs review N | Approve all],
// Approve selected, and on Desktop the Match Amazon orders action.

function row(id: number, description: string, extra: Record<string, unknown> = {}) {
  return {
    id, account_id: 1, account_name: "Chase Visa Amazon", category_id: null, category_name: null,
    date: "2026-11-29", description, amount_fx: 12.5, exchange_rate: 1, amount_usd: 12.5, type: "debit",
    exclude_from_reports: false, created_at: "2026-11-29T00:00:00.000Z", tags: [],
    imported: true, pending: true, needs_review: true, possible_duplicate_of: null,
    splits: [], split_suggestion: null, transfer_suggestion: null, category_source: null,
    ...extra,
  };
}

const ROWS = [row(3, "Amazon"), row(2, "Whole Foods"), row(1, "BLUE BOTTLE", { needs_review: false, pending: false })];
const calls: { url: string; method: string; body?: unknown }[] = [];
let reviewTotal = 2;

beforeEach(() => {
  calls.length = 0;
  reviewTotal = 2;
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, body });
    let reply: unknown = [];
    if (url === "/api/me") reply = { user: { id: 1, email: null, name: null, role: "admin" }, household: { id: "local", name: "Home" } };
    else if (url === "/api/transactions/review") reply = { reviewed: body.all ? reviewTotal : body.ids.length };
    else if (url === "/api/transactions?needs_review=1&limit=0") reply = { rows: [], total: reviewTotal };
    else if (url.startsWith("/api/transactions?")) {
      const rows = url.includes("needs_review=1") ? ROWS.filter((r) => r.needs_review) : ROWS;
      reply = { rows, total: rows.length };
    } else if (url.startsWith("/api/imports/amazon-candidates")) reply = { account_id: 1, candidates: [], wholefoods: [] };
    return { ok: true, status: 200, json: async () => reply };
  }) as unknown as typeof fetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete (window as unknown as { balanceDesktop?: unknown }).balanceDesktop;
});

const renderPage = () => render(<MemoryRouter><Transactions /></MemoryRouter>);
const reviewToggle = () => screen.findByRole("button", { name: /Needs review\s*2/ });

describe("Transactions review bar", () => {
  it("shows how many rows need review and toggles the Needs review view", async () => {
    renderPage();
    const toggle = await reviewToggle();
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    await waitFor(() => expect(calls.some((c) => c.url.includes("needs_review=1&limit=100"))).toBe(true));
    expect(screen.getByText(/not yet approved/)).toBeInTheDocument();
  });

  it("hides the review group when nothing needs review", async () => {
    reviewTotal = 0;
    renderPage();
    await screen.findAllByText("BLUE BOTTLE");
    expect(screen.queryByRole("group", { name: "Review" })).toBeNull();
  });

  it("Approve all approves every row needing review and refreshes the count", async () => {
    renderPage();
    fireEvent.click(await reviewToggle());
    const approveAll = await screen.findByRole("button", { name: "Approve all" });
    reviewTotal = 0;
    fireEvent.click(approveAll);
    await waitFor(() => expect(calls.find((c) => c.url === "/api/transactions/review")?.body).toEqual({ all: true }));
    expect(await screen.findByRole("button", { name: /Needs review\s*0/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve all" })).toBeDisabled();
  });

  it("Approve selected sends the picked rows", async () => {
    renderPage();
    fireEvent.click(await reviewToggle());
    const select = await screen.findByRole("checkbox", { name: "Select Amazon" });
    fireEvent.click(select);
    fireEvent.click(await screen.findByRole("button", { name: "Approve selected (1)" }));
    await waitFor(() => expect(calls.find((c) => c.url === "/api/transactions/review")?.body).toEqual({ ids: [3] }));
  });

  it("offers Match Amazon orders on Desktop even with no banner, and runs it", async () => {
    (window as unknown as { balanceDesktop?: unknown }).balanceDesktop = { scrapeAmazon: vi.fn() };
    renderPage();
    const group = (await reviewToggle()).parentElement!.parentElement!;
    fireEvent.click(within(group).getByRole("button", { name: "Match Amazon orders" }));
    await waitFor(() => expect(calls.some((c) => c.url === "/api/imports/amazon-candidates?all=1")).toBe(true));
    expect(await screen.findByText("No Amazon or Whole Foods charges from the last 90 days to match.")).toBeInTheDocument();
  });

  it("has no Match Amazon orders action outside the desktop app", async () => {
    renderPage();
    await reviewToggle();
    expect(screen.queryByRole("button", { name: "Match Amazon orders" })).toBeNull();
  });
});
