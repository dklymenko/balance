import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import AmazonImportBanner, { SYNC_DEBOUNCE_MS, SYNC_POLL_MS, type AmazonCandidate } from "@/components/AmazonImportMatch";

const CANDIDATES: AmazonCandidate[] = [
  { id: 11, account_id: 3, category_id: 7, date: "2026-11-20", description: "AMAZON MKTPL*2K4LN", amount_fx: 22.22, exchange_rate: 1, type: "debit", exclude_from_reports: false },
  { id: 12, account_id: 3, category_id: null, date: "2026-11-10", description: "AMZN Mktp US*RT4Y", amount_fx: 9.99, exchange_rate: 1, type: "debit", exclude_from_reports: true },
];

type Call = { url: string; method: string; body: unknown };
let calls: Call[];
let candidatesBody: { account_id: number | null; candidates: AmazonCandidate[] };

function stubFetch() {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: String(url), method, body });
    let json: unknown = { ok: true };
    if (url === "/api/imports/amazon-candidates") json = candidatesBody;
    if (url === "/api/imports/amazon-match") {
      json = {
        matches: [{ _id: "11", index: 0, summary: "Echo Dot (+1 more)", items: ["Echo Dot", "Cable"] }],
        matched_count: 1, scraped_orders: 4, default_account_id: 3,
      };
    }
    return { ok: true, status: 200, statusText: "OK", json: async () => json };
  }));
}

function setBridge(extra: Record<string, unknown> = {}) {
  const scrapeAmazon = vi.fn().mockResolvedValue([]);
  (window as unknown as { balanceDesktop?: unknown }).balanceDesktop = { scrapeAmazon, ...extra };
  return scrapeAmazon;
}

function renderBanner(onUpdated = vi.fn()) {
  render(<MemoryRouter><AmazonImportBanner onUpdated={onUpdated} /></MemoryRouter>);
  return onUpdated;
}

const callsTo = (url: string, method = "GET") => calls.filter(c => c.url === url && c.method === method);

beforeEach(() => {
  calls = [];
  candidatesBody = { account_id: 3, candidates: CANDIDATES };
  stubFetch();
});

afterEach(() => {
  delete (window as unknown as { balanceDesktop?: unknown }).balanceDesktop;
  vi.unstubAllGlobals();
  vi.useRealTimers();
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

  it("Not now marks the charges tried and hides the banner", async () => {
    const scrape = setBridge();
    renderBanner();
    await userEvent.click(await screen.findByRole("button", { name: "Not now" }));
    expect(screen.queryByText(/Amazon charges can be matched/)).toBeNull();
    await waitFor(() => expect(callsTo("/api/imports/amazon-candidates/tried", "POST")).toHaveLength(1));
    expect(callsTo("/api/imports/amazon-candidates/tried", "POST")[0].body).toEqual({ ids: [11, 12] });
    expect(scrape).not.toHaveBeenCalled();
  });

  it("asks for the Amazon account when none is designated", async () => {
    candidatesBody = { account_id: null, candidates: [CANDIDATES[0]] };
    setBridge();
    renderBanner();
    const link = await screen.findByRole("link", { name: "Choose Amazon account" });
    expect(link).toHaveAttribute("href", "/settings/household#amazon-account");
    expect(screen.queryByRole("button", { name: "Match now" })).toBeNull();
  });

  it("matches on click and updates only the description through the normal update path", async () => {
    const scrape = setBridge();
    const onUpdated = renderBanner();
    await userEvent.click(await screen.findByRole("button", { name: "Match now" }));

    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("Echo Dot (+1 more)")).toBeInTheDocument();
    expect(within(dialog).getByText("no Amazon order found")).toBeInTheDocument();
    // Same scrape window rule as CSV import: newest charge back to oldest - 90 days.
    expect(scrape).toHaveBeenCalledWith({ oldestIso: "2026-08-12", newestIso: "2026-11-20" });
    expect(callsTo("/api/imports/amazon-match", "POST")[0].body).toMatchObject({
      rows: [
        { _id: "11", date: "2026-11-20", amount: "22.22", description: "AMAZON MKTPL*2K4LN", type: "debit" },
        { _id: "12", date: "2026-11-10", amount: "9.99", description: "AMZN Mktp US*RT4Y", type: "debit" },
      ],
      orders: [],
    });
    await waitFor(() => expect(callsTo("/api/imports/amazon-candidates/tried", "POST")[0]?.body).toEqual({ ids: [11, 12] }));

    await userEvent.click(within(dialog).getByRole("button", { name: "Update 1 description" }));
    await waitFor(() => expect(onUpdated).toHaveBeenCalledOnce());

    const patches = calls.filter(c => c.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0].url).toBe("/api/transactions/11");
    expect(patches[0].body).toEqual({
      account_id: 3, category_id: 7, date: "2026-11-20", description: "Echo Dot (+1 more)",
      amount_fx: 22.22, exchange_rate: 1, type: "debit", exclude_from_reports: false,
    });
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
