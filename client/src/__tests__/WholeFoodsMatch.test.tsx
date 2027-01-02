import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import AmazonImportBanner, { type AmazonCandidate } from "@/components/AmazonImportMatch";
import type { Category } from "@/components/TransactionForm";

// Whole Foods orders in the Amazon match review: one batch with the Amazon
// charges, one category per order by default (saved without a split, named
// after its items), per-item categories behind "Split by item", the parts of
// a split, the one-time sales tax question, and the PATCH { splits } that
// saves a split.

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
let wfTransaction: AmazonCandidate;
// The categorizer's answer per item title: a confident category, or none
// with alternatives.
let predict: (description: string) => { category_id: number | null; alternatives: { category_id: number; p: number }[] };
const byItem = (description: string) => {
  const id = /scrub|soap/i.test(description) ? GROCERIES : /tomato/i.test(description) ? FOOD : null;
  return { category_id: id, alternatives: [] };
};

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
          const { category_id: id, alternatives } = predict(r.description);
          return { category_id: id, source: id ? "model" : null, confidence: id ? 0.9 : 0, rule_id: null, alternatives };
        }),
      };
    }
    if (url === "/api/imports/amazon-match") json = { matches: [], matched_count: 0, scraped_orders: 1, default_account_id: 3 };
    if (url === "/api/imports/wholefoods/match") json = { matches: [{ order: ORDER, transaction: wfTransaction }], unmatched_orders: 0, incomplete_orders: 0 };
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
  predict = byItem;
  wfTransaction = WF;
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

  it("scrapes once, sends Whole Foods orders apart, and gives the order the category its items agree on", async () => {
    const { scrape, row } = await openReview();
    expect(scrape).toHaveBeenCalledOnce();
    expect(callsTo("/api/imports/amazon-match")[0].body.orders).toEqual([SCRAPED[0]]);
    // The Amazon charge no order matched is tried as a Whole Foods charge too.
    expect(callsTo("/api/imports/wholefoods/match")[0].body).toEqual({
      orders: [{ amazon_order_id: ORDER.order_id, order_date: "2026-11-25", amount_usd: 18.43, text: "Purchased on …" }],
      charge_ids: [AMAZON.id],
    });
    expect(within(row).getByText("Whole Foods order (3 items)")).toBeInTheDocument();
    // Tomatoes ($10.00 of $17.73) are Food: more than half the order by amount.
    expect(within(row).getByRole("combobox", { name: "Category for $18.43 charge from Nov 26" })).toHaveTextContent("Food");
    expect(within(row).getByText("One category: Food")).toBeInTheDocument();
    expect(within(row).queryByLabelText("Suggested categories")).toBeNull();
    await waitFor(() => expect(callsTo("/api/imports/wholefoods/propose")).toHaveLength(1));
    expect(callsTo("/api/imports/wholefoods/propose")[0].body).toEqual({
      items: ITEMS.map(it => ({ title: it.title, price_cents: it.priceCents, category_id: FOOD })),
      bag_count: 2, total_cents: 1843,
    });
  });

  it("keeps the items collapsed behind Split by item, each set to the order's category", async () => {
    const { row } = await openReview();
    const toggle = within(row).getByRole("button", { name: "Split by item" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(within(row).queryByRole("list", { name: "Items" })).toBeNull();
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    for (const it of ITEMS) {
      expect(within(row).getByRole("combobox", { name: `Category for ${it.title}` })).toHaveTextContent("Food");
    }
    await waitFor(() => expect(within(row).getByRole("list", { name: "Parts" })).toHaveTextContent("Food (3 items)$18.43"));
  });

  it("falls back to the charge's own category when the items don't agree", async () => {
    candidatesBody = { account_id: 3, candidates: [AMAZON], wholefoods: [{ ...WF, category_id: GROCERIES }] };
    wfTransaction = { ...WF, category_id: GROCERIES };
    predict = () => ({ category_id: null, alternatives: [] });
    const { row } = await openReview();
    expect(within(row).getByRole("combobox", { name: "Category for $18.43 charge from Nov 26" })).toHaveTextContent("Groceries");
  });

  it("won't save until the order has a category, then one pick sets every item and saves it without a split", async () => {
    predict = (d) => ({ category_id: null, alternatives: /tomato/i.test(d) ? [{ category_id: FOOD, p: 0.4 }] : [{ category_id: GROCERIES, p: 0.3 }] });
    const { dialog, row, onUpdated } = await openReview();
    const picker = within(row).getByRole("combobox", { name: "Category for $18.43 charge from Nov 26" });
    expect(picker).toHaveTextContent("Category…");
    // Chips from the items' guesses, by amount: Food $10.00 × 0.4, Groceries $7.73 × 0.3.
    expect(within(row).getByLabelText("Suggested categories")).toHaveTextContent("FoodGroceries");
    expect(within(dialog).getByText("Choose a category for each Whole Foods order before saving.")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Update 1 charge" })).toBeDisabled();

    await userEvent.click(picker);
    await userEvent.click(await screen.findByRole("option", { name: "Groceries" }));
    expect(within(row).getByText("One category: Groceries")).toBeInTheDocument();
    expect(within(dialog).queryByText("Choose a category for each Whole Foods order before saving.")).toBeNull();
    await waitFor(() => expect(callsTo("/api/imports/wholefoods/propose").at(-1)!.body.items
      .map((i: { category_id: number }) => i.category_id)).toEqual([GROCERIES, GROCERIES, GROCERIES]));
    // One category takes the whole charge: no tax question.
    expect(within(dialog).queryByRole("group", { name: /taxed at the store/ })).toBeNull();

    await userEvent.click(within(dialog).getByRole("button", { name: "Update 1 charge" }));
    await waitFor(() => expect(onUpdated).toHaveBeenCalledOnce());
    const patches = calls.filter(c => c.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0].url).toBe("/api/transactions/31");
    expect(patches[0].body).toEqual({
      account_id: 4, category_id: GROCERIES, date: "2026-11-26",
      description: "Whole Foods: Organic Heirloom Tomatoes, Scrub Daddy Sponge and 1 more",
      amount_fx: 18.43, exchange_rate: 1, type: "debit", exclude_from_reports: false, needs_review: false, amazon_match_confirmed: true,
    });
    expect(callsTo("/api/imports/wholefoods/done")[0].body).toEqual({ order_ids: [ORDER.order_id] });
    // The confirmed charge is remembered; the unmatched Amazon charge stays eligible.
    expect(callsTo("/api/imports/amazon-candidates/tried")).toHaveLength(0);
  });

  it("splits the order when one item gets its own category, and saves the split through PATCH { splits }", async () => {
    taxKnown = { [FOOD]: false, [GROCERIES]: true };
    const { dialog, row, onUpdated } = await openReview();
    await userEvent.click(within(row).getByRole("button", { name: "Split by item" }));
    await userEvent.click(within(row).getByRole("combobox", { name: "Category for Scrub Daddy Sponge" }));
    await userEvent.click(await screen.findByRole("option", { name: "Groceries" }));
    expect(within(row).getByText("Split into 2 categories")).toBeInTheDocument();
    // The order's own choice stays for the other items.
    expect(within(row).getByRole("combobox", { name: "Category for $18.43 charge from Nov 26" })).toHaveTextContent("Food");
    const parts = within(row).getByRole("list", { name: "Parts" });
    await waitFor(() => expect(parts).toHaveTextContent("Food (2 items)$13.54"));
    expect(parts).toHaveTextContent("Groceries (1 item)$4.89");
    expect(callsTo("/api/imports/wholefoods/propose").at(-1)!.body.items.map((i: { category_id: number }) => i.category_id))
      .toEqual([FOOD, GROCERIES, FOOD]);

    await userEvent.click(within(dialog).getByRole("button", { name: "Update 1 charge" }));
    await waitFor(() => expect(onUpdated).toHaveBeenCalledOnce());
    const patches = calls.filter(c => c.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0].body).toEqual({
      account_id: 4, date: "2026-11-26", description: "Whole Foods", amount_fx: 18.43, exchange_rate: 1, type: "debit",
      exclude_from_reports: false, needs_review: false, category_id: null, amazon_match_confirmed: true,
      splits: [{ category_id: FOOD, amount: 13.54 }, { category_id: GROCERIES, amount: 4.89 }],
    });
    expect(callsTo("/api/imports/wholefoods/done")[0].body).toEqual({ order_ids: [ORDER.order_id] });
    expect(callsTo("/api/imports/amazon-candidates/tried")).toHaveLength(0);
  });

  it("asks once which categories of a split are taxed, remembers the answer and re-proposes", async () => {
    const { dialog, row } = await openReview();
    await userEvent.click(within(row).getByRole("button", { name: "Split by item" }));
    await userEvent.click(within(row).getByRole("combobox", { name: "Category for Scrub Daddy Sponge" }));
    await userEvent.click(await screen.findByRole("option", { name: "Groceries" }));
    const question = await within(dialog).findByRole("group", { name: "Which of these are taxed at the store?" });
    expect(question).toHaveTextContent("Usually non-food items and prepared food");
    await userEvent.click(within(question).getByRole("checkbox", { name: "Groceries" }));
    const proposals = callsTo("/api/imports/wholefoods/propose").length;
    await userEvent.click(within(question).getByRole("button", { name: "Save tax settings" }));
    await waitFor(() => expect(within(dialog).queryByRole("group", { name: /taxed at the store/ })).toBeNull());
    expect(callsTo("/api/imports/wholefoods/tax", "PUT")[0].body).toEqual({ taxed: { [FOOD]: false, [GROCERIES]: true } });
    expect(callsTo("/api/imports/wholefoods/propose").length).toBe(proposals + 1);
  });

  it("will not save a split while a part has no category; the order's category puts it back in one", async () => {
    const { dialog, row } = await openReview();
    await userEvent.click(within(row).getByRole("button", { name: "Split by item" }));
    await userEvent.click(within(row).getByRole("combobox", { name: "Category for Organic Heirloom Tomatoes" }));
    await userEvent.click(await screen.findByRole("option", { name: "None" }));
    await within(dialog).findByText("Choose a category for each Whole Foods order before saving.");
    expect(within(dialog).getByRole("button", { name: "Update 1 charge" })).toBeDisabled();
    await userEvent.click(within(row).getByRole("checkbox"));
    expect(within(dialog).queryByText("Choose a category for each Whole Foods order before saving.")).toBeNull();
    await userEvent.click(within(row).getByRole("checkbox"));

    await userEvent.click(within(row).getByRole("combobox", { name: "Category for $18.43 charge from Nov 26" }));
    await userEvent.click(await screen.findByRole("option", { name: "Groceries" }));
    expect(within(row).getByText("One category: Groceries")).toBeInTheDocument();
    expect(within(row).getByRole("combobox", { name: "Category for Organic Heirloom Tomatoes" })).toHaveTextContent("Groceries");
    expect(within(dialog).getByRole("button", { name: "Update 1 charge" })).toBeEnabled();
  });
});
