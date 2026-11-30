import { mulberry32 } from "@balance/core";

// A seeded, realistic household for categorization tests: ~30 merchants in
// card/checking descriptor styles (store numbers, cities, processor
// prefixes), recurring bills, salary, and a little labeling noise. Category
// keys are names; tests map them to the ids they create.

export const FIXTURE_CATEGORIES = {
  Groceries: "expense",
  Restaurants: "expense",
  Coffee: "expense",
  Gas: "expense",
  Utilities: "expense",
  "Phone & Internet": "expense",
  Rent: "expense",
  Shopping: "expense",
  Subscriptions: "expense",
  Pharmacy: "expense",
  Rideshare: "expense",
  Gym: "expense",
  Salary: "income",
} as const;

export type FixtureCategory = keyof typeof FIXTURE_CATEGORIES;

export interface FixtureRow {
  date: string; // YYYY-MM-DD
  description: string;
  amountCents: number; // signed: negative = money out
  category: FixtureCategory | null; // the true category; null for a merchant never seen before
}

type Rng = () => number;
const int = (rng: Rng, lo: number, hi: number) => lo + Math.floor(rng() * (hi - lo + 1));
const pick = <T>(rng: Rng, xs: readonly T[]): T => xs[Math.floor(rng() * xs.length)];
const num = (rng: Rng, n: number) => String(int(rng, 10 ** (n - 1), 10 ** n - 1));

interface Merchant {
  category: FixtureCategory;
  perMonth: number; // expected rows a month
  descriptor: (rng: Rng) => string;
  amount: (rng: Rng) => number; // signed cents
}

const out = (lo: number, hi: number) => (rng: Rng) => -int(rng, lo * 100, hi * 100);
const fixed = (cents: number) => () => cents;

export const MERCHANTS: Merchant[] = [
  { category: "Groceries", perMonth: 4, descriptor: (r) => `WHOLE FOODS MARKET #${num(r, 5)} BROOKLYN NY`, amount: out(25, 180) },
  { category: "Groceries", perMonth: 3, descriptor: (r) => `TRADER JOE'S #${num(r, 3)} QPS`, amount: out(20, 110) },
  { category: "Groceries", perMonth: 2, descriptor: (r) => `KEY FOOD ${num(r, 4)} BROOKLYN`, amount: out(8, 60) },
  { category: "Restaurants", perMonth: 2, descriptor: (r) => `TST* LUCALI ${num(r, 6)}`, amount: out(40, 120) },
  { category: "Restaurants", perMonth: 2, descriptor: (r) => `SQ *ROBERTA'S PIZZA ${pick(r, ["BROOKLYN", "NEW YORK"])} NY`, amount: out(30, 90) },
  { category: "Restaurants", perMonth: 2, descriptor: (r) => `CHIPOTLE ${num(r, 4)}`, amount: out(11, 30) },
  { category: "Restaurants", perMonth: 1, descriptor: (r) => `DOORDASH*${pick(r, ["THAI", "SUSHI", "TACOS"])} ${num(r, 3)}`, amount: out(25, 70) },
  { category: "Coffee", perMonth: 6, descriptor: (r) => `STARBUCKS STORE ${num(r, 5)}`, amount: out(4, 12) },
  { category: "Coffee", perMonth: 4, descriptor: (r) => `SQ *BLUE BOTTLE COFFEE ${pick(r, ["DUMBO", "WILLIAMSBURG"])}`, amount: out(5, 14) },
  { category: "Gas", perMonth: 2, descriptor: (r) => `SHELL OIL ${num(r, 11)}`, amount: out(30, 70) },
  { category: "Gas", perMonth: 1, descriptor: (r) => `EXXONMOBIL ${num(r, 8)}`, amount: out(30, 65) },
  { category: "Utilities", perMonth: 1, descriptor: () => "CON ED OF NY INTELL CK", amount: out(60, 180) },
  { category: "Utilities", perMonth: 1, descriptor: () => "NATIONAL GRID NY UTILITY", amount: out(30, 120) },
  { category: "Phone & Internet", perMonth: 1, descriptor: () => "VERIZON WIRELESS PAYMENTS", amount: fixed(-8500) },
  { category: "Phone & Internet", perMonth: 1, descriptor: () => "SPECTRUM 855-707-7328 NY", amount: fixed(-6999) },
  { category: "Rent", perMonth: 1, descriptor: (r) => `ZELLE PAYMENT TO BROWNSTONE MGMT ${num(r, 10)}`, amount: fixed(-285000) },
  { category: "Shopping", perMonth: 3, descriptor: (r) => `AMAZON.COM*${num(r, 3)}AB${num(r, 2)} AMZN.COM/BILL WA`, amount: out(10, 150) },
  { category: "Shopping", perMonth: 1, descriptor: (r) => `TARGET T-${num(r, 4)} BROOKLYN NY`, amount: out(15, 120) },
  { category: "Subscriptions", perMonth: 1, descriptor: () => "NETFLIX.COM", amount: fixed(-1549) },
  { category: "Subscriptions", perMonth: 1, descriptor: () => "SPOTIFY USA", amount: fixed(-1199) },
  { category: "Subscriptions", perMonth: 1, descriptor: () => "APPLE.COM/BILL", amount: fixed(-299) },
  { category: "Pharmacy", perMonth: 1, descriptor: (r) => `CVS/PHARMACY #${num(r, 5)}`, amount: out(6, 45) },
  { category: "Pharmacy", perMonth: 0.5, descriptor: (r) => `WALGREENS #${num(r, 4)}`, amount: out(5, 30) },
  { category: "Rideshare", perMonth: 3, descriptor: (r) => `UBER *TRIP ${num(r, 4)} HELP.UBER.COM`, amount: out(9, 45) },
  { category: "Rideshare", perMonth: 1, descriptor: (r) => `LYFT *RIDE ${pick(r, ["MON", "TUE", "FRI", "SAT"])} ${num(r, 2)}`, amount: out(8, 35) },
  { category: "Gym", perMonth: 1, descriptor: () => "EQUINOX #133 NEW YORK", amount: fixed(-26000) },
  { category: "Salary", perMonth: 2, descriptor: (r) => `ACME CORP PAYROLL PPD ID: ${num(r, 10)}`, amount: fixed(412500) },
];

// Merchants the household has never used: imports of these must stay
// uncategorized.
export const NOVEL_DESCRIPTORS = [
  "ZORBLAX GADGETS 4411 PORTLAND OR",
  "QUIXOTIC LLAMA FARM STAND",
  "PT* VELOXIMETRICS SOFTWARE",
  "HARBORVIEW MARINA FUEL DOCK 7",
];

function shift(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// `days` days of history ending the day before `end` (exclusive). Each
// row's label is replaced by a random other expense category with
// probability `noise`.
export function generateFixtureHistory(opts: { end: string; days: number; seed?: number; noise?: number }): FixtureRow[] {
  const rng = mulberry32(opts.seed ?? 7);
  const noise = opts.noise ?? 0.03;
  const expense = (Object.keys(FIXTURE_CATEGORIES) as FixtureCategory[]).filter((c) => FIXTURE_CATEGORIES[c] === "expense");
  const rows: FixtureRow[] = [];
  for (let d = opts.days; d >= 1; d--) {
    const date = shift(opts.end, -d);
    for (const m of MERCHANTS) {
      if (rng() >= m.perMonth / 30) continue;
      const truth = m.category;
      const label = truth !== "Salary" && rng() < noise ? pick(rng, expense.filter((c) => c !== truth)) : truth;
      rows.push({ date, description: m.descriptor(rng), amountCents: m.amount(rng), category: label });
    }
  }
  return rows;
}

// Fresh bank rows between `from` and `to` (inclusive): one or more per
// merchant plus the novel merchants, with their true categories.
export function generateFixtureImport(opts: { from: string; days: number; seed?: number }): FixtureRow[] {
  const rng = mulberry32(opts.seed ?? 99);
  const rows: FixtureRow[] = [];
  for (const [i, m] of MERCHANTS.entries()) {
    const n = m.perMonth >= 3 ? 2 : 1;
    for (let k = 0; k < n; k++) {
      rows.push({ date: shift(opts.from, (i + k) % opts.days), description: m.descriptor(rng), amountCents: m.amount(rng), category: m.category });
    }
  }
  for (const [i, d] of NOVEL_DESCRIPTORS.entries()) {
    rows.push({ date: shift(opts.from, i % opts.days), description: d, amountCents: -int(rng, 1000, 9000), category: null });
  }
  return rows;
}
