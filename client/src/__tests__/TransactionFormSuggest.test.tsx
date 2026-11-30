import { describe, it, expect, afterEach, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import TransactionForm, { type Account, type Category } from "@/components/TransactionForm";
import MultiTransactionForm from "@/components/MultiTransactionForm";

const ACCOUNTS: Account[] = [
  { id: 1, name: "Checking", base_currency: "USD", exchange_rate: 1, account_type: "Checking", liquidity_type: "Liquid", is_default: true, is_active: true },
];
const CATEGORIES: Category[] = [
  { id: 10, name: "Groceries", parent_id: null, kind: "expense" },
  { id: 11, name: "Coffee", parent_id: null, kind: "expense" },
  { id: 12, name: "Salary", parent_id: null, kind: "income" },
];

type Suggest = { prediction: { category_id: number | null; source: string | null; confidence: number; rule_id: null }; alternatives: { category_id: number; p: number }[]; rule: null };
const bodies: Record<string, unknown>[] = [];

function stubSuggest(reply: (body: Record<string, unknown>) => Suggest) {
  bodies.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    if (String(input) !== "/api/categorize/suggest") return { ok: true, status: 200, json: async () => [] };
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    return { ok: true, status: 200, json: async () => reply(body) };
  }) as unknown as typeof fetch);
}

afterEach(() => vi.unstubAllGlobals());

function renderForm() {
  const onSave = vi.fn().mockResolvedValue(undefined);
  render(<TransactionForm open onClose={() => {}} onSave={onSave} accounts={ACCOUNTS} categories={CATEGORIES} allTags={[]} defaultAccountId={1} />);
  return { onSave };
}

function type(description: string, amount = "4.75") {
  fireEvent.change(screen.getByLabelText(/amount/i), { target: { value: amount } });
  fireEvent.change(screen.getByLabelText("Description"), { target: { value: description } });
}

const confident = (id: number): Suggest => ({ prediction: { category_id: id, source: "merchant", confidence: 0.97, rule_id: null }, alternatives: [], rule: null });
const unsure: Suggest = {
  prediction: { category_id: null, source: null, confidence: 0.4, rule_id: null },
  alternatives: [{ category_id: 11, p: 0.4 }, { category_id: 12, p: 0.3 }, { category_id: 10, p: 0.2 }],
  rule: null,
};

describe("TransactionForm — category suggestions", () => {
  it("asks once description and amount are in, and fills in a confident category", async () => {
    stubSuggest(() => confident(11));
    const { onSave } = renderForm();
    type("Blue Bottle");
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ description: "Blue Bottle", amount_cents: 475, type: "debit", account_id: 1 });
    expect(await screen.findByText("Filled in automatically. Pick another to change it.")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: /category/i })).toHaveTextContent("Coffee");

    fireEvent.submit(screen.getByRole("button", { name: /save/i }).closest("form")!);
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).toMatchObject({ category_id: 11 });
  });

  it("offers chips when unsure, never an income category on money out", async () => {
    stubSuggest(() => unsure);
    renderForm();
    type("Corner shop");
    const chips = await screen.findByLabelText("Suggested categories");
    expect(within(chips).getAllByRole("button").map((b) => b.textContent)).toEqual(["Coffee", "Groceries"]);
    fireEvent.click(within(chips).getByRole("button", { name: "Groceries" }));
    expect(screen.getByRole("combobox", { name: /category/i })).toHaveTextContent("Groceries");
    expect(screen.queryByLabelText("Suggested categories")).not.toBeInTheDocument();
  });

  it("never overwrites a category the person chose", async () => {
    stubSuggest(() => confident(11));
    renderForm();
    fireEvent.click(screen.getAllByRole("button", { name: /Groceries/ })[0]);
    type("Blue Bottle");
    await new Promise((r) => setTimeout(r, 600));
    expect(bodies).toHaveLength(0);
    expect(screen.getByRole("combobox", { name: /category/i })).toHaveTextContent("Groceries");
  });
});

describe("CSV import review — suggestion chips", () => {
  it("rows without a confident category show the engine's guesses; one click sets it", async () => {
    render(
      <MultiTransactionForm open onClose={() => {}} onSave={vi.fn()} accounts={ACCOUNTS} categories={CATEGORIES} allTags={[]}
        initialRows={[
          { date: "2026-11-20", amount: "4.75", description: "Corner shop", type: "debit", account_id: "1", category_id: null, suggested_category_ids: [11, 10] },
          { date: "2026-11-20", amount: "9", description: "Blue Bottle", type: "debit", account_id: "1", category_id: 11, suggested_category_ids: [] },
        ]} />,
    );
    const chips = await screen.findAllByLabelText("Suggested categories");
    expect(chips).toHaveLength(1);
    fireEvent.click(within(chips[0]).getByRole("button", { name: "Groceries" }));
    const cells = screen.getAllByRole("combobox", { name: "Transaction category" });
    expect(cells[0]).toHaveTextContent("Groceries");
    expect(cells[1]).toHaveTextContent("Coffee");
    expect(screen.queryByLabelText("Suggested categories")).not.toBeInTheDocument();
  });
});
