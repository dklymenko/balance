import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import AmazonImportBanner, { type AmazonCandidate } from "@/components/AmazonImportMatch";
import type { Category } from "@/components/TransactionForm";

// Whole Foods orders in the Amazon match review: one batch with the Amazon
// charges, split rows with per-item categories, prefilled parts, the
// one-time sales tax question, and the PATCH { splits } that saves it.

const FOOD = 20;
const GROCERIES = 7;
const CATEGORIES: Category[] = [
  { id: FOOD, name: "Food", parent_id: null, kind: "expense" },
  { id: GROCERIES, name: "Groceries", parent_id: null, kind: "expense" },
  { id: 9, name: "Salary", parent_id: null, kind: "income" },
];

const AMAZON: AmazonCandidate = { id: 11, account_id: 3, category_id: null, date: "2026-11-20", description: "AMAZON MKTPL*2K4LN", amount_fx: 22.22, exchange_rate: 1, type: "debit", exclude_from_reports: false };
const WF: AmazonCandidate = { id: 31, account_id: 4, category_id: null, date: "2026-11-26", description: "Whole Foods", amount_fx: 18.43, exchange_rate: 1, type: "debit", exclude_from_reports: false };
const ITEMS = [
  { title: "Organic Heirloom Tomatoes", priceCents: 1000, quantity: 1.67, unit: "lb", promoCents: 0 },
  { title: "Scrub Daddy Sponge", priceCents: 489, quantity: 1, unit: "each", promoCents: 0 },
  { title: "Seventh Generation Dish Soap", priceCents: 284, quantity: 1, unit: "each", promoCents: 190 },
];
const ORDER = { order_id: "113-2286523-7450608", order_date: "2026-11-25", total_cents: 1843, items: ITEMS, bag_count: 2 };

type Call = { url: string; method: string; body: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
let calls: Call[];
let candidatesBody: { account_id: number | null; candidates: AmazonCandidate[]; wholefoods: AmazonCandidate[] };
let taxKnown: Record<number, boolean>;

// A stand-in for the server's proposal: parts by category, extras on the
// first part; unknown = categories with no stored tax answer.
function propose(body: { items: { price_cents: number; category_id: number | null }[]; total_cents: number }) {
  const groups = new Map<number | null, { subtotal: number; count: number }>();
  for (const it of body.items) {
    const g = groups.get(it.category_id) ?? { subtotal: 0, count: 0 };
    g.subtotal += it.price_cents; g.count += 1;
    groups.set(it.category_id, g);
  }
  const parts = [...groups].map(([categoryId, g]) => ({ categoryId, amountCents: g.subtotal, subtotalCents: g.subtotal, itemCount: g.count }));
  parts[0].amountCents += body.total_cents - parts.reduce((a, p) => a + p.subtotalCents, 0);
  return {
    parts, itemsCents: 1773, bagFeeCents: 20, taxCents: 50, taxSpread: "taxed",
    unknown_tax_category_ids: [...groups.keys()].filter((id): id is number => id !== null && !(id in taxKnown)),
  };
}

function stubFetch() {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: String(url), method, body });
    let json: unknown = { ok: true };
    if (url === "/api/imports/amazon-candidates") json = candidatesBody;
    if (url === "/api/transactions/suggest-categories") {
      json = {
        predictions: body.rows.map((r: { description: string }) => {
          const id = /scrub|soap/i.test(r.description) ? GROCERIES : /tomato/i.test(r.description) ? FOOD : null;
          return { category_id: id, source: id ? "model" : null, confidence: id ? 0.9 : 0, rule_id: null, alternatives: [] };
        }),
      };
    }
    if (url === "/api/imports/amazon-match") json = { matches: [], matched_count: 0, scraped_orders: 1, default_account_id: 3 };
    if (url === "/api/imports/wholefoods/match") json = { matches: [{ order: ORDER, transaction: WF }], unmatched_orders: 0, incomplete_orders: 0 };
    if (url === "/api/imports/wholefoods/propose") json = propose(body);
    if (url === "/api/imports/wholefoods/tax") { taxKnown = { ...taxKnown, ...body.taxed }; json = { taxed: taxKnown }; }
    return { ok: true, status: 200, statusText: "OK", json: async () => json };
  }));
}

const SCRAPED = [
  { amazon_order_id: "111-1", order_date: "2026-11-19", amount_usd: 22.22, items: ["Echo Dot"] },
  { amazon_order_id: ORDER.order_id, order_date: "2026-11-25", amount_usd: 18.43, items: [], whole_foods: true, wholefoods_text: "Purchased on …" },
];

function setBridge() {
  const scrapeAmazon = vi.fn().mockResolvedValue(SCRAPED);
  (window as unknown as { balanceDesktop?: unknown }).balanceDesktop = { scrapeAmazon };
  return scrapeAmazon;
}

const callsTo = (url: string, method = "POST") => calls.filter(c => c.url === url && c.method === method);

beforeEach(() => {
  calls = [];
  taxKnown = {};
  candidatesBody = { account_id: 3, candidates: [AMAZON], wholefoods: [WF] };
  stubFetch();
});

afterEach(() => {
  delete (window as unknown as { balanceDesktop?: unknown }).balanceDesktop;
  vi.unstubAllGlobals();
});

async function openReview() {
  const scrape = setBridge();
  const onUpdated = vi.fn();
  render(<MemoryRouter><AmazonImportBanner onUpdated={onUpdated} categories={CATEGORIES} /></MemoryRouter>);
  await userEvent.click(await screen.findByRole("button", { name: "Match now" }));
  const dialog = await screen.findByRole("dialog");
  const row = await within(dialog).findByTestId("wholefoods-31");
  return { scrape, onUpdated, dialog, row };
}

describe("Whole Foods orders in the Amazon match review", () => {
  it("counts Whole Foods charges in the banner, on any account", async () => {
    setBridge();
    render(<MemoryRouter><AmazonImportBanner onUpdated={vi.fn()} categories={CATEGORIES} /></MemoryRouter>);
    expect(await screen.findByText("1 Amazon charge and 1 Whole Foods charge can be matched to your orders")).toBeInTheDocument();
  });

  it("offers Match now for Whole Foods even before an Amazon account is chosen", async () => {
    candidatesBody = { account_id: null, candidates: [AMAZON], wholefoods: [WF] };
    const scrape = setBridge();
    render(<MemoryRouter><AmazonImportBanner onUpdated={vi.fn()} categories={CATEGORIES} /></MemoryRouter>);
    expect(await screen.findByRole("link", { name: "Choose Amazon account" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Match now" }));
    await screen.findByTestId("wholefoods-31");
    expect(scrape).toHaveBeenCalledWith({
      oldestIso: "2026-08-28", newestIso: "2026-11-26",
      targets: [{ date: "2026-11-26", amount_usd: 18.43, whole_foods: true }],
    });
    expect(callsTo("/api/imports/amazon-match")).toHaveLength(0);
  });

  it("scrapes once, sends Whole Foods orders apart, and prefills the parts from item categories", async () => {
    const { scrape, row } = await openReview();
    expect(scrape).toHaveBeenCalledOnce();
    expect(callsTo("/api/imports/amazon-match")[0].body.orders).toEqual([SCRAPED[0]]);
    // The Amazon charge no order matched is tried as a Whole Foods charge too.
    expect(callsTo("/api/imports/wholefoods/match")[0].body).toEqual({
      orders: [{ amazon_order_id: ORDER.order_id, order_date: "2026-11-25", amount_usd: 18.43, text: "Purchased on …" }],
      charge_ids: [AMAZON.id],
    });
    expect(within(row).getByText("Split Whole Foods order (3 items)")).toBeInTheDocument();
    expect(await within(row).findByRole("button", { name: /Split into 2 parts/ })).toBeInTheDocument();
    expect(callsTo("/api/imports/wholefoods/propose")[0].body).toEqual({
      items: [
        { title: ITEMS[0].title, price_cents: 1000, category_id: FOOD },
        { title: ITEMS[1].title, price_cents: 489, category_id: GROCERIES },
        { title: ITEMS[2].title, price_cents: 284, category_id: GROCERIES },
      ],
      bag_count: 2, total_cents: 1843,
    });

    await userEvent.click(within(row).getByRole("button", { name: /Split into 2 parts/ }));
    const parts = within(row).getByRole("list", { name: "Parts" });
    expect(parts).toHaveTextContent("Food (1 item)$10.70");
    expect(parts).toHaveTextContent("Groceries (2 items)$7.73");
    expect(within(row).getByRole("combobox", { name: "Category for Scrub Daddy Sponge" })).toHaveTextContent("Groceries");
  });

  it("regroups the parts when an item's category changes", async () => {
    const { row } = await openReview();
    await userEvent.click(await within(row).findByRole("button", { name: /Split into 2 parts/ }));
    await userEvent.click(within(row).getByRole("combobox", { name: "Category for Scrub Daddy Sponge" }));
    await userEvent.click(await screen.findByRole("option", { name: "Food" }));
    await waitFor(() => expect(within(row).getByRole("list", { name: "Parts" })).toHaveTextContent("Food (2 items)$15.59"));
    expect(callsTo("/api/imports/wholefoods/propose").at(-1)!.body.items.map((i: { category_id: number }) => i.category_id))
      .toEqual([FOOD, FOOD, GROCERIES]);
  });

  it("asks once which categories are taxed, remembers the answer and re-proposes", async () => {
    const { dialog } = await openReview();
    const question = await within(dialog).findByRole("group", { name: "Which of these are taxed at the store?" });
    expect(question).toHaveTextContent("Usually non-food items and prepared food");
    await userEvent.click(within(question).getByRole("checkbox", { name: "Groceries" }));
    const proposals = callsTo("/api/imports/wholefoods/propose").length;
    await userEvent.click(within(question).getByRole("button", { name: "Save tax settings" }));
    await waitFor(() => expect(within(dialog).queryByRole("group", { name: /taxed at the store/ })).toBeNull());
    expect(callsTo("/api/imports/wholefoods/tax", "PUT")[0].body).toEqual({ taxed: { [FOOD]: false, [GROCERIES]: true } });
    expect(callsTo("/api/imports/wholefoods/propose").length).toBe(proposals + 1);
  });

  it("does not ask again once every category has an answer", async () => {
    taxKnown = { [FOOD]: false, [GROCERIES]: true };
    const { dialog, row } = await openReview();
    await within(row).findByRole("button", { name: /Split into 2 parts/ });
    expect(within(dialog).queryByRole("group", { name: /taxed at the store/ })).toBeNull();
  });

  it("saves every confirmed row at once: the split through PATCH { splits }, reviewed", async () => {
    const { dialog, row, onUpdated } = await openReview();
    await within(row).findByRole("button", { name: /Split into 2 parts/ });
    await userEvent.click(within(dialog).getByRole("button", { name: "Update 1 charge" }));
    await waitFor(() => expect(onUpdated).toHaveBeenCalledOnce());
    const patches = calls.filter(c => c.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0].url).toBe("/api/transactions/31");
    expect(patches[0].body).toEqual({
      account_id: 4, date: "2026-11-26", description: "Whole Foods", amount_fx: 18.43, exchange_rate: 1, type: "debit",
      exclude_from_reports: false, needs_review: false, category_id: null,
      splits: [{ category_id: FOOD, amount: 10.7 }, { category_id: GROCERIES, amount: 7.73 }],
    });
    expect(callsTo("/api/imports/wholefoods/done")[0].body).toEqual({ order_ids: [ORDER.order_id] });
    // The confirmed split is remembered; the unmatched Amazon charge stays eligible.
    expect(callsTo("/api/imports/amazon-candidates/tried")[0].body).toEqual({ ids: [31] });
  });

  it("will not save while an item has no category", async () => {
    const { dialog, row } = await openReview();
    await userEvent.click(await within(row).findByRole("button", { name: /Split into 2 parts/ }));
    await userEvent.click(within(row).getByRole("combobox", { name: "Category for Organic Heirloom Tomatoes" }));
    await userEvent.click(await screen.findByRole("option", { name: /No category|None|Uncategorized/i }));
    await within(dialog).findByText("Choose a category for every Whole Foods item before saving.");
    expect(within(dialog).getByRole("button", { name: "Update 1 charge" })).toBeDisabled();
    await userEvent.click(within(row).getByRole("checkbox"));
    expect(within(dialog).queryByText("Choose a category for every Whole Foods item before saving.")).toBeNull();
  });
});
