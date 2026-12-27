import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import Categories from "@/pages/Categories";

afterEach(() => vi.unstubAllGlobals());

describe("Categories failure handling", () => {
  it("shows an explicit error when categories cannot be loaded", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/categories") return { ok: false, status: 500, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => [] };
    }) as unknown as typeof fetch);

    render(<Categories />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load categories");
    await waitFor(() => expect(screen.queryByText("Loading…")).not.toBeInTheDocument());
  });

  it("keeps a duplicate label in the form and surfaces the server message", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/tags" && init?.method === "POST") {
        return { ok: false, status: 409, json: async () => ({ error: "A tag with this name already exists" }) };
      }
      return { ok: true, status: 200, json: async () => [] };
    }) as unknown as typeof fetch);

    render(<Categories />);
    const input = await screen.findByPlaceholderText(/New label/i);
    fireEvent.change(input, { target: { value: "reviewed" } });
    const form = input.closest("form");
    fireEvent.submit(form!);

    expect(await screen.findByRole("alert")).toHaveTextContent("A tag with this name already exists");
    expect(input).toHaveValue("reviewed");
  });
});

describe("Categories accessibility", () => {
  it("names the optional parent selector", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => [] })) as unknown as typeof fetch);

    render(<Categories />);
    await waitFor(() => expect(screen.queryByText("Loading…")).not.toBeInTheDocument());
    fireEvent.click(screen.getAllByRole("button", { name: "Add" })[0]);

    expect(screen.getByRole("combobox", { name: "Parent (optional)" })).toBeInTheDocument();
  });

  it("shows category-save failures inside the open dialog", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        return { ok: false, status: 409, json: async () => ({ error: "Synthetic category conflict" }) };
      }
      return { ok: true, status: 200, json: async () => [] };
    }) as unknown as typeof fetch);

    render(<Categories />);
    await waitFor(() => expect(screen.queryByText("Loading…")).not.toBeInTheDocument());
    fireEvent.click(screen.getAllByRole("button", { name: "Add" })[0]);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Groceries" } });
    fireEvent.submit(screen.getByRole("button", { name: "Save" }).closest("form")!);

    expect(await screen.findByRole("alert")).toHaveTextContent("Synthetic category conflict");
    expect(screen.getByRole("dialog", { name: "Add Category" })).toBeInTheDocument();
  });
});

describe("Categories rename", () => {
  const cats = [
    { id: 1, name: "Food", parent_id: null, kind: "expense" },
    { id: 2, name: "Cafe", parent_id: 1, kind: "expense" },
    { id: 3, name: "Groceries", parent_id: 1, kind: "expense" },
  ];

  function stub(onPatch: (url: string, body: unknown) => { ok: boolean; status: number; json: () => Promise<unknown> }) {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "PATCH") return onPatch(url, JSON.parse(String(init.body)));
      if (url === "/api/categories") return { ok: true, status: 200, json: async () => cats };
      return { ok: true, status: 200, json: async () => [] };
    });
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
    return fetchMock;
  }

  it("changes report inclusion independently of the category kind and name", async () => {
    const fetchMock = stub(() => ({ ok: true, status: 200, json: async () => ({}) }));
    render(<Categories />);
    fireEvent.click(await screen.findByRole("checkbox", { name: "Exclude Food from reports" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/categories/1", expect.objectContaining({
      method: "PATCH", body: JSON.stringify({ exclude_from_reports: true }),
    })));
  });

  it("renames a top-level category through PATCH", async () => {
    const fetchMock = stub(() => ({ ok: true, status: 200, json: async () => ({}) }));
    render(<Categories />);
    fireEvent.click(await screen.findByRole("button", { name: "Rename category Food" }));
    const input = screen.getByLabelText("Name");
    expect(input).toHaveValue("Food");
    fireEvent.change(input, { target: { value: " Food & Drink " } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/categories/1", expect.objectContaining({
      method: "PATCH", body: JSON.stringify({ name: "Food & Drink" }),
    })));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("blocks a name a sibling sub-category already has, without calling the server", async () => {
    const fetchMock = stub(() => ({ ok: true, status: 200, json: async () => ({}) }));
    render(<Categories />);
    fireEvent.click(await screen.findByText("Food"));
    fireEvent.click(await screen.findByRole("button", { name: "Rename category Cafe" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "groceries" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent('A category named "Groceries" already exists here.');
    expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "PATCH")).toBe(false);
    expect(screen.getByLabelText("Name")).toHaveAttribute("maxLength", "200");
  });

  it("shows the server's message when the rename fails", async () => {
    stub(() => ({ ok: false, status: 409, json: async () => ({ error: "Synthetic rename conflict" }) }));
    render(<Categories />);
    fireEvent.click(await screen.findByRole("button", { name: "Rename category Food" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Meals" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Synthetic rename conflict");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });
});

it("shows direct usage and requires a preview before confirming the historical move", async () => {
  const calls: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    let result: unknown = [];
    if (url === "/api/categories") result = [
      { id: 1, name: "Cafe", parent_id: null },
      { id: 2, name: "Dining", parent_id: null, exclude_from_reports: true },
    ];
    if (url.endsWith("/usage")) result = { rows: [{ id: 1, recent: 3, total: 7 }] };
    if (url.endsWith("/remap")) {
      calls.push(JSON.parse(String(init?.body)));
      result = { count: 7, parts: 2, unreviewed: 1, version: "preview", source: "Cafe", target: "Dining" };
    }
    return { ok: true, status: 200, json: async () => result };
  }));
  render(<Categories />);
  await screen.findByText("Cafe");
  fireEvent.click(screen.getByRole("button", { name: "Review usage" }));
  expect(await screen.findByText("3 in 365 days · 7 all time")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Move transactions from Cafe" }));
  fireEvent.change(screen.getByRole("combobox", { name: /Destination category/ }), { target: { value: "2" } });
  fireEvent.click(screen.getByRole("button", { name: "Preview move" }));
  expect(await screen.findByText(/Report totals may change/)).toBeInTheDocument();
  expect(calls).toEqual([{ mode: "preview", from: 1, to: 2 }]);
  fireEvent.click(screen.getByRole("button", { name: "Confirm move" }));
  expect(await screen.findByText(/Moved 7 transactions/)).toBeInTheDocument();
  expect(calls[1]).toEqual({ mode: "apply", from: 1, to: 2, version: "preview" });
});
