import { describe, expect, it } from "vitest";
import { wholeFoodsMiss } from "@/components/AmazonImportMatch";

describe("wholeFoodsMiss", () => {
  const charge = { date: "2026-11-29", amount_fx: 96.59 };
  const order = (date: string, amount: number, read = true, noTotal = false) => ({ date, amount, read, noTotal });

  it("says why a Whole Foods charge has no match", () => {
    expect(wholeFoodsMiss(charge, [])).toBe("no Whole Foods order found");
    expect(wholeFoodsMiss(charge, [order("2026-11-29", 96.59)])).toBe("order found, but not all its items could be read");
    expect(wholeFoodsMiss(charge, [order("2026-11-28", 96.59, false)])).toBe("order found, but its details page didn't load");
    expect(wholeFoodsMiss(charge, [order("2026-11-29", 0, false, true)])).toBe("order nearby, but its total couldn't be read");
    expect(wholeFoodsMiss(charge, [order("2026-11-27", 41.1), order("2026-11-30", 12)])).toBe("no Whole Foods order of this amount (2 nearby)");
    expect(wholeFoodsMiss(charge, [order("2026-11-20", 96.59)])).toBe("no Whole Foods order found");
  });
});
