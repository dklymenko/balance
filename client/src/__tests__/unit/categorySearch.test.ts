import { describe, it, expect } from "vitest";
import { rankCategoryGroups, rankCategoryMatches } from "@/lib/categorySearch";

const CATS = [
  { id: 1, name: "Baby", parent_id: null },
  { id: 2, name: "Food", parent_id: null },
  { id: 3, name: "Baby food", parent_id: 1 },
  { id: 4, name: "Seafood", parent_id: null },
  { id: 5, name: "Fast food", parent_id: 2 },
  { id: 6, name: "Food court", parent_id: 1 },
  { id: 7, name: "Diapers", parent_id: 1 },
];

describe("rankCategoryMatches", () => {
  it("ranks top-level before sub-categories, prefix before substring, then A–Z", () => {
    expect(rankCategoryMatches(CATS, "food").map((m) => m.label)).toEqual([
      "Food", "Seafood", "Baby › Food court", "Baby › Baby food", "Food › Fast food",
    ]);
  });

  it("is case-insensitive and ignores surrounding spaces", () => {
    expect(rankCategoryMatches(CATS, "  FOOD ")[0].category.id).toBe(2);
  });

  it("keeps sub-categories reachable through their parent's name, after own-name matches", () => {
    expect(rankCategoryMatches(CATS, "baby").map((m) => m.label)).toEqual([
      "Baby", "Baby › Baby food", "Baby › Diapers", "Baby › Food court",
    ]);
  });

  it("resolves parents that are not offered themselves", () => {
    const [match] = rankCategoryMatches([CATS[2]], "baby food", CATS);
    expect(match.label).toBe("Baby › Baby food");
  });
});

describe("rankCategoryGroups", () => {
  const groups = [
    { parent: CATS[0], children: [CATS[2], CATS[6], CATS[5]] },
    { parent: CATS[1], children: [CATS[4]] },
    { parent: CATS[3], children: [] },
  ];

  it("orders groups whose parent matches first, then groups matching only via a child", () => {
    const ranked = rankCategoryGroups(groups, "food");
    expect(ranked.map((g) => g.parent.name)).toEqual(["Food", "Seafood", "Baby"]);
    expect(ranked[2].children.map((c) => c.name)).toEqual(["Food court", "Baby food"]);
  });

  it("returns the groups unchanged without a query", () => {
    expect(rankCategoryGroups(groups, " ")).toBe(groups);
  });
});
