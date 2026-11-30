import { describe, it, expect, afterEach, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import TransactionRules from "@/pages/TransactionRules";

type Reply = { status?: number; body?: unknown };
const calls: { url: string; method: string; body?: unknown }[] = [];

function me(role: "admin" | "member") {
  return { user: { id: 1, email: "a@x.com", name: "A", role }, household: { id: "h1", name: "Home" } };
}

function rule(id: number, name: string, extra: Record<string, unknown> = {}) {
  return {
    id, uuid: `u${id}`, name, priority: id, enabled: true, desc_contains: name.toLowerCase(), desc_starts_with: null,
    desc_equals: null, amount_min_cents: null, amount_max_cents: null, direction: "out", account_id: null,
    set_category_id: 10, set_label_ids: [], rename: null, created_at: "", updated_at: "", ...extra,
  };
}

const CATEGORIES = [{ id: 10, name: "Rent", parent_id: null, kind: "expense" }, { id: 11, name: "Groceries", parent_id: null, kind: "expense" }];
const SAMPLE = [
  { id: 71, date: "2026-11-01", description: "ACME PROPERTY", amount_fx: 1500, type: "debit", account_id: 1, category_id: null },
  { id: 72, date: "2026-10-01", description: "ACME PROPERTY", amount_fx: 1500, type: "debit", account_id: 1, category_id: 10 },
];

function stub(role: "admin" | "member", rules = [rule(1, "Landlord"), rule(2, "Market", { set_category_id: 11, enabled: false })]) {
  calls.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, body });
    let reply: Reply = { body: [] };
    if (url === "/api/me") reply = { body: me(role) };
    else if (url === "/api/categories") reply = { body: CATEGORIES };
    else if (url === "/api/accounts") reply = { body: [{ id: 1, name: "Checking", base_currency: "USD", account_type: "Checking", liquidity_type: "Liquid" }] };
    else if (url === "/api/transaction-rules" && method === "GET") reply = { body: rules };
    else if (url === "/api/transaction-rules/preview") reply = { body: { count: 2, sample: SAMPLE, ids: [71, 72] } };
    else if (url === "/api/transaction-rules/order") reply = { body: body.ids.map((id: number) => rules.find((r) => r.id === id)) };
    else if (url === "/api/transaction-rules" && method === "POST") reply = { status: 201, body: rule(9, body.name || "acme property", body) };
    else if (/\/api\/transaction-rules\/\d+$/.test(url) && method === "PATCH") reply = { body: { ...rules[0], ...body } };
    else if (url.endsWith("/apply")) reply = { body: { applied: 1, transaction_ids: [71] } };
    const status = reply.status ?? 200;
    return { ok: status < 400, status, json: async () => reply.body };
  }) as unknown as typeof fetch);
}

afterEach(() => vi.unstubAllGlobals());

function renderPage() {
  return render(<MemoryRouter><TransactionRules /></MemoryRouter>);
}

describe("Transaction rules", () => {
  it("lists rules in order with what they do; admins toggle and reorder", async () => {
    stub("admin");
    renderPage();
    const list = await screen.findByRole("list", { name: "Rules" });
    const items = within(list).getAllByRole("listitem");
    expect(items[0]).toHaveTextContent("Landlord");
    expect(items[0]).toHaveTextContent('If contains "landlord" · money out');
    expect(items[0]).toHaveTextContent("Then set the category to Rent");
    expect(items[1]).toHaveTextContent("Market");

    fireEvent.click(screen.getByRole("checkbox", { name: "Enabled: Landlord" }));
    await waitFor(() => expect(calls.some((c) => c.url === "/api/transaction-rules/1" && c.method === "PATCH")).toBe(true));
    expect(calls.find((c) => c.method === "PATCH")!.body).toEqual({ enabled: false });

    fireEvent.click(screen.getByRole("button", { name: "Move Landlord down" }));
    await waitFor(() => expect(calls.some((c) => c.url === "/api/transaction-rules/order")).toBe(true));
    expect(calls.find((c) => c.url === "/api/transaction-rules/order")!.body).toEqual({ ids: [2, 1] });
    await waitFor(() => expect(within(screen.getByRole("list", { name: "Rules" })).getAllByRole("listitem")[0]).toHaveTextContent("Market"));
  });

  it("members see rules read-only", async () => {
    stub("member");
    renderPage();
    await screen.findByText("Landlord");
    expect(screen.queryByRole("button", { name: /new rule/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /delete landlord/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.getByText("Only a household admin can change rules.")).toBeInTheDocument();

    fireEvent.click(screen.getByText("Landlord"));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByLabelText("Description contains")).toBeDisabled();
    expect(within(dialog).queryByRole("button", { name: "Save rule" })).not.toBeInTheDocument();
  });

  it("creates a rule with live matches, then applies it to those transactions after confirming", async () => {
    stub("admin", []);
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: /new rule/i }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Add a condition to see which transactions match.")).toBeInTheDocument();

    fireEvent.change(within(dialog).getByLabelText("Description contains"), { target: { value: "acme property" } });
    fireEvent.change(within(dialog).getByLabelText("Amount from ($)"), { target: { value: "1,000" } });
    fireEvent.change(within(dialog).getByLabelText("Amount to ($)"), { target: { value: "2000.50" } });
    expect(await within(dialog).findByText("Matches 2 existing transactions")).toBeInTheDocument();
    const preview = calls.filter((c) => c.url === "/api/transaction-rules/preview").at(-1)!;
    expect(preview.body).toMatchObject({ desc_contains: "acme property", amount_min_cents: 100000, amount_max_cents: 200050 });
    expect(within(within(dialog).getByRole("list", { name: "Matching transactions" })).getAllByRole("listitem")).toHaveLength(2);

    // Saving needs an action.
    fireEvent.click(within(dialog).getByRole("button", { name: "Save rule" }));
    expect(await within(dialog).findByText("Choose a category, a label or a new name.")).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText("Rename to"), { target: { value: "Rent" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save rule" }));

    const apply = await screen.findByRole("button", { name: "Apply to these 2 existing transactions" });
    const created = calls.find((c) => c.url === "/api/transaction-rules" && c.method === "POST")!;
    expect(created.body).toMatchObject({ desc_contains: "acme property", amount_min_cents: 100000, amount_max_cents: 200050, rename: "Rent", enabled: true });
    expect(screen.getByText(/Applying will rename it to "Rent" on each/)).toBeInTheDocument();

    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    fireEvent.click(apply);
    expect(confirm).toHaveBeenCalledWith('This will rename it to "Rent" on 2 existing transactions. Continue?');
    expect(calls.some((c) => c.url.endsWith("/apply"))).toBe(false);

    confirm.mockReturnValue(true);
    fireEvent.click(apply);
    await waitFor(() => expect(calls.some((c) => c.url === "/api/transaction-rules/9/apply")).toBe(true));
    expect(calls.find((c) => c.url.endsWith("/apply"))!.body).toEqual({ transactionIds: [71, 72] });
    expect(await screen.findByText("Updated 1 transaction.")).toBeInTheDocument();
  });
  it("says the rules stay on this Mac", async () => {
    stub("admin");
    renderPage();
    expect(await screen.findByText("Rules on this Mac: they aren't shared with Balance Cloud.")).toBeInTheDocument();
  });
});
