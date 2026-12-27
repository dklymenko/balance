import { type ComponentProps } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import TransactionForm, { type Account, type InitialTransaction } from "@/components/TransactionForm";

// Transfer in the edit dialog's Type dropdown: an expense/income becomes one
// leg of a transfer, and a transfer goes back to an expense/income, without
// a separate dialog.

const ACCOUNTS: Account[] = [
  { id: 1, name: "Checking", base_currency: "USD", exchange_rate: 1, account_type: "Checking", liquidity_type: "Liquid", is_default: true, is_active: true },
  { id: 3, name: "Savings", base_currency: "USD", exchange_rate: 1, account_type: "Savings", liquidity_type: "Liquid", is_active: true },
  { id: 2, name: "Euro account", base_currency: "EUR", exchange_rate: 1.2, account_type: "Checking", liquidity_type: "Liquid", is_active: true },
];

const CATEGORIES = [
  { id: 1, name: "Dining", parent_id: null, kind: "expense" as const },
  { id: 2, name: "Salary", parent_id: null, kind: "income" as const },
];

const imported: InitialTransaction = {
  id: 30, account_id: 1, account_name: "Checking", category_id: 1, date: "2026-11-20",
  description: "ONLINE TRANSFER", amount_fx: 60, exchange_rate: 1, type: "debit", imported: true, tag_ids: [],
};

const transfer: InitialTransaction = {
  id: 40, account_id: 1, to_account_id: 3, transfer_group_id: "g1", transfer_direction: "out",
  category_id: null, date: "2026-11-20", description: "To savings", amount_fx: 60, exchange_rate: 1, type: "transfer",
};

const candidate = { id: 20, date: "2026-11-21", description: "TRANSFER FROM CHECKING", amount_fx: 60, type: "credit", splits: [] };
let lookups: string[] = [];

beforeEach(() => {
  lookups = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    lookups.push(String(input));
    return { ok: true, status: 200, json: async () => ({ rows: [candidate], total: 1 }) };
  }) as unknown as typeof fetch);
});

afterEach(() => vi.unstubAllGlobals());

function renderForm(props: Partial<ComponentProps<typeof TransactionForm>> = {}) {
  const onSave = vi.fn().mockResolvedValue(undefined);
  const onSaveAsTransfer = vi.fn().mockResolvedValue(undefined);
  const onConvertBack = vi.fn().mockResolvedValue(undefined);
  render(
    <TransactionForm open onClose={() => {}} onSave={onSave} accounts={ACCOUNTS} categories={CATEGORIES} allTags={[]}
      onSaveAsTransfer={onSaveAsTransfer} onConvertBack={onConvertBack} title="Edit Transaction" {...props} />,
  );
  return { onSave, onSaveAsTransfer, onConvertBack };
}

async function chooseType(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(screen.getByRole("combobox", { name: "Type" }));
  await user.click(await screen.findByRole("option", { name }));
}

async function optionNames(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("combobox", { name: "Type" }));
  const names = (await screen.findAllByRole("option")).map((o) => o.textContent);
  await user.keyboard("{Escape}");
  return names;
}

describe("TransactionForm -- Transfer in the Type dropdown", () => {
  it("offers Transfer on an imported expense, but not Income", async () => {
    const user = userEvent.setup();
    renderForm({ initial: imported });
    expect(screen.getByRole("combobox", { name: "Type" })).toBeEnabled();
    expect(await optionNames(user)).toEqual(["Expense", "Transfer"]);
  });

  it("offers all three types on a manual row", async () => {
    const user = userEvent.setup();
    renderForm({ initial: { ...imported, imported: false } });
    expect(await optionNames(user)).toEqual(["Expense", "Income", "Transfer"]);
  });

  it("keeps Type locked on a split row and without the convert handler", () => {
    const split = { ...imported, imported: false, category_id: null, splits: [
      { category_id: 1, category_name: "Dining", amount: 30, amount_usd: 30 },
      { category_id: 1, category_name: "Dining", amount: 30, amount_usd: 30 },
    ] };
    const { unmount } = render(
      <TransactionForm open onClose={() => {}} onSave={vi.fn()} accounts={ACCOUNTS} categories={CATEGORIES} allTags={[]} initial={split} onSaveAsTransfer={vi.fn()} />,
    );
    expect(screen.getByRole("combobox", { name: "Type" })).toBeDisabled();
    unmount();
    render(<TransactionForm open onClose={() => {}} onSave={vi.fn()} accounts={ACCOUNTS} categories={CATEGORIES} allTags={[]} initial={imported} />);
    expect(screen.getByRole("combobox", { name: "Type" })).toBeDisabled();
  });

  it("choosing Transfer hides Category and shows To account with a matching row to link", async () => {
    const user = userEvent.setup();
    renderForm({ initial: imported });
    expect(screen.getByRole("combobox", { name: "Category" })).toBeInTheDocument();
    await chooseType(user, "Transfer");

    expect(screen.queryByRole("combobox", { name: "Category" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Split" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Always categorize like this" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("combobox", { name: "To account" }));
    const names = (await screen.findAllByRole("option")).map((o) => o.textContent);
    expect(names).not.toContain("Checking");
    await user.click(screen.getByRole("option", { name: "Savings" }));

    expect(screen.getByLabelText("Resulting transfer")).toHaveTextContent("$60.00 from Checking → Savings");
    const link = await screen.findByRole("radio", { name: /Link with this existing transaction/ });
    expect(link).toBeChecked();
    expect(screen.getByRole("radio", { name: "Create a new transaction in Savings" })).not.toBeChecked();
    expect(lookups[0]).toContain("account_ids=3");
    expect(lookups[0]).toContain("types=credit");

    // Back to Expense: the category is still there.
    await chooseType(user, "Expense");
    expect(screen.getByRole("combobox", { name: "Category" })).toHaveTextContent("Dining");
  });

  it("asks From account for income", async () => {
    const user = userEvent.setup();
    renderForm({ initial: { ...imported, type: "credit", category_id: 2 } });
    expect(await optionNames(user)).toEqual(["Income", "Transfer"]);
    await chooseType(user, "Transfer");
    expect(screen.getByRole("combobox", { name: "From account" })).toBeInTheDocument();
  });

  it("keeps Save disabled until an account is chosen, then saves the edits and converts", async () => {
    const user = userEvent.setup();
    const { onSave, onSaveAsTransfer } = renderForm({ initial: imported });
    await user.clear(screen.getByLabelText("Description"));
    await user.type(screen.getByLabelText("Description"), "Move to savings");
    await chooseType(user, "Transfer");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    await user.click(screen.getByRole("combobox", { name: "To account" }));
    await user.click(await screen.findByRole("option", { name: "Savings" }));
    await screen.findByRole("radio", { name: /Link with this existing transaction/ });
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(onSaveAsTransfer).toHaveBeenCalledTimes(1));
    const [payload, tagIds, accountId, linkId] = onSaveAsTransfer.mock.calls[0];
    expect(payload).toMatchObject({
      account_id: 1, date: "2026-11-20", amount_fx: 60, type: "debit", category_id: null, description: "Move to savings",
    });
    expect(tagIds).toEqual([]);
    expect(accountId).toBe(3);
    expect(linkId).toBe(20);
    expect(onSave).not.toHaveBeenCalled();
  });

  it("creates a new transaction when asked", async () => {
    const user = userEvent.setup();
    const { onSaveAsTransfer } = renderForm({ initial: imported });
    await chooseType(user, "Transfer");
    await user.click(screen.getByRole("combobox", { name: "To account" }));
    await user.click(await screen.findByRole("option", { name: "Savings" }));
    await user.click(await screen.findByRole("radio", { name: "Create a new transaction in Savings" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSaveAsTransfer).toHaveBeenCalled());
    expect(onSaveAsTransfer.mock.calls[0].slice(2)).toEqual([3, null]);
  });

  it("does not look for rows to link in another currency", async () => {
    const user = userEvent.setup();
    renderForm({ initial: imported });
    await chooseType(user, "Transfer");
    await user.click(screen.getByRole("combobox", { name: "To account" }));
    await user.click(await screen.findByRole("option", { name: "Euro account" }));
    expect(screen.getByLabelText("Resulting transfer")).toHaveTextContent("from Checking → Euro account");
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    expect(lookups).toEqual([]);
  });

  it("shows a failed conversion inline and keeps the dialog open", async () => {
    const user = userEvent.setup();
    renderForm({ initial: imported, onSaveAsTransfer: vi.fn().mockRejectedValue(new Error("This transaction is still pending at the bank")) });
    await chooseType(user, "Transfer");
    await user.click(screen.getByRole("combobox", { name: "To account" }));
    await user.click(await screen.findByRole("option", { name: "Savings" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("still pending at the bank");
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("opens with Transfer chosen when asked", () => {
    renderForm({ initial: imported, startAsTransfer: true });
    expect(screen.getByRole("combobox", { name: "Type" })).toHaveTextContent("Transfer");
    expect(screen.getByRole("combobox", { name: "To account" })).toBeInTheDocument();
  });

  it("links a pending row only to an existing counterpart", async () => {
    const user = userEvent.setup();
    const { onSaveAsTransfer } = renderForm({ initial: { ...imported, pending: true }, startAsTransfer: true });
    expect(screen.getByRole("combobox", { name: "Type" })).toHaveTextContent("Transfer");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    await user.click(screen.getByRole("combobox", { name: "To account" }));
    await user.click(await screen.findByRole("option", { name: "Savings" }));
    expect(await screen.findByRole("radio", { name: /Link with this existing transaction/ })).toBeChecked();
    expect(screen.queryByRole("radio", { name: /Create a new transaction/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSaveAsTransfer).toHaveBeenCalledWith(expect.anything(), [], 3, 20));
  });
});

describe("TransactionForm -- a transfer back to an expense/income", () => {
  it("offers the direction the money moved, notes what happens to the other side, and converts on Save", async () => {
    const user = userEvent.setup();
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    const { onSave, onConvertBack } = renderForm({ initial: transfer });
    expect(await optionNames(user)).toEqual(["Expense", "Transfer"]);
    const note = /A transaction created for the other side is deleted; an existing one becomes an ordinary transaction again\./;
    expect(screen.queryByText(note)).not.toBeInTheDocument();

    await chooseType(user, "Expense");
    expect(screen.getByText(note)).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "To Account" })).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Category" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(onConvertBack).toHaveBeenCalledTimes(1));
    expect(onSave).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("offers Income for the leg that money came into", async () => {
    const user = userEvent.setup();
    renderForm({ initial: { ...transfer, transfer_direction: "in" } });
    expect(await optionNames(user)).toEqual(["Income", "Transfer"]);
  });

  it("shows a failed conversion inline", async () => {
    const user = userEvent.setup();
    renderForm({ initial: transfer, onConvertBack: vi.fn().mockRejectedValue(new Error("Linked transfer is incomplete")) });
    await chooseType(user, "Expense");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Linked transfer is incomplete");
  });

  it("still saves an ordinary transfer edit while Transfer stays chosen", async () => {
    const user = userEvent.setup();
    const { onSave, onConvertBack } = renderForm({ initial: transfer });
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).toMatchObject({ type: "transfer", account_id: 1, to_account_id: 3 });
    expect(onConvertBack).not.toHaveBeenCalled();
  });
});
