import { describe, expect, it } from "vitest";
import { merchantKey } from "../src/index.js";

// Realistic Chase / BofA / Wells / Amex descriptors. Each group is one
// merchant: its variants must share a key, and no two groups may.
const GROUPS: [string, string[]][] = [
  ["starbucks", [
    "STARBUCKS STORE 05678 SEATTLE WA",
    "STARBUCKS #05678 SEATTLE WA",
    "CHECKCARD 1123 STARBUCKS STORE 05678 SEATTLE WA 24692163327100012345678",
    "PURCHASE AUTHORIZED ON 11/23 STARBUCKS #1234 NEW YORK NY S582327772392934 CARD 4321",
    "APLPAY STARBUCKS 800-782-7282 WA",
  ]],
  ["trader joes", ["TRADER JOE'S #552 BROOKLYN NY", "TRADER JOE S #552 QPS BROOKLYN NY", "POS DEBIT TRADER JOES #552"]],
  ["blue bottle coffee", ["SQ *BLUE BOTTLE COFFEE Oakland CA", "BLUE BOTTLE COFFEE #12 OAKLAND CA", "SQ*BLUE BOTTLE COFFEE SAN FRANCISCO CA"]],
  ["lucky dragon kitchen", ["TST* LUCKY DRAGON KITCHEN NEW YORK NY", "TST*LUCKY DRAGON KITCHEN"]],
  ["amazon", [
    "AMZN Mktp US*2K4L12345",
    "Amazon.com*RT5Y78KL0 Amzn.com/bill WA",
    "AMAZON MKTPLACE PMTS AMZN.COM/BILL WA",
    "AMZN MKTP US*MB1TY7Q22 SEATTLE WA",
  ]],
  ["netflix", ["NETFLIX.COM NETFLIX.COM CA", "NETFLIX.COM 866-579-7172 CA"]],
  ["spotify", ["PAYPAL *SPOTIFY 4029357733 CA", "SPOTIFY USA 877-7781161 NY"]],
  ["acme payroll", ["ACME CORP DES:PAYROLL ID:XXXXX12 INDN:DOE JOHN CO ID:1234567890 PPD", "ACME CORP PAYROLL PPD ID: 9876543210"]],
  ["shell oil", ["SHELL OIL 57444758505 HOUSTON TX", "SHELL OIL 12345678 BROOKLYN NY"]],
  ["chevron", ["CHEVRON 0091234 SAN JOSE CA", "CHEVRON 0204567 PALO ALTO CA"]],
  ["uber trip", ["UBER *TRIP HELP.UBER.COM CA", "UBER *TRIP 8005928996 CA"]],
  ["lyft ride", ["LYFT *RIDE SUN 9PM", "LYFT *RIDE FRI 11PM"]],
  ["target", ["TARGET T-1234 AUSTIN TX", "TARGET 00012345 BROOKLYN NY"]],
  ["home depot", ["THE HOME DEPOT #6789 BROOKLYN NY", "HOME DEPOT 6789"]],
  ["safeway", ["DEBIT CARD PURCHASE 03/14 SAFEWAY #1234 SAN FRANCISCO CA", "SAFEWAY STORE 1234 SAN FRANCISCO CA"]],
  ["allbirds", ["SP * ALLBIRDS", "SP ALLBIRDS ALLBIRDS.COM CA"]],
  ["madewell", ["PURCHASE AUTHORIZED ON 01/06 MADEWELL 273-914-8664 NY S699929322094164 CARD 4821", "MADEWELL #123 NEW YORK NY"]],
  ["cvs pharmacy", ["CVS/PHARMACY #01234 BROOKLYN NY", "CVS/PHARMACY #05015 BROOKLYN NY"]],
];

describe("merchantKey", () => {
  for (const [key, variants] of GROUPS) {
    it(`collapses ${variants.length} variants to "${key}"`, () => {
      for (const v of variants) expect(merchantKey(v), v).toBe(key);
    });
  }

  it("keeps different merchants apart", () => {
    const keys = GROUPS.map(([k]) => k);
    expect(new Set(keys).size).toBe(keys.length);
    expect(merchantKey("AMAZON PRIME*2K3JD8")).toBe("amazon prime");
    expect(merchantKey("WALGREENS #1234")).not.toBe(merchantKey("CVS/PHARMACY #01234"));
    expect(merchantKey("WHOLE FOODS MARKET #10234 BROOKLYN NY")).toBe("whole foods market");
    expect(merchantKey("7-ELEVEN 34567 DALLAS TX")).toBe("7 eleven");
    expect(merchantKey("AT&T *PAYMENT 800-331-0500 TX")).toBe("att");
  });

  it("keeps at most three words and handles empty input", () => {
    expect(merchantKey("THE LITTLE OLD CORNER BAKERY #12 BROOKLYN NY")).toBe("little old corner");
    expect(merchantKey("")).toBe("");
    expect(merchantKey("   #1234 ")).toBe("");
  });
});
