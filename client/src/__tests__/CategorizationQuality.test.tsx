import { describe, it, expect, afterEach, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import CategorizationQuality from "@/pages/CategorizationQuality";

const RETRAIN = "categorization.retrain";

function me(role: "admin" | "member", flags: string[] = [RETRAIN]) {
  return { user: { id: 1, email: "a@x.com", name: "A", role }, household: { id: "h1", name: "Home" }, flags };
}

function quality(extra: Record<string, unknown> = {}) {
  return {
    trained_at: "2026-11-26T10:00:00.000Z", rows_used: 412, threshold: 0.62, model_active: true, target_precision: 0.95,
    sources: {
      rule: { coverage: 0.12, precision: 1, recall: 0.12 },
      merchant: { coverage: 0.55, precision: 0.943, recall: 0.52 },
      model: { coverage: 0.2, precision: 0.9, recall: 0.18 },
      combined: { coverage: 0.87, precision: 0.951, recall: 0.827 },
    },
    status: "trained", last_error: null, ...extra,
  };
}

function stub(role: "admin" | "member", q = quality(), retrain: { status: number; body: unknown } = { status: 200, body: quality({ rows_used: 413 }) }, flags?: string[]) {
  const fetchMock = vi.fn(async (input: string) => {
    const url = String(input);
    if (url === "/api/me") return { ok: true, status: 200, json: async () => me(role, flags) };
    if (url === "/api/categorization/quality") return { ok: true, status: 200, json: async () => q };
    if (url === "/api/categorization/retrain") return { ok: retrain.status < 400, status: retrain.status, headers: new Headers(), json: async () => retrain.body };
    return { ok: true, status: 200, json: async () => [] };
  });
  vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

const renderPage = () => render(<MemoryRouter><CategorizationQuality /></MemoryRouter>);

describe("Categorization quality", () => {
  it("shows status, the model and a per-source table in percentages", async () => {
    stub("admin");
    renderPage();
    expect(await screen.findByText("Trained")).toBeInTheDocument();
    expect(screen.getByText("412")).toBeInTheDocument();
    expect(screen.getByText("Target precision").nextElementSibling).toHaveTextContent("95%");
    expect(screen.getByText(/The model is on\. It fills in a category only when it is at least 62% sure/)).toBeInTheDocument();
    expect(screen.getByText(/replaying your own history in date order/)).toBeInTheDocument();

    const merchant = screen.getByText("Merchant history").closest("tr") as HTMLElement;
    expect(within(merchant).getAllByRole("cell").map((c) => c.textContent)).toEqual(["Merchant history", "55%", "94%", "52%"]);
    const combined = screen.getByText("Combined").closest("tr") as HTMLElement;
    expect(within(combined).getAllByRole("cell").map((c) => c.textContent)).toEqual(["Combined", "87%", "95%", "83%"]);
  });

  it("shows a dash for accuracy when a source applied nothing", async () => {
    const q = quality();
    stub("admin", { ...q, sources: { ...q.sources, model: { coverage: 0, precision: 0, recall: 0 } } });
    renderPage();
    const model = (await screen.findByText("Model")).closest("tr") as HTMLElement;
    expect(within(model).getAllByRole("cell").map((c) => c.textContent)).toEqual(["Model", "0%", "—", "—"]);
  });

  it("explains why the model is off with too little history", async () => {
    stub("member", quality({ rows_used: 40, model_active: false, threshold: null }));
    renderPage();
    expect(await screen.findByText(/needs at least 100 categorized transactions \(40 so far\)/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /retrain now/i })).not.toBeInTheDocument();
    expect(screen.getByText("Only a household admin can retrain.")).toBeInTheDocument();
  });

  it("retrains, and says how long to wait when throttled", async () => {
    const fetchMock = stub("admin");
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: /retrain now/i }));
    expect(await screen.findByText("Retrained.")).toBeInTheDocument();
    expect(screen.getByText("413")).toBeInTheDocument();

    fetchMock.mockImplementation(async (input: string) => {
      if (String(input) === "/api/categorization/retrain") {
        return { ok: false, status: 429, headers: new Headers(), json: async () => ({ code: "retrain_throttled", retry_after_seconds: 420 }) };
      }
      return { ok: true, status: 200, json: async () => [] };
    });
    fireEvent.click(screen.getByRole("button", { name: /retrain now/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Retrained recently. Try again in 7 minutes.");
  });

  it("always offers Retrain now on this Mac (no feature flag)", async () => {
    stub("admin", quality(), undefined, []);
    renderPage();
    expect(await screen.findByRole("button", { name: /retrain now/i })).toBeInTheDocument();
  });

  it("hides Retrain now for a member even with the flag", async () => {
    stub("member");
    renderPage();
    expect(await screen.findByText("Trained")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /retrain now/i })).not.toBeInTheDocument();
  });
});
