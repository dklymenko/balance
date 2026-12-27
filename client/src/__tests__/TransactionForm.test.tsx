import { type ComponentProps } from "react";
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import TransactionForm, { type Account } from "@/components/TransactionForm";

const ACCOUNTS: Account[] = [
  { id: 1, name: "Checking", base_currency: "USD", exchange_rate: 1, account_type: "Checking", liquidity_type: "Liquid", is_default: true, is_active: true },
  { id: 2, name: "Euro account", base_currency: "EUR", exchange_rate: 1.2, account_type: "Checking", liquidity_type: "Liquid", is_active: true },
];

const ALL_TAGS = [{ id: 7, name: "Disney vacation 2026" }];

function renderForm(props: Partial<ComponentProps<typeof TransactionForm>> = {}) {
  const onSave = vi.fn().mockResolvedValue(undefined);
  render(
    <TransactionForm open onClose={() => {}} onSave={onSave} accounts={ACCOUNTS} categories={[]} allTags={ALL_TAGS} defaultAccountId={1} {...props} />,
  );
  return { onSave };
}

function expectBefore(first: Element, second: Element) {
  expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
}

describe("TransactionForm -- exclude from reports", () => {
  it("defaults exclude_from_reports to false for a new transaction", async () => {
    const { onSave } = renderForm();
    fireEvent.change(screen.getByLabelText(/amount/i), { target: { value: "50" } });
    fireEvent.submit(screen.getByRole("button", { name: /save/i }).closest("form")!);

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).toMatchObject({ account_id: 1, amount_usd: 50, exclude_from_reports: false });
  });

  it("allows excluding an imported transaction and exposes delete separately from Save", async () => {
    const initial = {
      id: 9, account_id: 1, category_id: null, date: "2026-01-01",
      description: "x", amount_fx: 10, exchange_rate: 1, imported: true,
      type: "debit" as const, exclude_from_reports: false,
    };
    const onDelete = vi.fn().mockResolvedValue(undefined);
    const { onSave } = renderForm({ initial, onDelete });
    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(onDelete).toHaveBeenCalledOnce();
    expect(onSave).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("checkbox", { name: "Exclude from reports" }));
    fireEvent.submit(screen.getByRole("button", { name: "Save" }).closest("form")!);
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).toMatchObject({ exclude_from_reports: true });
  });

  it("treats re-selecting a prefilled category on a pending bank row as a review", async () => {
    const initial = {
      id: 9, account_id: 1, category_id: 7, date: "2026-01-01",
      description: "Pending charge", amount_fx: 10, exchange_rate: 1,
      type: "debit" as const, imported: true, pending: true,
    };
    const { onSave } = renderForm({
      initial, categories: [{ id: 7, name: "Groceries", parent_id: null, kind: "expense" }],
    });
    await userEvent.click(screen.getByRole("button", { name: "Groceries" }));
    fireEvent.submit(screen.getByRole("button", { name: "Save" }).closest("form")!);
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).toMatchObject({ category_id: 7, needs_review: false });
  });

  it("preserves exclude_from_reports from the edited transaction", async () => {
    const initial = {
      id: 9, account_id: 1, category_id: null, date: "2026-01-01",
      description: "x", amount_fx: 10, exchange_rate: 1,
      type: "debit" as const, exclude_from_reports: true,
    };
    const { onSave } = renderForm({ initial });
    fireEvent.submit(screen.getByRole("button", { name: /save/i }).closest("form")!);

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).toMatchObject({ exclude_from_reports: true });
  });
});

describe("TransactionForm -- labels", () => {
  it("passes the transaction's labels (tag_ids) through to onSave", async () => {
    const initial = {
      id: 5, account_id: 1, category_id: null, date: "2026-01-01",
      description: "Park hotel", amount_fx: 100, exchange_rate: 1,
      type: "debit" as const, tag_ids: [7],
    };
    const { onSave } = renderForm({ initial });
    fireEvent.submit(screen.getByRole("button", { name: /save/i }).closest("form")!);

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    // Second argument is the selected label ids.
    expect(onSave.mock.calls[0][1]).toEqual([7]);
  });

  it("does not submit the transaction when a selected label is removed", () => {
    const initial = {
      id: 5, account_id: 1, category_id: null, date: "2026-01-01",
      description: "Park hotel", amount_fx: 100, exchange_rate: 1,
      type: "debit" as const, tag_ids: [7],
    };
    const { onSave } = renderForm({ initial });

    fireEvent.click(screen.getByRole("button", { name: "Remove label Disney vacation 2026" }));

    expect(onSave).not.toHaveBeenCalled();
    expect(screen.queryByText("Disney vacation 2026")).not.toBeInTheDocument();
  });

  it("shows inline feedback when a new label cannot be created", async () => {
    renderForm({ onCreateTag: vi.fn().mockResolvedValue(null) });
    fireEvent.click(screen.getByRole("button", { name: "Add label" }));
    fireEvent.change(screen.getByPlaceholderText("New label…"), { target: { value: "Review" } });
    fireEvent.click(screen.getByRole("button", { name: "Create label" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't create the label");
    expect(screen.getByPlaceholderText("New label…")).toHaveValue("Review");
  });
});

describe("TransactionForm -- amount and transfer integrity", () => {
  it("does not allow a zero-value transaction", () => {
    renderForm();
    fireEvent.change(screen.getByLabelText(/amount/i), { target: { value: "0" } });
    expect(screen.getByRole("button", { name: /save/i })).toBeDisabled();
  });

  it("keeps both accounts when editing a transfer", async () => {
    const initial = {
      id: 20, account_id: 2, to_account_id: 1, transfer_group_id: "transfer-1",
      category_id: null, date: "2026-01-01", description: "Move cash",
      amount_fx: 25, exchange_rate: 1.2, type: "transfer" as const,
    };
    const { onSave } = renderForm({ initial });

    expect(screen.getByText("Amount (EUR)")).toBeInTheDocument();
    expect(screen.getByText("From Account")).toBeInTheDocument();
    expect(screen.getByText("To Account")).toBeInTheDocument();
    fireEvent.submit(screen.getByRole("button", { name: /save/i }).closest("form")!);

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).toMatchObject({
      account_id: 2,
      to_account_id: 1,
      amount_fx: 25,
      exchange_rate: 1.2,
      amount_usd: 30,
      type: "transfer",
    });
  });

  it("accepts a currency symbol that matches the selected account", async () => {
    const { onSave } = renderForm();
    fireEvent.change(screen.getByLabelText(/amount/i), { target: { value: "$27" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).toMatchObject({ amount_fx: 27, amount_usd: 27 });
  });

  it("accepts a matching currency symbol with grouped thousands", async () => {
    const { onSave } = renderForm();
    fireEvent.change(screen.getByLabelText(/amount/i), { target: { value: "$1,553.41" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).toMatchObject({ amount_fx: 1553.41, amount_usd: 1553.41 });
  });

  it("shows the account currency when a different currency symbol is entered", () => {
    renderForm();
    fireEvent.change(screen.getByLabelText(/amount/i), { target: { value: "€23.50" } });

    expect(screen.getByRole("alert")).toHaveTextContent("USD only");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("uses the selected account's currency in the mismatch error", () => {
    renderForm({
      accounts: [{ id: 3, name: "UAH checking", base_currency: "UAH", exchange_rate: 0.024, account_type: "Checking", liquidity_type: "Liquid", is_default: true, is_active: true }],
      defaultAccountId: 3,
    });
    fireEvent.change(screen.getByLabelText(/amount/i), { target: { value: "€23.50" } });

    expect(screen.getByRole("alert")).toHaveTextContent("UAH only");
  });

  it("submits with Enter only after a category is selected", async () => {
    const user = userEvent.setup();
    const { onSave } = renderForm({ categories: [{ id: 10, name: "Food", parent_id: null }] });
    const amount = screen.getByLabelText(/amount/i);

    await user.type(amount, "27{Enter}");
    expect(onSave).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Food" }));
    await user.click(amount);
    await user.keyboard("{Enter}");

    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
  });
});

describe("TransactionForm -- accessible field names", () => {
  it("names each custom selector for assistive technology", () => {
    renderForm();

    expect(screen.getByRole("combobox", { name: "Category" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Account" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Type" })).toBeInTheDocument();
  });

  it("distinguishes the source and destination selectors for transfers", () => {
    renderForm({ defaultType: "transfer" });

    expect(screen.getByRole("combobox", { name: "From Account" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "To Account" })).toBeInTheDocument();
  });
});

describe("TransactionForm -- category search", () => {
  it("keeps category results scrollable within the popover's available screen height", async () => {
    renderForm({ categories: [{ id: 1, name: "Food", parent_id: null }] });

    fireEvent.click(screen.getByRole("combobox", { name: "Category" }));

    const list = await screen.findByRole("listbox");
    expect(list).toHaveClass("overscroll-contain");
    expect(list).toHaveClass("overflow-y-auto");
    expect(list.getAttribute("style")).toContain("radix-popover-content-available-height");
  });

  it("ranks a matching top-level category ahead of matching sub-categories", async () => {
    renderForm({
      categories: [
        { id: 1, name: "Baby", parent_id: null },
        { id: 2, name: "Food", parent_id: null },
        { id: 3, name: "Baby food", parent_id: 1 },
      ],
    });

    fireEvent.click(screen.getByRole("combobox", { name: "Category" }));
    fireEvent.change(await screen.findByPlaceholderText("Search categories…"), { target: { value: "food" } });

    const items = await screen.findAllByRole("option");
    expect(items.map((i) => i.textContent)).toEqual(["Food", "Baby › Baby food"]);
  });

  it("shows only income-compatible categories for an income transaction", async () => {
    renderForm({
      defaultType: "credit",
      categories: [
        { id: 1, name: "Food", parent_id: null, kind: "expense" },
        { id: 2, name: "Salary", parent_id: null, kind: "income" },
        { id: 3, name: "Reimbursements", parent_id: null, kind: "both" },
      ],
    });

    expect(screen.queryByRole("button", { name: "Food" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Salary" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reimbursements" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("combobox", { name: "Category" }));
    expect(screen.queryByText("Food", { selector: "[cmdk-item]" })).not.toBeInTheDocument();
    expect(await screen.findByText("Salary", { selector: "[cmdk-item]" })).toBeInTheDocument();
  });

  it("shows only expense-compatible categories for an expense transaction", async () => {
    renderForm({
      categories: [
        { id: 1, name: "Food", parent_id: null, kind: "expense" },
        { id: 2, name: "Salary", parent_id: null, kind: "income" },
        { id: 3, name: "Reimbursements", parent_id: null, kind: "both" },
      ],
    });

    expect(screen.getByRole("button", { name: "Food" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Salary" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reimbursements" })).toBeInTheDocument();
  });

  it("clears an incompatible category when the transaction type changes", async () => {
    const user = userEvent.setup();
    renderForm({
      categories: [
        { id: 1, name: "Food", parent_id: null, kind: "expense" },
        { id: 2, name: "Salary", parent_id: null, kind: "income" },
      ],
    });

    await user.click(screen.getByRole("button", { name: "Food" }));
    expect(screen.getByRole("combobox", { name: "Category" })).toHaveTextContent("Food");

    await user.click(screen.getByRole("combobox", { name: "Type" }));
    await user.click(await screen.findByRole("option", { name: "Income" }));

    expect(screen.getByRole("combobox", { name: "Category" })).toHaveTextContent("Select category");
    expect(screen.queryByRole("button", { name: "Food" })).not.toBeInTheDocument();
  });
});

describe("TransactionForm -- save failures", () => {
  it("keeps the dialog usable and shows the error beside the form", async () => {
    renderForm({ onSave: vi.fn().mockRejectedValue(new Error("Synthetic save failed")) });
    fireEvent.change(screen.getByLabelText(/amount/i), { target: { value: "25" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Synthetic save failed");
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    expect(screen.getByLabelText(/amount/i)).toHaveValue("25");
  });
});

describe("TransactionForm — field order", () => {
  it("puts Amount first, then Type, then Account, then the rest (add and edit)", () => {
    const check = () => {
      const amount = screen.getByLabelText(/^amount/i);
      const type = screen.getByRole("combobox", { name: "Type" });
      const account = screen.getByRole("combobox", { name: "Account" });
      const category = screen.getByRole("combobox", { name: "Category" });
      expectBefore(amount, type);
      expectBefore(type, account);
      expectBefore(account, category);
      expectBefore(category, screen.getByLabelText("Description"));
      expectBefore(category, screen.getByLabelText("Date"));
    };
    const { unmount } = render(
      <TransactionForm open onClose={() => {}} onSave={vi.fn()} accounts={ACCOUNTS} categories={[]} allTags={[]} defaultAccountId={1} />,
    );
    check();
    unmount();
    renderForm({ initial: { id: 3, account_id: 1, category_id: null, date: "2026-01-01", description: "x", amount_fx: 5, exchange_rate: 1, type: "debit" } });
    check();
  });

  it("shows From and To accounts right after Type for a transfer", () => {
    renderForm({ initial: { id: 4, account_id: 1, to_account_id: 2, transfer_group_id: "t", category_id: null, date: "2026-01-01", description: "", amount_fx: 5, exchange_rate: 1, type: "transfer" } });
    const type = screen.getByRole("combobox", { name: "Type" });
    const from = screen.getByRole("combobox", { name: "From Account" });
    const to = screen.getByRole("combobox", { name: "To Account" });
    expectBefore(screen.getByLabelText(/^amount/i), type);
    expectBefore(type, from);
    expectBefore(from, to);
    expectBefore(to, screen.getByLabelText("Description"));
  });
});

describe("TransactionForm -- bank-imported rows", () => {
  const imported = {
    id: 30, account_id: 1, category_id: null, date: "2026-01-02",
    description: "THE BISTRO", amount_fx: 60, exchange_rate: 1, type: "debit" as const, imported: true,
  };

  it("locks amount, date, type and account with a hint, and keeps description editable", async () => {
    const { onSave } = renderForm({ initial: imported });
    expect(screen.getByLabelText(/amount/i)).toBeDisabled();
    expect(screen.getByLabelText("Date")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Today" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Yesterday" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Type" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Account" })).toBeDisabled();
    expect(screen.getByText(/imported from your bank/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/amount/i)).toHaveAttribute("aria-describedby", "bank-owned-hint");

    const description = screen.getByLabelText("Description");
    expect(description).toBeEnabled();
    fireEvent.change(description, { target: { value: "Dinner with Sam" } });
    fireEvent.submit(screen.getByRole("button", { name: /save/i }).closest("form")!);
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).toMatchObject({ account_id: 1, date: "2026-01-02", amount_fx: 60, type: "debit", description: "Dinner with Sam" });
  });

  it("leaves manual rows fully editable", () => {
    renderForm({ initial: { ...imported, imported: false } });
    expect(screen.getByLabelText(/amount/i)).toBeEnabled();
    expect(screen.getByLabelText("Date")).toBeEnabled();
    expect(screen.getByRole("combobox", { name: "Type" })).toBeEnabled();
    expect(screen.getByRole("combobox", { name: "Account" })).toBeEnabled();
    expect(screen.queryByText(/imported from your bank/i)).not.toBeInTheDocument();
  });
});

describe("TransactionForm -- split transactions", () => {
  const CATS = [
    { id: 1, name: "Groceries", parent_id: null, kind: "expense" as const },
    { id: 2, name: "Household", parent_id: null, kind: "expense" as const },
  ];
  const split = {
    id: 12, account_id: 1, category_id: null, date: "2026-11-20", description: "COSTCO",
    amount_fx: 100, exchange_rate: 1, type: "debit" as const, tag_ids: [7],
    splits: [
      { category_id: 1, category_name: "Groceries", amount: 60, amount_usd: 60 },
      { category_id: 2, category_name: "Household", amount: 40, amount_usd: 40 },
    ],
  };

  it("shows a split's parts read-only instead of the category picker, and saves them unchanged", async () => {
    const { onSave } = renderForm({ initial: split, categories: CATS });
    expect(screen.queryByRole("combobox", { name: "Category" })).not.toBeInTheDocument();
    const parts = screen.getByRole("list", { name: "Split parts" });
    expect(parts).toHaveTextContent("Groceries");
    expect(parts).toHaveTextContent("40.00");
    expect(screen.getByRole("button", { name: "Edit split" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Type" })).toBeDisabled();

    fireEvent.submit(screen.getByRole("button", { name: /^save$/i }).closest("form")!);
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).toMatchObject({
      category_id: null, splits: [{ category_id: 1, amount: 60 }, { category_id: 2, amount: 40 }],
    });
  });

  it("a new amount on a split row opens the split to share it out again", async () => {
    const { onSave } = renderForm({ initial: split, categories: CATS });
    fireEvent.change(screen.getByLabelText(/^amount/i), { target: { value: "110" } });
    fireEvent.submit(screen.getByRole("button", { name: /^save$/i }).closest("form")!);

    expect(await screen.findByText(/edit the split so the parts add up/i)).toBeInTheDocument();
    const dialog = screen.getByRole("dialog", { name: "Edit split" });
    expect(within(dialog).getByRole("status")).toHaveTextContent("Remaining $10.00");
    fireEvent.change(within(dialog).getByLabelText("Part 2 amount"), { target: { value: "50" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save split" }));

    fireEvent.submit(screen.getByRole("button", { name: /^save$/i }).closest("form")!);
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).toMatchObject({
      amount_fx: 110, category_id: null, splits: [{ category_id: 1, amount: 60 }, { category_id: 2, amount: 50 }],
    });
  });

  it("unsplits back to one category", async () => {
    const { onSave } = renderForm({ initial: split, categories: CATS });
    fireEvent.click(screen.getByRole("button", { name: "Edit split" }));
    const dialog = screen.getByRole("dialog", { name: "Edit split" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Unsplit" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Unsplit" }));
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Category" })).toHaveTextContent("Groceries"));

    fireEvent.submit(screen.getByRole("button", { name: /^save$/i }).closest("form")!);
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).toMatchObject({ category_id: 1, splits: [] });
  });

  it("surfaces the server's split_mismatch message", async () => {
    const onSave = vi.fn().mockRejectedValue(new Error("This transaction is split: send new parts that add up to the new amount."));
    renderForm({ initial: split, categories: CATS, onSave });
    fireEvent.submit(screen.getByRole("button", { name: /^save$/i }).closest("form")!);
    expect(await screen.findByRole("alert")).toHaveTextContent("This transaction is split");
  });

  it("offers Split on an unsplit row and leaves splits out of the save", async () => {
    const { onSave } = renderForm({ initial: { ...split, category_id: 1, splits: [] }, categories: CATS });
    expect(screen.getByRole("button", { name: "Split" })).toBeInTheDocument();
    fireEvent.submit(screen.getByRole("button", { name: /^save$/i }).closest("form")!);
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).not.toHaveProperty("splits");
  });

  it("labels the button Usually split and opens it with the usual categories", async () => {
    renderForm({ initial: { ...split, category_id: null, splits: [], split_suggestion: [2, 1] }, categories: CATS });
    fireEvent.click(screen.getByRole("button", { name: "Usually split" }));
    const dialog = screen.getByRole("dialog", { name: "Split transaction" });
    expect((within(dialog).getByLabelText("Part 1 category") as HTMLSelectElement).value).toBe("2");
    expect((within(dialog).getByLabelText("Part 1 amount") as HTMLInputElement).value).toBe("");
  });
});
