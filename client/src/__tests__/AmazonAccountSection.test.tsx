import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import AmazonAccountSection from "@/components/AmazonAccountSection";

let patches: unknown[];

beforeEach(() => {
  patches = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "PATCH") patches.push(JSON.parse(String(init.body)));
    const json = url === "/api/accounts"
      ? [{ id: 1, name: "Checking" }, { id: 3, name: "Amazon Card" }, { id: 4, name: "Old Card", is_active: false }]
      : { base_currency: "USD", amazon_account_id: null };
    return { ok: true, status: 200, json: async () => json };
  }));
});

afterEach(() => {
  delete (window as unknown as { balanceDesktop?: unknown }).balanceDesktop;
  vi.unstubAllGlobals();
});

describe("AmazonAccountSection", () => {
  it("stays hidden outside the desktop app", () => {
    const { container } = render(<AmazonAccountSection />);
    expect(container).toBeEmptyDOMElement();
  });

  it("lists active accounts and saves the selection", async () => {
    (window as unknown as { balanceDesktop?: unknown }).balanceDesktop = { scrapeAmazon: vi.fn() };
    render(<AmazonAccountSection />);
    const select = await screen.findByLabelText("Amazon account");
    await waitFor(() => expect(select).not.toBeDisabled());
    expect(screen.getAllByRole("option").map(o => o.textContent)).toEqual(["None", "Checking", "Amazon Card"]);

    await userEvent.selectOptions(select, "3");
    expect(patches).toEqual([{ amazon_account_id: 3 }]);
    await userEvent.selectOptions(select, "");
    expect(patches).toEqual([{ amazon_account_id: 3 }, { amazon_account_id: null }]);
  });
});
