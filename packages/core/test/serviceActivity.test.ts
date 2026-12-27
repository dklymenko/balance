import { expect, it } from "vitest";
import { namedService, isSubscriptionCategory } from "../src/index.js";

it("identifies services independently of their spending category", () => {
  const services = ["NETFLIX.COM", "Google *YouTubePremium", "AMZN PRIME*4567", "Disney Plus", "APPLE TV+"];
  expect(services.map((s) => namedService(s)?.name)).toEqual(["Netflix", "YouTube", "Amazon Prime", "Disney+", "Apple TV"]);
  expect(namedService("APPLE.COM/BILL")).toBeNull();
  expect(namedService("Amazon marketplace")).toBeNull();
});

it("recognizes AI and hosting providers across billing descriptors", () => {
  expect(namedService("OPENAI *CHATGPT SUBSCR")?.key).toBe("openai");
  expect(namedService("Claude.ai Pro")).toEqual(namedService("ANTHROPIC*CLAUDE"));
  expect(namedService("DIGITAL OCEAN 8932")?.key).toBe("digitalocean");
  expect(namedService("AMAZON WEB SERVICES")).toEqual(namedService("AWS EMEA"));
  expect(isSubscriptionCategory("AI services")).toBe(true);
  expect(isSubscriptionCategory("Web Hosting")).toBe(true);
  expect(isSubscriptionCategory("Travel by Air")).toBe(false);
});
