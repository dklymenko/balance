import { describe, expect, it } from "vitest";
import { guessOrderCategory, wholeFoodsDescription } from "@/lib/wholeFoods";
import type { Prediction } from "@/lib/categorization";

// A Whole Foods order saved in one category: its description, and the
// category its items' predictions agree on.

const prediction = (category_id: number | null, alternatives: [number, number][] = []): Prediction => ({
  category_id, source: category_id ? "model" : null, confidence: category_id ? 0.9 : 0, rule_id: null,
  alternatives: alternatives.map(([id, p]) => ({ category_id: id, p })),
});
const items = (...cents: number[]) => cents.map(priceCents => ({ priceCents }));
const all = () => true;

describe("wholeFoodsDescription", () => {
  it("names the first two items and counts the rest", () => {
    expect(wholeFoodsDescription([{ title: "Bananas" }])).toBe("Whole Foods: Bananas");
    expect(wholeFoodsDescription([{ title: "Bananas" }, { title: "Milk" }])).toBe("Whole Foods: Bananas and Milk");
    expect(wholeFoodsDescription([{ title: "Bananas" }, { title: "Milk" }, { title: "Eggs" }, { title: "Bread" }]))
      .toBe("Whole Foods: Bananas, Milk and 2 more");
    expect(wholeFoodsDescription([])).toBe("Whole Foods Market");
  });

  it("shortens long item titles", () => {
    const long = "365 by Whole Foods Market, Organic Old Fashioned Rolled Oats, Gluten Free, 18 oz Canister";
    expect(wholeFoodsDescription([{ title: long }]))
      .toBe("Whole Foods: 365 by Whole Foods Market, Organic Old Fashioned Rolled Oats, Gluten Free, 18 oz…");
  });
});

describe("guessOrderCategory", () => {
  it("picks the category confident predictions give more than half the amount", () => {
    expect(guessOrderCategory(items(600, 300, 100), [prediction(7), prediction(3), prediction(null)], all).agreed).toBe(7);
    // Most items, but not most of the amount.
    expect(guessOrderCategory(items(100, 100, 900), [prediction(7), prediction(7), prediction(null)], all).agreed).toBeNull();
  });

  it("ignores categories that don't fit the charge", () => {
    expect(guessOrderCategory(items(900, 100), [prediction(9), prediction(7)], id => id !== 9).agreed).toBeNull();
  });

  it("ranks up to three suggestions by amount from predictions and alternatives", () => {
    const { agreed, suggestions } = guessOrderCategory(
      items(400, 300, 300, 100),
      [prediction(null, [[1, 0.5], [2, 0.4]]), prediction(3), prediction(null, [[4, 0.9]]), prediction(null, [[5, 0.9]])],
      all,
    );
    expect(agreed).toBeNull();
    expect(suggestions).toEqual([3, 4, 1]);
  });
});
