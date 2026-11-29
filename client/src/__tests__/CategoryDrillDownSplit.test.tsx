import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import CategoryDrillDown from "@/components/CategoryDrillDown";

afterEach(() => vi.unstubAllGlobals());

describe("CategoryDrillDown — split transactions", () => {
  it("marks a split part and shows the part's amount, counting the transaction once", async () => {
    const rows = [
      { id: 7, date: "2026-11-20", description: "COSTCO", amount_usd: 60, category_id: 11, account_name: "Visa", split: true },
      { id: 7, date: "2026-11-20", description: "COSTCO", amount_usd: 15, category_id: 12, account_name: "Visa", split: true },
      { id: 6, date: "2026-11-19", description: "Market", amount_usd: 20, category_id: 11, account_name: "Visa", split: false },
    ];
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => rows })) as unknown as typeof fetch);
    render(
      <CategoryDrillDown target={{ id: 1, name: "Food" }} onClose={() => {}} start="2026-11" end="2026-11"
        accountIds={new Set()} tagIds={new Set()} rangeLabel="Nov 2026"
        categories={[{ id: 1, name: "Food", parent_id: null }, { id: 11, name: "Groceries", parent_id: 1 }, { id: 12, name: "Snacks", parent_id: 1 }]} />,
    );
    const costco = (await screen.findAllByText("COSTCO")).map((el) => el.closest("li") as HTMLElement);
    expect(costco).toHaveLength(2);
    expect(within(costco[0]).getByText("Split")).toBeInTheDocument();
    expect(within(costco[0]).getByText("$60.00")).toBeInTheDocument();
    expect(within(screen.getByText("Market").closest("li") as HTMLElement).queryByText("Split")).not.toBeInTheDocument();
    expect(screen.getByText(/2 transactions/)).toBeInTheDocument();
  });
});
