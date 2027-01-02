import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import AmazonImportBanner, { SYNC_DEBOUNCE_MS, SYNC_POLL_MS, type AmazonCandidate } from "@/components/AmazonImportMatch";
import PendingAmazonDialog from "@/components/PendingAmazonDialog";
import type { Category } from "@/components/TransactionForm";

const CATEGORIES: Category[] = [
  { id: 1, name: "Shopping", parent_id: null, kind: "expense" },
  { id: 5, name: "Electronics", parent_id: 1, kind: "expense" },
  { id: 6, name: "Household", parent_id: 1, kind: "expense" },
  { id: 7, name: "Groceries", parent_id: null, kind: "expense" },
  { id: 9, name: "Salary", parent_id: null, kind: "income" },
];

const CANDIDATES: AmazonCandidate[] = [
  { id: 11, account_id: 3, category_id: 7, date: "2026-11-20", description: "AMAZON MKTPL*2K4LN", amount_fx: 22.22, exchange_rate: 1, type: "debit", exclude_from_reports: false },
  { id: 12, account_id: 3, category_id: null, date: "2026-11-10", description: "AMZN Mktp US*RT4Y", amount_fx: 9.99, exchange_rate: 1, type: "debit", exclude_from_reports: true },
];

type Call = { url: string; method: string; body: unknown };
let calls: Call[];
let candidatesBody: { account_id: number | null; candidates: AmazonCandidate[] };
let suggestBody: unknown;
let matchSecond: boolean;
let failedPatchId: number | null;
// The suggest-categories body for one row: a confident category, or none with alternatives.
const predicted = (category_id: number | null, alternatives: number[] = []) => ({
  suggestions: [category_id],
  predictions: [{ category_id, source: category_id ? "merchant" : null, confidence: category_id ? 1 : 0, rule_id: null,
    alternatives: alternatives.map((id) => ({ category_id: id, p: 0.4 })) }],
});

function stubFetch() {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: String(url), method, body });
    let json: unknown = { ok: true };
    if (url === "/api/imports/amazon-candidates" || url === "/api/imports/amazon-candidates?all=1") json = candidatesBody;
    if (url === "/api/transactions/suggest-categories") json = suggestBody;
    if (url === "/api/imports/amazon-match") {
      json = {
        matches: [
          { _id: "11", index: 0, summary: "Echo Dot (+1 more)", items: ["Echo Dot", "Cable"] },
          ...(matchSecond ? [{ _id: "12", index: 1, summary: "Amazon order 111-0000000-0000001", items: [] }] : []),
        ],
        matched_count: matchSecond ? 2 : 1, scraped_orders: 4, default_account_id: 3,
      };
    }
    if (method === "PATCH" && url === `/api/transactions/${failedPatchId}`) {
      return { ok: false, status: 400, statusText: "Bad Request", json: async () => ({ error: "Failed" }) };
    }
    return { ok: true, status: 200, statusText: "OK", json: async () => json };
  }));
}

function setBridge(extra: Record<string, unknown> = {}) {
  const scrapeAmazon = vi.fn().mockResolvedValue([]);
  (window as unknown as { balanceDesktop?: unknown }).balanceDesktop = { scrapeAmazon, ...extra };
  return scrapeAmazon;
}

function renderBanner(onUpdated = vi.fn(), categories: Category[] = CATEGORIES, matchRequest = 0) {
  render(<MemoryRouter><AmazonImportBanner onUpdated={onUpdated} categories={categories} matchRequest={matchRequest} /></MemoryRouter>);
  return onUpdated;
}

const callsTo = (url: string, method = "GET") => calls.filter(c => c.url === url && c.method === method);

beforeEach(() => {
  calls = [];
  candidatesBody = { account_id: 3, candidates: CANDIDATES };
  suggestBody = predicted(null);
  matchSecond = false;
  failedPatchId = null;
  stubFetch();
});

afterEach(() => {
  delete (window as unknown as { balanceDesktop?: unknown }).balanceDesktop;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  localStorage.clear();
});

describe("AmazonImportBanner", () => {
  it("stays hidden and queries nothing outside the desktop app", () => {
    renderBanner();
    expect(screen.queryByText(/Amazon charge/)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("shows the count without scraping until the user clicks Match now", async () => {
    const scrape = setBridge();
    renderBanner();
    expect(await screen.findByText("2 Amazon charges can be matched to your orders")).toBeInTheDocument();
    expect(scrape).not.toHaveBeenCalled();
    expect(callsTo("/api/imports/amazon-match", "POST")).toHaveLength(0);
  });

  it("Not now hides the banner for today without marking any charge", async () => {
    const scrape = setBridge();
    renderBanner();
    await userEvent.click(await screen.findByRole("button", { name: "Not now" }));
    expect(screen.queryByText(/Amazon charges can be matched/)).toBeNull();
    expect(callsTo("/api/imports/amazon-candidates/tried", "POST")).toHaveLength(0);
    expect(scrape).not.toHaveBeenCalled();
  });

  it("stays hidden on a later visit the same day after Not now", async () => {
    setBridge();
    const d = new Date();
    localStorage.setItem("balance.amazonBanner.hiddenOn",
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`);
    renderBanner();
    await waitFor(() => expect(callsTo("/api/imports/amazon-candidates")).toHaveLength(1));
    expect(screen.queryByText(/Amazon charges can be matched/)).toBeNull();
    localStorage.setItem("balance.amazonBanner.hiddenOn", "2000-01-01");
  });

  it("a run leaves unmatched charges eligible; an unticked match is skipped on Close", async () => {
    setBridge();
    renderBanner();
    await userEvent.click(await screen.findByRole("button", { name: "Match now" }));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("Echo Dot (+1 more)");
    await waitFor(() => expect(callsTo("/api/transactions/suggest-categories", "POST")).toHaveLength(1));
    expect(callsTo("/api/imports/amazon-candidates/tried", "POST")).toHaveLength(0);
    await userEvent.click(within(dialog).getAllByRole("checkbox")[0]);
    await userEvent.click(within(dialog).getAllByRole("button", { name: "Close" }).find(b => b.textContent === "Close")!);
    await waitFor(() => expect(callsTo("/api/imports/amazon-candidates/tried", "POST")[0]?.body).toEqual({ ids: [11] }));
  });

  it("Match Amazon orders runs the match over every candidate, even with the banner hidden", async () => {
    const scrape = setBridge();
    localStorage.setItem("balance.amazonBanner.hiddenOn", "9999-12-31");
    const ui = (n: number) => <MemoryRouter><AmazonImportBanner onUpdated={vi.fn()} categories={CATEGORIES} matchRequest={n} /></MemoryRouter>;
    const { rerender } = render(ui(0));
    expect(screen.queryByText(/Amazon charges can be matched/)).toBeNull();
    rerender(ui(1));
    const dialog = await screen.findByRole("dialog");
    expect(callsTo("/api/imports/amazon-candidates?all=1")).toHaveLength(1);
    await within(dialog).findByText("Echo Dot (+1 more)");
    expect(scrape).toHaveBeenCalledOnce();
  });

  it("Match Amazon orders says so when there is nothing to match", async () => {
    setBridge();
    candidatesBody = { account_id: 3, candidates: [] };
    renderBanner(vi.fn(), CATEGORIES, 1);
    expect(await screen.findByText("No Amazon or Whole Foods charges from the last 90 days to match.")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("asks for the Amazon account when none is designated", async () => {
    candidatesBody = { account_id: null, candidates: [CANDIDATES[0]] };
    setBridge();
    renderBanner();
    const link = await screen.findByRole("link", { name: "Choose Amazon account" });
    expect(link).toHaveAttribute("href", "/settings/household#amazon-account");
    expect(screen.queryByRole("button", { name: "Match now" })).toBeNull();
  });

  it("matches on click and, with no category picked, updates only the description through the normal update path", async () => {
    const scrape = setBridge();
    const onUpdated = renderBanner();
    await userEvent.click(await screen.findByRole("button", { name: "Match now" }));

    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("Echo Dot (+1 more)")).toBeInTheDocument();
    expect(within(dialog).getByText("no Amazon order found")).toBeInTheDocument();
    // Same scrape window rule as CSV import: newest charge back to oldest - 90 days.
    // The charges go along so the scrape can stop paging once each has an order.
    expect(scrape).toHaveBeenCalledWith({
      oldestIso: "2026-08-12", newestIso: "2026-11-20",
      targets: CANDIDATES.map(c => ({ date: c.date, amount_usd: c.amount_fx, whole_foods: false })),
    });
    expect(callsTo("/api/imports/amazon-match", "POST")[0].body).toMatchObject({
      rows: [
        { _id: "11", date: "2026-11-20", amount: "22.22", description: "AMAZON MKTPL*2K4LN", type: "debit" },
        { _id: "12", date: "2026-11-10", amount: "9.99", description: "AMZN Mktp US*RT4Y", type: "debit" },
      ],
      orders: [],
    });
    // Finding (or not finding) orders marks nothing; only the review does.
    expect(callsTo("/api/imports/amazon-candidates/tried", "POST")).toHaveLength(0);

    // No suggestion for the item summary: the picker starts empty.
    await waitFor(() => expect(callsTo("/api/transactions/suggest-categories", "POST")).toHaveLength(1));
    expect(callsTo("/api/transactions/suggest-categories", "POST")[0].body).toEqual({
      rows: [{ description: "Echo Dot (+1 more)", amount_cents: 2222, type: "debit", date: "2026-11-20" }],
    });
    expect(within(dialog).getByRole("combobox", { name: /^Category for/ })).toHaveTextContent("Category…");

    await userEvent.click(within(dialog).getByRole("button", { name: "Update 1 charge" }));
    await waitFor(() => expect(onUpdated).toHaveBeenCalledOnce());
    // Only skips go to tried; a confirmation is saved with the PATCH itself.
    expect(callsTo("/api/imports/amazon-candidates/tried", "POST")).toHaveLength(0);

    const patches = calls.filter(c => c.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0].url).toBe("/api/transactions/11");
    expect(patches[0].body).toEqual({
      account_id: 3, category_id: 7, date: "2026-11-20", description: "Echo Dot (+1 more)",
      amount_fx: 22.22, exchange_rate: 1, type: "debit", exclude_from_reports: false, needs_review: false, amazon_match_confirmed: true,
    });
  });

  it("confirms each match through its own transaction PATCH, so a partial failure cannot suppress the failed charge", async () => {
    candidatesBody = { account_id: 3, candidates: [CANDIDATES[0], { ...CANDIDATES[1], category_id: 5 }] };
    matchSecond = true;
    failedPatchId = 12;
    const { dialog, onUpdated } = await openReview();
    await within(dialog).findByText("Amazon order 111-0000000-0000001");
    await userEvent.click(within(dialog).getByRole("button", { name: "Update 2 charges" }));
    expect(await within(dialog).findByText("Error: 1 charge could not be updated.")).toBeInTheDocument();
    expect(callsTo("/api/transactions/11", "PATCH")[0].body).toMatchObject({ amazon_match_confirmed: true });
    expect(callsTo("/api/transactions/12", "PATCH")[0].body).toMatchObject({ amazon_match_confirmed: true });
    expect(callsTo("/api/imports/amazon-candidates/tried", "POST")).toHaveLength(0);
    expect(onUpdated).not.toHaveBeenCalled();
  });

  it("won't save a matched charge that has no category; the person picks one or unticks it", async () => {
    // The matched charge has no category of its own and no confident suggestion.
    candidatesBody = { account_id: 3, candidates: [{ ...CANDIDATES[0], category_id: null }, CANDIDATES[1]] };
    setBridge();
    renderBanner();
    await userEvent.click(await screen.findByRole("button", { name: "Match now" }));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("Echo Dot (+1 more)");
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Update 1 charge" })).toBeDisabled());
    expect(within(dialog).getByText(/Choose a category for the selected Amazon charge before saving/)).toBeInTheDocument();
    expect(calls.filter(c => c.method === "PATCH")).toHaveLength(0);
  });

  async function openReview() {
    setBridge();
    const onUpdated = renderBanner();
    await userEvent.click(await screen.findByRole("button", { name: "Match now" }));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("Echo Dot (+1 more)");
    return { dialog, onUpdated };
  }

  async function confirmAndGetPatch(dialog: HTMLElement, onUpdated: ReturnType<typeof vi.fn>) {
    await userEvent.click(within(dialog).getByRole("button", { name: "Update 1 charge" }));
    await waitFor(() => expect(onUpdated).toHaveBeenCalledOnce());
    const patches = calls.filter(c => c.method === "PATCH");
    expect(patches).toHaveLength(1);
    return patches[0].body;
  }

  it("pre-selects the category suggested for the item summary and saves it with the description", async () => {
    suggestBody = predicted(5);
    const { dialog, onUpdated } = await openReview();
    const picker = await within(dialog).findByRole("combobox", { name: /^Category for/ });
    await waitFor(() => expect(picker).toHaveTextContent("Shopping › Electronics"));
    // Only matched rows get a picker.
    expect(within(dialog).getAllByRole("combobox", { name: /^Category for/ })).toHaveLength(1);

    expect(await confirmAndGetPatch(dialog, onUpdated)).toEqual({
      account_id: 3, category_id: 5, date: "2026-11-20", description: "Echo Dot (+1 more)",
      amount_fx: 22.22, exchange_rate: 1, type: "debit", exclude_from_reports: false, needs_review: false, amazon_match_confirmed: true,
    });
  });

  it("respects a manual category change over the suggestion", async () => {
    suggestBody = predicted(5);
    const { dialog, onUpdated } = await openReview();
    const picker = await within(dialog).findByRole("combobox", { name: /^Category for/ });
    await waitFor(() => expect(picker).toHaveTextContent("Shopping › Electronics"));
    await userEvent.click(picker);
    // Income categories are not offered for a debit.
    expect(screen.queryByRole("option", { name: "Salary" })).toBeNull();
    await userEvent.click(await screen.findByRole("option", { name: "Household" }));
    expect(picker).toHaveTextContent("Shopping › Household");

    const body = await confirmAndGetPatch(dialog, onUpdated) as Record<string, unknown>;
    expect(body.category_id).toBe(6);
    expect(body.description).toBe("Echo Dot (+1 more)");
  });

  it("offers the alternatives as chips when no category is confident", async () => {
    suggestBody = predicted(null, [6, 9, 5]);
    const { dialog, onUpdated } = await openReview();
    const chips = await within(dialog).findByLabelText("Suggested categories");
    // The income category doesn't fit a debit.
    expect(within(chips).getAllByRole("button").map((b) => b.textContent)).toEqual(["Household", "Electronics"]);
    await userEvent.click(within(chips).getByRole("button", { name: "Household" }));
    expect(within(dialog).queryByLabelText("Suggested categories")).toBeNull();
    expect((await confirmAndGetPatch(dialog, onUpdated) as Record<string, unknown>).category_id).toBe(6);
  });

  it("ignores a suggestion that does not fit the charge type and allows leaving it uncategorized", async () => {
    suggestBody = predicted(9);
    const { dialog, onUpdated } = await openReview();
    await waitFor(() => expect(callsTo("/api/transactions/suggest-categories", "POST")).toHaveLength(1));
    expect(within(dialog).getByRole("combobox", { name: /^Category for/ })).toHaveTextContent("Category…");
    // Left uncategorized: the charge keeps its current category.
    const body = await confirmAndGetPatch(dialog, onUpdated) as Record<string, unknown>;
    expect(body.category_id).toBe(7);
  });

  it("re-runs detection after a Cloud sync completes, debounced", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let lastSyncAt = "2026-11-28T10:00:00.000Z";
    const status = vi.fn(async () => ({
      mode: "cloud", connecting: false, state: "idle", lastSyncAt, pending: 0, conflicts: 0,
    }));
    setBridge({ cloud: { status, syncNow: vi.fn(), signIn: vi.fn() } });
    renderBanner();
    await screen.findByText(/2 Amazon charges/);
    expect(callsTo("/api/imports/amazon-candidates")).toHaveLength(1);

    // A poll with no new sync changes nothing.
    await act(async () => { await vi.advanceTimersByTimeAsync(SYNC_POLL_MS); });
    expect(callsTo("/api/imports/amazon-candidates")).toHaveLength(1);

    lastSyncAt = "2026-11-28T10:01:00.000Z";
    await act(async () => { await vi.advanceTimersByTimeAsync(SYNC_POLL_MS); });
    expect(callsTo("/api/imports/amazon-candidates")).toHaveLength(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(SYNC_DEBOUNCE_MS); });
    expect(callsTo("/api/imports/amazon-candidates")).toHaveLength(2);
  });
});

describe("PendingAmazonDialog (shared review list)", () => {
  it("keeps its review list without category pickers and hands rows to the entry form unchanged", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calls.push({ url: String(url), method: "POST", body: undefined });
      return {
        ok: true, status: 200, statusText: "OK",
        json: async () => url === "/api/imports/amazon-match"
          ? { matches: [], matched_count: 0, scraped_orders: 0, default_account_id: 3 }
          : {},
      };
    }));
    const onImport = vi.fn();
    render(<PendingAmazonDialog open onClose={vi.fn()} onImport={onImport} />);
    await userEvent.type(screen.getByLabelText("Pending Amazon charges"), "Nov 20, 2026{enter}Amazon.com{enter}$22.22");
    await userEvent.click(screen.getByRole("button", { name: "Match" }));
    expect(await screen.findByText("no Amazon order found")).toBeInTheDocument();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(callsTo("/api/transactions/suggest-categories", "POST")).toHaveLength(0);
    await userEvent.click(screen.getByRole("button", { name: "Add 1 to entry form" }));
    expect(onImport).toHaveBeenCalledWith([
      { date: "2026-11-20", amount: "22.22", description: "Amazon", type: "debit", account_id: "3" },
    ]);
  });
});
