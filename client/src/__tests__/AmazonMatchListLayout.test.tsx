import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import AmazonMatchList, { type AmazonMatchRow } from "@/components/AmazonMatchList";
import WholeFoodsSplitRow from "@/components/WholeFoodsSplitRow";
import type { Category } from "@/components/TransactionForm";
import type { WholeFoodsMatch } from "@/lib/wholeFoods";
import { resizeWindow, restoreWindowWidth, useWindowWidth } from "@/test/windowWidth";

// The Amazon match review by window width: from 1024px each charge is one
// line (checkbox | date | amount | summary | suggestions | picker), below that
// the picker and its suggestions stack under the summary.

const CATEGORIES: Category[] = [
  { id: 1, name: "Shopping", parent_id: null, kind: "expense" },
  { id: 7, name: "Groceries", parent_id: null, kind: "expense" },
];

const ROWS: AmazonMatchRow[] = [
  { id: "11", date: "2026-11-20", amount: 22.22, matched: true, summary: "Echo Dot (+1 more)", items: ["Echo Dot", "Cable"], type: "debit" },
  { id: "12", date: "2026-11-10", amount: 9.99, matched: false, summary: "", items: [], type: "debit" },
];

function renderList() {
  render(
    <AmazonMatchList rows={ROWS} selected={new Set(["11"])} onToggle={vi.fn()} canSelect={(r) => !!r.summary}
      categoryPicker={{ categories: CATEGORIES, value: () => null, onChange: vi.fn(), suggestions: () => [7] }} />,
  );
}

// The first line of a charge: the checkbox, date, amount and summary.
const firstLine = (rowId: string) => screen.getByTestId(`amazon-row-${rowId}`).firstElementChild as HTMLElement;

afterEach(() => restoreWindowWidth());

describe("AmazonMatchList layout", () => {
  it("puts the suggestions and the picker on the charge's line from 1024px", async () => {
    useWindowWidth(1440);
    renderList();
    const line = firstLine("11");
    expect(within(line).getByText("Echo Dot (+1 more)")).toBeInTheDocument();
    expect(within(line).getByRole("combobox", { name: /Category for \$22\.22/ })).toBeInTheDocument();
    expect(within(line).getByLabelText("Suggested categories")).toHaveTextContent("Groceries");
    // An unmatched charge stays one line, without a picker.
    expect(within(firstLine("12")).getByText("no Amazon order found")).toBeInTheDocument();
    expect(within(screen.getByTestId("amazon-row-12")).queryByRole("combobox")).toBeNull();
    // The summary still expands to the item list.
    await userEvent.click(within(line).getByRole("button", { name: /Echo Dot/ }));
    expect(screen.getByText("Cable")).toBeInTheDocument();
  });

  it("stacks the picker and suggestions under the summary below 1024px", () => {
    useWindowWidth(900);
    renderList();
    const row = screen.getByTestId("amazon-row-11");
    expect(within(firstLine("11")).queryByRole("combobox")).toBeNull();
    expect(within(row).getByRole("combobox", { name: /Category for \$22\.22/ })).toBeInTheDocument();
    expect(within(row).getByLabelText("Suggested categories")).toHaveTextContent("Groceries");
  });

  it("switches layout when the window is resized", () => {
    useWindowWidth(1440);
    renderList();
    expect(within(firstLine("11")).getByRole("combobox")).toBeInTheDocument();
    act(() => resizeWindow(1000));
    expect(within(firstLine("11")).queryByRole("combobox")).toBeNull();
    act(() => resizeWindow(1024));
    expect(within(firstLine("11")).getByRole("combobox")).toBeInTheDocument();
  });
});

describe("WholeFoodsSplitRow layout", () => {
  const match: WholeFoodsMatch = {
    order: {
      order_id: "113-1", order_date: "2026-11-25", total_cents: 1489, bag_count: 0,
      items: [
        { title: "Organic Heirloom Tomatoes", priceCents: 1000, quantity: 1, unit: "lb", promoCents: 0 },
        { title: "Scrub Daddy Sponge", priceCents: 489, quantity: 1, unit: "each", promoCents: 0 },
      ],
    },
    transaction: { id: 31, account_id: 4, category_id: null, date: "2026-11-26", description: "Whole Foods", amount_fx: 14.89, exchange_rate: 1, type: "debit", exclude_from_reports: false },
  };
  const proposal = { parts: [{ categoryId: 7, amountCents: 1489, subtotalCents: 1489, itemCount: 2 }], itemsCents: 1489, bagFeeCents: 0, taxCents: 0, taxSpread: "none" as const, unknown_tax_category_ids: [] };

  function renderRow(category: number | null = 7, itemCategories: (number | null)[] = [7, 7]) {
    render(<WholeFoodsSplitRow match={match} categories={CATEGORIES} category={category} onCategory={vi.fn()} suggestions={[7, 1]}
      itemCategories={itemCategories} proposal={proposal} selected onToggle={vi.fn()} onItemCategory={vi.fn()} />);
    return screen.getByTestId("wholefoods-31");
  }

  it("keeps the order on one line with its picker in the pickers' column, and each item on one line from 1024px", async () => {
    useWindowWidth(1440);
    const row = renderRow();
    const line = row.firstElementChild as HTMLElement;
    expect(within(line).getByText("Whole Foods order (2 items)")).toBeInTheDocument();
    expect(within(line).getByText("One category: Groceries")).toBeInTheDocument();
    const picker = within(line).getByRole("combobox", { name: "Category for $14.89 charge from Nov 26" });
    expect(picker).toHaveTextContent("Groceries");
    expect(picker.className).toContain("xl:w-64");
    // The items stay closed until asked for.
    expect(within(row).queryByRole("list", { name: "Items" })).toBeNull();
    const toggle = within(line).getByRole("button", { name: "Split by item" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const items = within(within(row).getByRole("list", { name: "Items" })).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    for (const li of items) expect(li.className).not.toMatch(/flex-wrap/);
    expect(within(items[0]).getByRole("combobox", { name: "Category for Organic Heirloom Tomatoes" })).toBeInTheDocument();
  });

  it("offers suggestion chips on the order's line while it has no category", () => {
    useWindowWidth(1440);
    const row = renderRow(null, [null, null]);
    const line = row.firstElementChild as HTMLElement;
    expect(within(line).getByLabelText("Suggested categories")).toHaveTextContent("GroceriesShopping");
    expect(within(line).queryByText(/One category/)).toBeNull();
  });

  it("says how many categories a split order has", () => {
    useWindowWidth(1440);
    const row = renderRow(7, [1, 7]);
    expect(within(row.firstElementChild as HTMLElement).getByText("Split into 2 categories")).toBeInTheDocument();
  });

  it("puts the picker and the split toggle under the order below 1024px", () => {
    useWindowWidth(900);
    const row = renderRow();
    const line = row.firstElementChild as HTMLElement;
    expect(within(line).queryByRole("combobox")).toBeNull();
    expect(within(line).queryByRole("button", { name: "Split by item" })).toBeNull();
    expect(within(row).getByRole("combobox", { name: "Category for $14.89 charge from Nov 26" })).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "Split by item" })).toBeInTheDocument();
    expect(within(row).getByText("One category: Groceries")).toBeInTheDocument();
  });
});
