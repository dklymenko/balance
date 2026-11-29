// merchantKey: collapse a raw bank descriptor to a stable merchant key, so
// "SQ *BLUE BOTTLE COFFEE Oakland CA" and "BLUE BOTTLE COFFEE #12 OAKLAND CA"
// land on the same "blue bottle coffee". Stronger than normalizeMerchant
// (letters only): it also drops bank boilerplate, processor prefixes, store
// numbers, dates, phone numbers and the trailing city/state.
//
// The steps, in order:
//  1. lowercase; drop dates (mm/dd, mm/dd/yy[yy], yyyy-mm-dd) and phone numbers
//  2. repeatedly strip leading bank boilerplate (BANK_PREFIXES) and payment
//     processor prefixes (PROCESSOR_PREFIXES)
//  3. canonicalize Amazon's many descriptors to "amazon"
//  4. cut ACH trailers ("id:", "indn:", "ppd id:") and drop web suffixes
//     (.com, .net, ...); join "&" and apostrophes ("at&t" -> "att")
//  5. tokenize on non-alphanumerics; a store number ("#123", a 3+ digit run,
//     or a code with 3+ digits) ends the merchant name: everything after it
//     is location or reference noise. Split possessives ("joe s") are
//     re-joined and repeated words dropped.
//  6. drop a trailing 2-letter US state code; without a store number it also
//     drops the city word before it (plus a city prefix such as "san")
//  7. drop noise words (inc, llc, store, des, ...) and stray single letters
//  8. keep the first 3 words

// Leading bank boilerplate (Chase, BofA, Wells, Amex, credit unions). Each is
// matched at the start, after earlier steps removed dates.
const BANK_PREFIXES: RegExp[] = [
  /^(recurring )?purchase authorized on\b/,
  /^recurring (payment|debit)( authorized on)?\b/,
  /^(debit|credit|check) ?card (purchase|payment)( return)?( with pin)?\b/,
  /^card (purchase|payment)( return)?( with pin)?\b/,
  /^check ?card\b/,
  /^(pos|point of sale) (purchase|debit|withdrawal|refund)\b/,
  /^pos\b/,
  /^(visa|mc|mastercard) (purchase|debit)\b/,
  /^ach (debit|credit|pmt|payment|withdrawal|deposit)\b/,
  /^ach\b/,
  /^(electronic|online) (withdrawal|payment|pmt)\b/,
  /^(preauthorized|pre-authorized) (debit|credit)\b/,
  /^(debit|credit) purchase\b/,
  /^apl\s?pay\b/, // Amex / Apple Pay marker
  /^apple pay\b/,
  /^card\s+\d{4}\b/, // trailing "card 1234" left at the front after cuts
];

// Payment processors and aggregators that prefix the real merchant.
// "sq *" Square, "tst*" Toast, "pp*"/"paypal *" PayPal, "sp " Shopify,
// "py *" Paytrace, "dd *" DoorDash Drive, "clv*" Clover, "ic*" Instacart pay,
// "pin*"/"ckc*" small processors.
const PROCESSOR_PREFIXES: RegExp[] = [
  /^(sq|tst|tsq|pp|py|dd|clv|ic|ckc|pin|bt|fs|in) ?\*\s*/,
  /^paypal ?\*\s*/,
  /^sp ?\*\s*/,
  /^sp\s+/,
];

// Amazon descriptors: the part after "*" is an order id, so the merchant is
// simply Amazon ("amazon prime" stays distinct).
const AMAZON = /^(amzn mktp( us)?|amazon mktpl(ace)?( pmts)?|amazon\.com(\/bill)?|amzn\.com(\/bill)?|amazon com|amzn)\b\s*\*?/;

const US_STATES = new Set([
  "al", "ak", "az", "ar", "ca", "co", "ct", "de", "dc", "fl", "ga", "hi", "id", "il", "in", "ia",
  "ks", "ky", "la", "me", "md", "ma", "mi", "mn", "ms", "mo", "mt", "ne", "nv", "nh", "nj", "nm",
  "ny", "nc", "nd", "oh", "ok", "or", "pa", "ri", "sc", "sd", "tn", "tx", "ut", "vt", "va", "wa",
  "wv", "wi", "wy", "pr",
]);

// First words of common two-word US city names, dropped together with the
// city word when a trailing state code marks a location.
const CITY_PREFIXES = new Set([
  "san", "santa", "los", "las", "new", "st", "saint", "fort", "ft", "el", "palo", "salt", "long",
  "mountain", "north", "south", "east", "west", "grand", "port", "white", "jersey", "virginia",
  "oklahoma", "kansas", "baton", "colorado", "daly", "redwood", "walnut", "menlo", "culver", "beverly",
]);

// Words that carry no merchant identity.
const NOISE = new Set([
  "inc", "llc", "ltd", "corp", "co", "store", "stores", "str", "des", "usa", "us", "com", "www",
  "purchase", "pos", "debit", "ppd", "ccd", "web", "tel", "bill", "pmts", "mktp", "mktplace",
]);

const MAX_WORDS = 3;

// Store numbers, auth codes and order ids: 3+ digits, or a 6+ character
// code mixing letters and digits ("rt5yxkl0q").
function isNumberish(token: string): boolean {
  let digits = 0;
  for (let i = 0; i < token.length; i++) {
    const c = token.charCodeAt(i);
    if (c >= 48 && c <= 57) digits++;
  }
  return digits >= 3 || (digits >= 1 && digits < token.length && token.length >= 6);
}

export function merchantKey(description: string): string {
  let s = description.toLowerCase().replace(/\s+/g, " ").trim();

  // 1. dates and phone numbers
  s = s
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, " ")
    .replace(/\b\d{1,2}\/\d{1,2}(\/\d{2,4})?\b/g, " ")
    .replace(/\b\d{3}[-. ]\d{3}[-. ]?\d{4}\b/g, " ")
    .replace(/\b(mon|tue|wed|thu|fri|sat|sun) \d{1,2}(am|pm)\b/g, " ") // Lyft/Uber ride times
    .replace(/\s+/g, " ")
    .trim();

  // 2. bank boilerplate and processor prefixes, until nothing changes
  for (let changed = true; changed; ) {
    changed = false;
    for (const re of BANK_PREFIXES.concat(PROCESSOR_PREFIXES)) {
      const next = s.replace(re, "").replace(/^[\s*\-:]+/, "");
      if (next !== s) {
        s = next;
        changed = true;
      }
    }
  }

  // 3. Amazon
  s = s.replace(AMAZON, "amazon ");

  // 4. ACH trailers, web suffixes, joiners
  s = s
    .replace(/\s(ppd |ccd |web )?(co )?id:.*$/, "")
    .replace(/\sindn:.*$/, "")
    .replace(/\.(com|net|org|io|co)\b/g, " ")
    .replace(/[&'’`]/g, "")
    .replace(/#\s*[a-z]?\d+/g, " 000 ");

  // 5. tokens, cut at the first store number
  let tokens = s.split(/[^a-z0-9]+/).filter((t) => t.length > 0);
  const cut = tokens.findIndex((t, i) => i > 0 && isNumberish(t));
  let hadStoreNumber = false;
  if (cut > 0) {
    tokens = tokens.slice(0, cut);
    hadStoreNumber = true;
  }
  tokens = tokens.filter((t) => !isNumberish(t));

  // Banks split possessives ("trader joe s"); repeated words ("netflix com
  // netflix com", "uber trip help uber com") carry nothing new.
  const merged: string[] = [];
  for (const raw of tokens) {
    const t = raw === "amzn" ? "amazon" : raw;
    if (t === "s" && merged.length > 0) merged[merged.length - 1] += "s";
    else if (!merged.includes(t)) merged.push(t);
  }
  tokens = merged;

  // 6. trailing state, and the city before it unless a store number already
  // cut the location off ("madewell <phone> ny <ref>" keeps "madewell")
  if (tokens.length >= 2 && US_STATES.has(tokens[tokens.length - 1])) {
    tokens.pop();
    if (!hadStoreNumber && tokens.length >= 2) {
      tokens.pop();
      if (tokens.length >= 2 && CITY_PREFIXES.has(tokens[tokens.length - 1])) tokens.pop();
    }
  }

  // 7. noise words, stray letters, a leading "the"
  const kept = tokens.filter((t, i) => !NOISE.has(t) && !(t.length === 1 && /[a-z]/.test(t)) && !(i === 0 && t === "the"));
  if (kept.length === 0) {
    // Everything looked like noise: fall back to the letters-only form.
    return tokens.join(" ").replace(/[^a-z]+/g, " ").trim().split(" ").slice(0, MAX_WORDS).join(" ");
  }

  // 8. first words
  return kept.slice(0, MAX_WORDS).join(" ");
}
