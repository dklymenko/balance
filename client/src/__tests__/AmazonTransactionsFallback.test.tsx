import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import AmazonImportBanner, { type AmazonCandidate } from "@/components/AmazonImportMatch";
import type { Category } from "@/components/TransactionForm";

// Charges the order list cannot explain, matched through Amazon's
// Transactions page (read by the desktop only when needed): they show and
// save like any other match. An Amazon-labelled charge that is really a
// Whole Foods purchase shows once, as a Whole Foods split row.

const SHOPPING = 1;
const GROCERIES = 7;
const CATEGORIES: Category[] = [
  { id: SHOPPING, name: "Shopping", parent_id: null, kind: "expense" },
  { id: GROCERIES, name: "Groceries", parent_id: null, kind: "expense" },
];

const candidate = (id: number, date: string, amount: number, description = "Amazon"): AmazonCandidate => ({
  id, account_id: 3, category_id: null, date, description, amount_fx: amount, exchange_rate: 1, type: "debit",
  exclude_from_reports: false,
});
const PRIME = candidate(41, "2026-11-29", 4.99, "Amazon Prime");
const SHIP1 = candidate(42, "2026-11-27", 7.29);
const OTHER = candidate(43, "2026-11-26", 158.67);
const IN_STORE = candidate(44, "2026-10-24", 35.35);

const SPLIT = "113-2535313-2608533";
const TRANSACTIONS = {
  readable: true,
  lines: [
    { date: "2026-11-29", merchant: "Ad free for PrimeVideo", order_id: "D01-7955904-9357939", amount_cents: -499, status: "Charged", gift_card: false },
    { date: "2026-11-29", merchant: "AMZN Mktp US", order_id: SPLIT, amount_cents: -729, status: "Charged", gift_card: false },
  ],
  orders: [{ order_id: SPLIT, items: ["Kids Rash Guard", "Sun Hoodie"] }],
  page_loads: 2,
};
const MATCHES = [
  { _id: "41", index: 0, summary: "Prime Video ad-free", items: [], source: "transactions", order_id: "D01-7955904-9357939" },
  { _id: "42", index: 1, summary: "Kids Rash Guard", items: ["Kids Rash Guard"], source: "transactions", order_id: SPLIT },
];
const WF_ITEMS = [
  { title: "Organic Bananas", priceCents: 1535, quantity: 1, unit: "each", promoCents: 0 },
  { title: "Sourdough Loaf", priceCents: 2000, quantity: 1, unit: "each", promoCents: 0 },
];
const WF_ORDER = { order_id: "113-9999999-0000001", order_date: "2026-10-24", total_cents: 3535, items: WF_ITEMS, bag_count: 0 };

type Call = { url: string; method: string; body: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
let calls: Call[];
let candidates: AmazonCandidate[];
let matchResponse: { matches: unknown[]; transactions_checked?: boolean };
let wfMatches: unknown[];

function stubFetch() {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: String(url), method, body });
    let json: unknown = { ok: true };
    if (url.startsWith("/api/imports/amazon-candidates") && method === "GET") json = { account_id: 3, candidates, wholefoods: [] };
    if (url === "/api/transactions/suggest-categories") {
      json = {
        predictions: body.rows.map((r: { description: string }) => {
          const id = /banana|sourdough/i.test(r.description) ? GROCERIES : /rash guard|prime video/i.test(r.description) ? SHOPPING : null;
          return { category_id: id, source: id ? "model" : null, confidence: id ? 0.9 : 0, rule_id: null, alternatives: [] };
        }),
      };
    }
    if (url === "/api/imports/amazon-match") json = { scraped_orders: 3, default_account_id: 3, ...matchResponse };
    if (url === "/api/imports/wholefoods/match") json = { matches: wfMatches, unmatched_orders: 0, incomplete_orders: 0 };
    if (url === "/api/imports/wholefoods/propose") {
      json = {
        parts: [{ categoryId: GROCERIES, amountCents: 3535, subtotalCents: 3535, itemCount: 2 }],
        itemsCents: 3535, bagFeeCents: 0, taxCents: 0, taxSpread: "none", unknown_tax_category_ids: [],
      };
    }
    return { ok: true, status: 200, statusText: "OK", json: async () => json };
  }));
}

const SCRAPED = [
  { amazon_order_id: "113-1", order_date: "2026-11-20", amount_usd: 19.99, items: ["USB cable"] },
  { amazon_order_id: WF_ORDER.order_id, order_date: "2026-10-24", amount_usd: 35.35, items: [], whole_foods: true, wholefoods_text: "Purchased on …" },
];

function setBridge(transactions: typeof TRANSACTIONS | { readable: false; lines: []; orders: []; page_loads: number } | null = TRANSACTIONS) {
  const scrapeAmazon = vi.fn().mockResolvedValue(SCRAPED);
  const scrapeAmazonWithTransactions = vi.fn().mockResolvedValue({ orders: SCRAPED, transactions });
  (window as unknown as { balanceDesktop?: unknown }).balanceDesktop = { scrapeAmazon, scrapeAmazonWithTransactions };
  return { scrapeAmazon, scrapeAmazonWithTransactions };
}

const callsTo = (url: string, method = "POST") => calls.filter(c => c.url === url && c.method === method);

async function openReview() {
  const onUpdated = vi.fn();
  render(<MemoryRouter><AmazonImportBanner onUpdated={onUpdated} categories={CATEGORIES} /></MemoryRouter>);
  await userEvent.click(await screen.findByRole("button", { name: "Match now" }));
  const dialog = await screen.findByRole("dialog");
  await within(dialog).findByText(/matched · compared with/);
  return { dialog, onUpdated };
}

beforeEach(() => {
  calls = [];
  candidates = [PRIME, SHIP1, OTHER];
  matchResponse = { matches: MATCHES, transactions_checked: true };
  wfMatches = [];
  stubFetch();
});

afterEach(() => {
  delete (window as unknown as { balanceDesktop?: unknown }).balanceDesktop;
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("Transactions page matches in the Amazon review", () => {
  it("scrapes once with the fallback and sends what the page read along with the orders", async () => {
    const { scrapeAmazon, scrapeAmazonWithTransactions } = setBridge();
    await openReview();
    expect(scrapeAmazon).not.toHaveBeenCalled();
    expect(scrapeAmazonWithTransactions).toHaveBeenCalledOnce();
    expect(scrapeAmazonWithTransactions.mock.calls[0][0].targets).toEqual([
      { date: "2026-11-29", amount_usd: 4.99, whole_foods: false },
      { date: "2026-11-27", amount_usd: 7.29, whole_foods: false },
      { date: "2026-11-26", amount_usd: 158.67, whole_foods: false },
    ]);
    const body = callsTo("/api/imports/amazon-match")[0].body;
    expect(body.orders).toEqual([SCRAPED[0]]);
    expect(body.transactions).toEqual({ readable: true, lines: TRANSACTIONS.lines, orders: TRANSACTIONS.orders });
  });

  it("shows fallback matches like order matches and says where an unmatched charge was looked for", async () => {
    setBridge();
    const { dialog } = await openReview();
    expect(within(dialog).getByText("2 of 3 charges matched · compared with 4 orders")).toBeInTheDocument();
    // A digital charge: its merchant text, no items to expand.
    expect(within(dialog).getByText("Prime Video ad-free")).toBeInTheDocument();
    // A shipment of a split order: its own items, expandable.
    await userEvent.click(within(dialog).getByRole("button", { name: "Kids Rash Guard" }));
    expect(within(dialog).getAllByText("Kids Rash Guard")).toHaveLength(2);
    expect(within(dialog).getByText("no Amazon order found, and not found on your Transactions page either")).toBeInTheDocument();
    expect(await within(dialog).findByRole("combobox", { name: "Category for $4.99 charge from Nov 29" })).toHaveTextContent("Shopping");
  });

  it("saves fallback matches through the normal update", async () => {
    setBridge();
    const { dialog, onUpdated } = await openReview();
    await waitFor(() => expect(callsTo("/api/transactions/suggest-categories")).toHaveLength(1));
    await userEvent.click(within(dialog).getByRole("button", { name: "Update 2 charges" }));
    await waitFor(() => expect(onUpdated).toHaveBeenCalledOnce());
    const patches = calls.filter(c => c.method === "PATCH");
    expect(patches.map(p => [p.url, p.body.description, p.body.category_id, p.body.needs_review])).toEqual([
      ["/api/transactions/41", "Prime Video ad-free", SHOPPING, false],
      ["/api/transactions/42", "Kids Rash Guard", SHOPPING, false],
    ]);
    expect(patches[0].body).toMatchObject({ amount_fx: 4.99, date: "2026-11-29", type: "debit", account_id: 3 });
  });

  it("keeps the usual wording when the order list matched everything and the page was never opened", async () => {
    setBridge(null);
    matchResponse = { matches: MATCHES, transactions_checked: false };
    const { dialog } = await openReview();
    expect(callsTo("/api/imports/amazon-match")[0].body.transactions).toBeUndefined();
    expect(within(dialog).getByText("no Amazon order found")).toBeInTheDocument();
  });

  it("says so when the Transactions page could not be read", async () => {
    setBridge({ readable: false, lines: [], orders: [], page_loads: 1 });
    matchResponse = { matches: [], transactions_checked: false };
    const { dialog } = await openReview();
    expect(within(dialog).getByText(/Transactions page couldn't be read/)).toBeInTheDocument();
    expect(within(dialog).getAllByText("no Amazon order found")).toHaveLength(3);
  });

  it("falls back to the order list alone on an older desktop shell", async () => {
    const scrapeAmazon = vi.fn().mockResolvedValue(SCRAPED);
    (window as unknown as { balanceDesktop?: unknown }).balanceDesktop = { scrapeAmazon };
    matchResponse = { matches: [], transactions_checked: false };
    const { dialog } = await openReview();
    expect(scrapeAmazon).toHaveBeenCalledOnce();
    expect(callsTo("/api/imports/amazon-match")[0].body.transactions).toBeUndefined();
    expect(within(dialog).getAllByText("no Amazon order found")).toHaveLength(3);
  });
});

describe("an Amazon-labelled Whole Foods purchase", () => {
  beforeEach(() => {
    candidates = [PRIME, SHIP1, OTHER, IN_STORE];
    wfMatches = [{ order: WF_ORDER, transaction: IN_STORE }];
  });

  it("is tried against the Whole Foods orders and shows once, as a Whole Foods row", async () => {
    setBridge();
    const { dialog } = await openReview();
    expect(callsTo("/api/imports/wholefoods/match")[0].body).toEqual({
      orders: [{ amazon_order_id: WF_ORDER.order_id, order_date: "2026-10-24", amount_usd: 35.35, text: "Purchased on …" }],
      charge_ids: [OTHER.id, IN_STORE.id],
    });
    const row = await within(dialog).findByTestId(`wholefoods-${IN_STORE.id}`);
    expect(within(row).getByText("Whole Foods order (2 items)")).toBeInTheDocument();
    expect(within(dialog).getAllByRole("checkbox", { name: /\$35\.35 charge/ })).toHaveLength(1);
    expect(within(dialog).getByText("3 of 4 charges matched · compared with 4 orders")).toBeInTheDocument();
    expect(within(dialog).getAllByText("no Amazon order found, and not found on your Transactions page either")).toHaveLength(1);
  });

  it("is saved in one category, named after its items", async () => {
    setBridge();
    const { dialog, onUpdated } = await openReview();
    const row = await within(dialog).findByTestId(`wholefoods-${IN_STORE.id}`);
    await waitFor(() => expect(callsTo("/api/imports/wholefoods/propose")).toHaveLength(1));
    // Only the Whole Foods row: untick the two Amazon matches.
    await userEvent.click(within(dialog).getByRole("checkbox", { name: "Include $4.99 charge from Nov 29" }));
    await userEvent.click(within(dialog).getByRole("checkbox", { name: "Include $7.29 charge from Nov 27" }));
    expect(within(row).getByRole("checkbox")).toBeChecked();
    await userEvent.click(within(dialog).getByRole("button", { name: "Update 1 charge" }));
    await waitFor(() => expect(onUpdated).toHaveBeenCalledOnce());
    const patches = calls.filter(c => c.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0].url).toBe(`/api/transactions/${IN_STORE.id}`);
    expect(patches[0].body).toMatchObject({
      description: "Whole Foods: Organic Bananas and Sourdough Loaf", category_id: GROCERIES, amount_fx: 35.35, needs_review: false,
    });
    expect(patches[0].body.splits).toBeUndefined();
  });
});
