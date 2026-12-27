import { expect, it } from "vitest";
import { namedService, serviceActivity } from "../src/index.js";

it("keeps separately named services in one category, even before cadence is known", () => {
  const rows = ["NETFLIX.COM", "Google *YouTubePremium", "AMZN PRIME*4567", "Disney Plus", "APPLE TV+", "Netflix Los Gatos"].map(
    (description, id) => ({ description, id, date: "2026-11-20", category_name: "Streaming", amount_usd: 1000 }));
  const services = serviceActivity(rows, "2026-12-01");
  expect(services.map((s) => s.name).sort()).toEqual(["Amazon Prime", "Apple TV", "Disney+", "Netflix", "YouTube"]);
  expect(services[0]).toMatchObject({ name: "Netflix", total_cents: 2000 });
  expect(services[0].charges.map((c) => c.id)).toEqual([5, 0]);
});

it("does not infer a plan from generic billing, pending holds or excluded dates", () => {
  expect(namedService("APPLE.COM/BILL")).toBeNull();
  expect(namedService("Amazon marketplace")).toBeNull();
  const row = { description: "Local music", id: 1, date: "2026-11-20", category_name: "Subscriptions", amount_usd: 1500 };
  expect(serviceActivity([row, { ...row, pending: true }, { ...row, date: "2025-11-01" }, { ...row, date: "2027-01-01" }],
    "2026-12-01").map((s) => s.total_cents)).toEqual([1500]);
});
