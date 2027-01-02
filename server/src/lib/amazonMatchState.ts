import { like } from "drizzle-orm";
import type { DrizzleDB } from "../db/types.js";
import { settings } from "../db/schema.js";

// Confirmation belongs to the ledger transaction UUID, not the description
// or a particular scrape. These local profile settings have no expiry.
// Each UUID has its own key so confirming one charge cannot overwrite others.
const CONFIRMED_PREFIX = "amazon_match_confirmed:";

export async function rememberAmazonMatch(db: DrizzleDB, uuid: string): Promise<void> {
  await db.insert(settings).values({ key: CONFIRMED_PREFIX + uuid, value: "1" })
    .onConflictDoNothing();
}

export async function confirmedAmazonMatches(db: DrizzleDB): Promise<Set<string>> {
  const rows = await db.select({ key: settings.key }).from(settings)
    .where(like(settings.key, CONFIRMED_PREFIX + "%"));
  // LIKE treats underscores as wildcards; check the literal prefix too.
  return new Set(rows.filter(r => r.key.startsWith(CONFIRMED_PREFIX))
    .map(r => r.key.slice(CONFIRMED_PREFIX.length)));
}
