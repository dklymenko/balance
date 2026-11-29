// Seeded synthetic ledger of a US household (Brooklyn, NY): ~3 years of
// card, checking and Amex rows in Chase / BofA / Amex descriptor styles.
// Not a test file itself; the categorize tests import it.
import { mulberry32, type CatTx } from "../src/index.js";

export const CAT = {
  groceries: 1,
  restaurants: 2,
  coffee: 3,
  gas: 4,
  utilities: 5,
  phoneInternet: 6,
  rent: 7,
  salary: 8,
  shopping: 9,
  household: 10,
  subscriptions: 11,
  pharmacy: 12,
  rideshare: 13,
  entertainment: 14,
  insurance: 15,
  gym: 16,
  interest: 17,
} as const;

export const INCOME_IDS = [CAT.salary, CAT.interest];
export const EXPENSE_IDS = Object.values(CAT).filter((id) => !(INCOME_IDS as number[]).includes(id));

const CHECKING = 1;
const CHASE_CARD = 2;
const AMEX = 3;

export interface SynthTx extends CatTx {
  trueCategoryId: number | null; // the label before noise; null for transfers
}

type Rng = () => number;

const pick = <T>(rng: Rng, xs: readonly T[]): T => xs[Math.floor(rng() * xs.length)];
const int = (rng: Rng, lo: number, hi: number) => lo + Math.floor(rng() * (hi - lo + 1));
const cents = (rng: Rng, lo: number, hi: number) => -int(rng, Math.round(lo * 100), Math.round(hi * 100));
const digits = (rng: Rng, n: number) => Array.from({ length: n }, () => int(rng, 0, 9)).join("");
const mmdd = (date: string) => `${date.slice(5, 7)}/${date.slice(8, 10)}`;

function poisson(rng: Rng, lambda: number): number {
  const l = Math.exp(-lambda);
  let k = 0;
  let p = 1;
  do {
    k++;
    p *= rng();
  } while (p > l);
  return k - 1;
}

// How each account's statement wraps a card descriptor.
function onAccount(rng: Rng, account: number, date: string, descriptor: string): string {
  if (account === CHECKING) {
    return rng() < 0.5
      ? `CHECKCARD ${mmdd(date).replace("/", "")} ${descriptor} ${digits(rng, 23)}`
      : `PURCHASE AUTHORIZED ON ${mmdd(date)} ${descriptor} S${digits(rng, 15)} CARD 4821`;
  }
  if (account === AMEX && rng() < 0.3) return `APLPAY ${descriptor}`;
  return descriptor;
}

interface Merchant {
  category: number | ((rng: Rng) => number);
  perMonth: number;
  descriptor: (rng: Rng, date: string) => string;
  amount: (rng: Rng, date: string) => number;
  accounts?: number[];
  wrap?: boolean; // card purchase: account-specific wrapping applies
  day?: (rng: Rng) => number;
}

const TJ_STORES = ["#552 BROOKLYN NY", "#561 NEW YORK NY", "#552 QPS BROOKLYN NY"];
const card = { accounts: [CHECKING, CHASE_CARD, CHASE_CARD, AMEX], wrap: true };

const RESTAURANT_WORDS = {
  first: ["LUCKY", "GOLDEN", "RED", "BLUE", "LITTLE", "OLD", "GREEN", "SILVER", "HAPPY", "WILD", "SUNNY", "URBAN", "NORTH", "ROYAL", "SPICY", "SMOKY"],
  second: ["DRAGON", "OAK", "LANTERN", "FORK", "SPOON", "BASIL", "PEPPER", "TIGER", "HARBOR", "GARDEN", "LOTUS", "BRICK", "OLIVE", "MAPLE", "FIG", "SAGE"],
  kind: ["KITCHEN", "GRILL", "PIZZA", "TAQUERIA", "SUSHI", "THAI", "RAMEN", "BISTRO", "DINER", "TAVERN", "BURGERS", "NOODLE BAR", "BBQ", "TRATTORIA", "CANTINA"],
  prefix: ["TST* ", "TST*", "SQ *", "", "", "DD *DOORDASH "],
};

function restaurants(rng: Rng): Merchant[] {
  const out: Merchant[] = [];
  const names = new Set<string>();
  while (names.size < 160) {
    names.add(`${pick(rng, RESTAURANT_WORDS.first)} ${pick(rng, RESTAURANT_WORDS.second)} ${pick(rng, RESTAURANT_WORDS.kind)}`);
  }
  [...names].forEach((name, i) => {
    const prefix = pick(rng, RESTAURANT_WORDS.prefix);
    const city = pick(rng, ["BROOKLYN NY", "NEW YORK NY", ""]);
    // A few favourites, a long tail of one-off places.
    out.push({
      category: CAT.restaurants,
      perMonth: i < 8 ? 0.8 : 9 / 152,
      descriptor: () => `${prefix}${name}${city ? ` ${city}` : ""}`.trim(),
      amount: (r) => cents(r, 14, 95),
      ...card,
    });
  });
  for (const chain of ["CHIPOTLE {n}", "SHAKE SHACK #{n}", "SWEETGREEN {n}", "JOE'S PIZZA #{n}"]) {
    out.push({
      category: CAT.restaurants,
      perMonth: 0.7,
      descriptor: (r) => `${chain.replace("{n}", digits(r, 4))} NEW YORK NY`,
      amount: (r) => cents(r, 10, 28),
      ...card,
    });
  }
  return out;
}

function shops(rng: Rng): Merchant[] {
  const brands = ["ALLBIRDS", "WARBY PARKER", "BROOKLINEN", "EVERLANE", "BONOBOS", "GLOSSIER", "AWAY", "CASPER", "PARACHUTE",
    "OUTDOOR VOICES", "MEJURI", "ROTHYS", "QUINCE", "BOMBAS", "MADEWELL", "UNIQLO USA", "PATAGONIA", "REI", "ETSY", "ZARA USA"];
  return brands.map((b) => ({
    category: CAT.shopping,
    perMonth: 0.06 + rng() * 0.05,
    descriptor: (r: Rng) => pick(r, [`SP * ${b}`, `SP ${b}`, `PAYPAL *${b.replace(/ /g, "")}`, `${b} ${digits(r, 3)}-${digits(r, 3)}-${digits(r, 4)} NY`]),
    amount: (r: Rng) => cents(r, 25, 220),
    ...card,
  }));
}

function household(rng: Rng, start: string): Merchant[] {
  void start;
  const salary = (date: string) => 312_500 + 9_000 * (Number(date.slice(0, 4)) - 2023);
  return [
    // Groceries: four chains with descriptor variants.
    { category: CAT.groceries, perMonth: 4, descriptor: (r) => `TRADER JOE'S ${pick(r, TJ_STORES)}`.replace("JOE'S #552 QPS", "JOE S #552 QPS"), amount: (r) => cents(r, 25, 140), ...card },
    { category: CAT.groceries, perMonth: 2.5, descriptor: (r) => pick(r, [`WHOLE FOODS MARKET #10234 BROOKLYN NY`, `WHOLEFDS BKN 10234`, `WHOLE FOODS MKT #10391 NEW YORK NY`]), amount: (r) => cents(r, 20, 160), ...card },
    { category: CAT.groceries, perMonth: 2.5, descriptor: (r) => `KEY FOOD SUPERMARKET ${pick(r, ["0123", "0457"])} BROOKLYN NY`, amount: (r) => cents(r, 12, 90), ...card },
    { category: (r) => (r() < 0.7 ? CAT.groceries : CAT.household), perMonth: 1, descriptor: (r) => `COSTCO WHSE #${pick(r, ["0123", "1049"])} BROOKLYN NY`, amount: (r) => cents(r, 60, 320), ...card },
    // Coffee.
    { category: CAT.coffee, perMonth: 6, descriptor: (r) => pick(r, [`STARBUCKS STORE ${digits(r, 5)} BROOKLYN NY`, `STARBUCKS #${digits(r, 5)} NEW YORK NY`, `STARBUCKS 800-782-7282 WA`]), amount: (r) => pick(r, [-475, -525, -595, -650, -385]), ...card },
    { category: CAT.coffee, perMonth: 2, descriptor: (r) => pick(r, [`SQ *BLUE BOTTLE COFFEE Brooklyn NY`, `BLUE BOTTLE COFFEE #12 NEW YORK NY`]), amount: (r) => cents(r, 4, 9), ...card },
    { category: CAT.coffee, perMonth: 1.5, descriptor: (r) => `DUNKIN #${digits(r, 6)} Q35 BROOKLYN NY`, amount: (r) => cents(r, 2.5, 9), ...card },
    // Gas.
    { category: CAT.gas, perMonth: 1.5, descriptor: (r) => `SHELL OIL ${digits(r, 11)} BROOKLYN NY`, amount: (r) => cents(r, 28, 70), ...card },
    { category: CAT.gas, perMonth: 1, descriptor: (r) => `EXXONMOBIL ${digits(r, 8)} BROOKLYN NY`, amount: (r) => cents(r, 25, 65), ...card },
    // Bills from checking, recurring amounts.
    { category: CAT.utilities, perMonth: 1, descriptor: (r) => `CON ED OF NY DES:INTELL CK ID:${digits(r, 10)} INDN:DOE JANE CO ID:${digits(r, 10)} WEB`, amount: (r, d) => cents(r, ["06", "07", "08"].includes(d.slice(5, 7)) ? 140 : 70, ["06", "07", "08"].includes(d.slice(5, 7)) ? 210 : 120), accounts: [CHECKING], day: () => 18 },
    { category: CAT.utilities, perMonth: 1, descriptor: (r) => `NATIONAL GRID NY DES:UTILITYPAY ID:${digits(r, 9)} INDN:DOE JANE CO ID:${digits(r, 10)} PPD`, amount: (r, d) => cents(r, ["12", "01", "02"].includes(d.slice(5, 7)) ? 110 : 30, ["12", "01", "02"].includes(d.slice(5, 7)) ? 190 : 60), accounts: [CHECKING], day: () => 22 },
    { category: CAT.phoneInternet, perMonth: 1, descriptor: (r) => `VERIZON WIRELESS DES:PAYMENTREC ID:${digits(r, 12)} INDN:DOE JANE CO ID:${digits(r, 10)} WEB`, amount: () => -8_500, accounts: [CHECKING], day: () => 9 },
    { category: CAT.phoneInternet, perMonth: 1, descriptor: () => `SPECTRUM 855-707-7328 NY`, amount: () => -6_999, accounts: [CHASE_CARD], day: () => 3 },
    { category: CAT.rent, perMonth: 1, descriptor: (r) => `AVALON COMMUNITIES DES:RENT ID:${digits(r, 8)} INDN:DOE JANE CO ID:${digits(r, 10)} PPD`, amount: (_r, d) => -(245_000 + 7_500 * (Number(d.slice(0, 4)) - 2023)), accounts: [CHECKING], day: () => 1 },
    { category: CAT.insurance, perMonth: 1, descriptor: () => `GEICO *AUTO 800-841-3000 DC`, amount: () => -12_840, accounts: [CHASE_CARD], day: () => 12 },
    { category: CAT.gym, perMonth: 1, descriptor: () => `EQUINOX #142 NEW YORK NY`, amount: () => -26_000, accounts: [AMEX], day: () => 5 },
    // Income.
    { category: CAT.salary, perMonth: 1, descriptor: (r) => `ACME CORP DES:PAYROLL ID:${digits(r, 8)} INDN:DOE JANE CO ID:${digits(r, 10)} PPD`, amount: (_r, d) => salary(d), accounts: [CHECKING], day: () => 15 },
    { category: CAT.salary, perMonth: 1, descriptor: (r) => `ACME CORP DES:PAYROLL ID:${digits(r, 8)} INDN:DOE JANE CO ID:${digits(r, 10)} PPD`, amount: (_r, d) => salary(d), accounts: [CHECKING], day: () => 28 },
    { category: CAT.interest, perMonth: 1, descriptor: () => `INTEREST PAYMENT`, amount: (r) => int(r, 120, 900), accounts: [CHECKING], day: () => 28 },
    // Shopping and household.
    { category: (r) => (r() < 0.8 ? CAT.shopping : CAT.household), perMonth: 5, descriptor: (r) => pick(r, [`AMZN Mktp US*${digits(r, 3)}K${digits(r, 5)}`, `Amazon.com*${digits(r, 2)}T5Y${digits(r, 4)} Amzn.com/bill WA`, `AMAZON MKTPLACE PMTS AMZN.COM/BILL WA`]), amount: (r) => cents(r, 8, 140), ...card },
    { category: (r) => (r() < 0.5 ? CAT.shopping : CAT.household), perMonth: 1, descriptor: (r) => `TARGET ${digits(r, 8)} BROOKLYN NY`, amount: (r) => cents(r, 10, 160), ...card },
    { category: CAT.household, perMonth: 0.6, descriptor: (r) => pick(r, [`THE HOME DEPOT #6789 BROOKLYN NY`, `HOME DEPOT 6789`]), amount: (r) => cents(r, 15, 250), ...card },
    { category: CAT.household, perMonth: 0.25, descriptor: () => `IKEA BROOKLYN BROOKLYN NY`, amount: (r) => cents(r, 30, 400), ...card },
    // Subscriptions.
    { category: CAT.subscriptions, perMonth: 1, descriptor: (r) => pick(r, [`NETFLIX.COM NETFLIX.COM CA`, `NETFLIX.COM 866-579-7172 CA`]), amount: () => -1_549, accounts: [CHASE_CARD], day: () => 7 },
    { category: CAT.subscriptions, perMonth: 1, descriptor: (r) => pick(r, [`SPOTIFY USA 877-7781161 NY`, `PAYPAL *SPOTIFY 4029357733 CA`]), amount: () => -1_099, accounts: [AMEX], day: () => 11 },
    { category: CAT.subscriptions, perMonth: 1, descriptor: () => `APPLE.COM/BILL 866-712-7753 CA`, amount: (r) => pick(r, [-299, -999]), accounts: [CHASE_CARD], day: () => 20 },
    { category: CAT.subscriptions, perMonth: 1, descriptor: () => `HULU 877-8244858 CA`, amount: () => -799, accounts: [CHASE_CARD], day: () => 24 },
    // Health, rides, fun.
    { category: CAT.pharmacy, perMonth: 1.2, descriptor: (r) => pick(r, [`CVS/PHARMACY #0${digits(r, 4)} BROOKLYN NY`, `WALGREENS #${digits(r, 4)} BROOKLYN NY`, `DUANE READE #${digits(r, 5)} NEW YORK NY`]), amount: (r) => cents(r, 6, 60), ...card },
    { category: CAT.rideshare, perMonth: 3, descriptor: (r) => pick(r, [`UBER *TRIP HELP.UBER.COM CA`, `UBER *TRIP ${digits(r, 10)} CA`, `LYFT *RIDE ${pick(r, ["SUN", "FRI", "SAT"])} ${int(r, 1, 11)}PM`]), amount: (r) => cents(r, 9, 48), ...card },
    { category: CAT.entertainment, perMonth: 0.6, descriptor: (r) => pick(r, [`AMC ${int(r, 1000, 9999)} ONLINE KANSAS CITY MO`, `TICKETMASTER 800-653-8000 CA`, `STEAMGAMES.COM 4259522985 WA`]), amount: (r) => cents(r, 12, 120), ...card },
    ...restaurants(rng),
    ...shops(rng),
  ];
}

const TRANSFERS: { perMonth: number; descriptor: (rng: Rng, date: string) => string; amount: (rng: Rng) => number; account: number }[] = [
  { perMonth: 1, descriptor: (r, d) => `Online Transfer to SAV ...${digits(r, 4)} transaction#: ${digits(r, 11)} ${mmdd(d)}`, amount: (r) => -int(r, 200, 1000) * 100, account: CHECKING },
  { perMonth: 1, descriptor: (r) => `CHASE CREDIT CRD DES:AUTOPAY ID:${digits(r, 12)} INDN:DOE JANE CO ID:${digits(r, 10)} PPD`, amount: (r) => -int(r, 80_000, 300_000), account: CHECKING },
  { perMonth: 1, descriptor: (r) => `AMERICAN EXPRESS DES:ACH PMT ID:${digits(r, 5)} INDN:DOE JANE CO ID:${digits(r, 10)} CCD`, amount: (r) => -int(r, 30_000, 120_000), account: CHECKING },
];

function daysIn(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export interface SynthOptions {
  seed?: number;
  months?: number; // default 36
  startYear?: number; // default 2023
  noise?: number; // default 0.05: share of labels replaced by a random other category
}

export function generateHousehold(opts: SynthOptions = {}): SynthTx[] {
  const rng = mulberry32(opts.seed ?? 42);
  const months = opts.months ?? 36;
  const startYear = opts.startYear ?? 2023;
  const noise = opts.noise ?? 0.05;
  const merchants = household(rng, `${startYear}-01-01`);
  const all = Object.values(CAT) as number[];
  const out: SynthTx[] = [];
  for (let m = 0; m < months; m++) {
    const year = startYear + Math.floor(m / 12);
    const month = (m % 12) + 1;
    const dim = daysIn(year, month);
    const dateOf = (day: number) => `${year}-${String(month).padStart(2, "0")}-${String(Math.min(day, dim)).padStart(2, "0")}`;
    for (const mer of merchants) {
      const n = mer.day ? (rng() < mer.perMonth ? 1 : 0) : poisson(rng, mer.perMonth);
      for (let i = 0; i < n; i++) {
        const date = dateOf(mer.day ? mer.day(rng) : int(rng, 1, dim));
        const accounts = mer.accounts ?? [CHASE_CARD];
        const accountId = pick(rng, accounts);
        const descriptor = mer.descriptor(rng, date);
        const trueCategoryId = typeof mer.category === "function" ? mer.category(rng) : mer.category;
        const categoryId = rng() < noise ? pick(rng, all.filter((c) => c !== trueCategoryId)) : trueCategoryId;
        out.push({
          date,
          description: mer.wrap ? onAccount(rng, accountId, date, descriptor) : descriptor,
          amountCents: mer.amount(rng, date),
          accountId,
          categoryId,
          trueCategoryId,
        });
      }
    }
    for (const t of TRANSFERS) {
      const date = dateOf(int(rng, 1, dim));
      out.push({ date, description: t.descriptor(rng, date), amountCents: t.amount(rng), accountId: t.account, categoryId: null, trueCategoryId: null });
    }
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}
