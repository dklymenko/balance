import { type ComponentProps } from "react";
import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import SplitDialog, { type SplitTarget } from "@/components/SplitDialog";
import type { Category } from "@/components/TransactionForm";
import { canSaveSplit, initialDraft, largestPartCategory, remainingCents } from "@/lib/splits";

const CATEGORIES: Category[] = [
  { id: 1, name: "Groceries", parent_id: null, kind: "expense" },
  { id: 2, name: "Household", parent_id: null, kind: "expense" },
  { id: 3, name: "Kids", parent_id: null, kind: "expense" },
  { id: 4, name: "Clothes", parent_id: 3, kind: "expense" },
  { id: 9, name: "Salary", parent_id: null, kind: "income" },
];

const TX: SplitTarget = {
  date: "2026-11-20", description: "COSTCO WHOLESALE", amount_fx: 100, type: "debit",
  currency: "USD", account_name: "Visa", category_id: 1,
};

function renderDialog(props: Partial<ComponentProps<typeof SplitDialog>> = {}) {
  const onSave = vi.fn().mockResolvedValue(undefined);
  const onUnsplit = vi.fn().mockResolvedValue(undefined);
  render(<SplitDialog open onClose={() => {}} tx={TX} categories={CATEGORIES} onSave={onSave} onUnsplit={onUnsplit} {...props} />);
  return { onSave, onUnsplit, dialog: screen.getByRole("dialog") };
}

const amount = (i: number) => screen.getByLabelText(`Part ${i} amount`) as HTMLInputElement;
const category = (i: number) => screen.getByLabelText(`Part ${i} category`) as HTMLSelectElement;
const saveButton = () => screen.getByRole("button", { name: "Save split" });

describe("split math", () => {
  it("works in exact cents", () => {
    expect(remainingCents(10000, ["33.33", "33.33", "33.34"], "USD")).toBe(0);
    expect(remainingCents(10000, ["0.1", "0.2", ""], "USD")).toBe(9970);
    expect(remainingCents(10000, ["60", "50"], "USD")).toBe(-1000);
    expect(remainingCents(10000, ["40+20", "$40"], "USD")).toBe(0);
  });

  it("allows saving only 2+ categorized positive parts that add up", () => {
    const p = (category_id: number | null, amount: string) => ({ category_id, amount });
    expect(canSaveSplit(10000, [p(1, "100")], "USD")).toBe(false);
    expect(canSaveSplit(10000, [p(1, "60"), p(null, "40")], "USD")).toBe(false);
    expect(canSaveSplit(10000, [p(1, "60"), p(2, "39.99")], "USD")).toBe(false);
    expect(canSaveSplit(10000, [p(1, "100"), p(2, "0")], "USD")).toBe(false);
    expect(canSaveSplit(10000, [p(1, "60"), p(2, "40")], "USD")).toBe(true);
  });

  it("starts from the split, the suggestion (blank amounts) or the current category", () => {
    expect(initialDraft([{ category_id: 1, category_name: "G", amount: 12.5, amount_usd: 12.5 }], [2], 1))
      .toEqual([{ category_id: 1, amount: "12.50" }]);
    expect(initialDraft([], [3, 1, 2], 1)).toEqual([
      { category_id: 3, amount: "" }, { category_id: 1, amount: "" }, { category_id: 2, amount: "" },
    ]);
    expect(initialDraft(undefined, null, 1)).toEqual([{ category_id: 1, amount: "" }, { category_id: null, amount: "" }]);
    expect(largestPartCategory([
      { category_id: 1, category_name: null, amount: 10, amount_usd: 10 },
      { category_id: 2, category_name: null, amount: 30, amount_usd: 30 },
    ])).toBe(2);
  });
});

describe("SplitDialog", () => {
  it("shows the transaction and starts with two parts, the first in its category", () => {
    const { dialog } = renderDialog();
    expect(within(dialog).getByText("COSTCO WHOLESALE")).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Total")).toHaveTextContent("$100.00");
    expect(within(dialog).getByText(/Visa/)).toBeInTheDocument();
    expect(category(1).value).toBe("1");
    expect(category(2).value).toBe("");
    expect(screen.getByRole("status")).toHaveTextContent("Remaining $100.00");
    expect(saveButton()).toBeDisabled();
  });

  it("offers only expense categories on a purchase", () => {
    renderDialog();
    const options = within(category(1)).getAllByRole("option").map((o) => o.textContent);
    expect(options).toContain("Clothes");
    expect(options).not.toContain("Salary");
  });

  it("tracks the remaining amount and enables Save at exactly zero", async () => {
    const { onSave } = renderDialog();
    fireEvent.change(category(2), { target: { value: "2" } });
    fireEvent.change(amount(1), { target: { value: "70" } });
    fireEvent.change(amount(2), { target: { value: "40" } });
    expect(screen.getByRole("status")).toHaveTextContent("Over by $10.00");
    expect(screen.getByRole("status").className).toContain("text-destructive");
    expect(saveButton()).toBeDisabled();

    fireEvent.change(amount(2), { target: { value: "30" } });
    expect(screen.getByRole("status")).toHaveTextContent("Remaining $0.00");
    expect(screen.getByRole("status").className).toContain("text-income");
    expect(saveButton()).toBeEnabled();
    fireEvent.click(saveButton());
    await waitFor(() => expect(onSave).toHaveBeenCalledWith([
      { category_id: 1, amount: 70 }, { category_id: 2, amount: 30 },
    ]));
  });

  it("puts the remaining amount on a part", () => {
    renderDialog();
    fireEvent.change(amount(1), { target: { value: "62.15" } });
    fireEvent.focus(amount(2));
    fireEvent.click(screen.getByRole("button", { name: /put remaining here/i }));
    expect(amount(2).value).toBe("37.85");
    expect(screen.getByRole("status")).toHaveTextContent("Remaining $0.00");
  });

  it("adds a part with Enter on the last amount, and removes parts", () => {
    renderDialog();
    fireEvent.keyDown(amount(2), { key: "Enter" });
    expect(screen.getByLabelText("Part 3 amount")).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Add part" }));
    expect(screen.getAllByLabelText(/Part \d amount/)).toHaveLength(4);
    fireEvent.click(screen.getByRole("button", { name: "Remove part 4" }));
    expect(screen.getAllByLabelText(/Part \d amount/)).toHaveLength(3);
  });

  it("prefills a suggestion's categories, most used first, with blank amounts", () => {
    renderDialog({ suggestion: [2, 1, 4] });
    expect([category(1).value, category(2).value, category(3).value]).toEqual(["2", "1", "4"]);
    expect([amount(1).value, amount(2).value, amount(3).value]).toEqual(["", "", ""]);
    expect(saveButton()).toBeDisabled();
  });

  it("edits an existing split and unsplits to the largest part's category by default", async () => {
    const { onUnsplit } = renderDialog({
      tx: { ...TX, category_id: null, splits: [
        { category_id: 1, category_name: "Groceries", amount: 25, amount_usd: 25 },
        { category_id: 2, category_name: "Household", amount: 75, amount_usd: 75 },
      ] },
    });
    expect(screen.getByRole("heading", { name: "Edit split" })).toBeInTheDocument();
    expect([amount(1).value, amount(2).value]).toEqual(["25.00", "75.00"]);
    expect(saveButton()).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Unsplit" }));
    expect((screen.getByLabelText("Unsplit category") as HTMLSelectElement).value).toBe("2");
    fireEvent.click(screen.getByRole("button", { name: "Unsplit" }));
    await waitFor(() => expect(onUnsplit).toHaveBeenCalledWith(2));
  });

  it("shows the server's error when saving fails", async () => {
    renderDialog({ onSave: vi.fn().mockRejectedValue(new Error("Parts must add up to 100.00.")) });
    fireEvent.change(category(2), { target: { value: "2" } });
    fireEvent.change(amount(1), { target: { value: "50" } });
    fireEvent.change(amount(2), { target: { value: "50" } });
    fireEvent.click(saveButton());
    expect(await screen.findByRole("alert")).toHaveTextContent("Parts must add up to 100.00.");
  });
});
