import { Router } from "express";
import { eq } from "drizzle-orm";
import type { DrizzleDB } from "../db/types.js";
import { accounts, settings } from "../db/schema.js";
import { readLocalSettings, type LocalSettings } from "../lib/localSettings.js";

// Base currency is the local household-level setting. It supplies the default
// currency for new accounts and is surfaced through /api/me.
//
// The Amazon account (the card the owner uses on Amazon) is per machine: it
// lives in this profile's settings table, which is never synced to Balance
// Cloud. The legacy server/data/local-settings.json value is the fallback
// for development setups that configured it by hand.

const CURRENCY_RE = /^[A-Z]{3}$/;
export const AMAZON_ACCOUNT_KEY = "amazon_account_id";

export async function getSetting(db: DrizzleDB, key: string): Promise<string | null> {
  const [row] = await db.select().from(settings).where(eq(settings.key, key));
  return row?.value ?? null;
}

export async function setSetting(db: DrizzleDB, key: string, value: string): Promise<void> {
  await db.insert(settings).values({ key, value })
    .onConflictDoUpdate({ target: settings.key, set: { value } });
}

// The designated Amazon account, or null when none is set or the stored
// account no longer exists.
export async function getAmazonAccountId(
  db: DrizzleDB,
  readSettings: () => LocalSettings = readLocalSettings,
): Promise<number | null> {
  const stored = await getSetting(db, AMAZON_ACCOUNT_KEY);
  // The legacy JSON value is passed through unchanged, as it always was.
  if (stored === null) return readSettings().amazonDefaultAccountId;
  const id = Number(stored);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const [account] = await db.select({ id: accounts.id }).from(accounts).where(eq(accounts.id, id));
  return account ? id : null;
}

export function createSettingsRouter(db: DrizzleDB, readSettings: () => LocalSettings = readLocalSettings) {
  const router = Router();

  const snapshot = async () => ({
    base_currency: await getSetting(db, "base_currency") ?? "USD",
    amazon_account_id: await getAmazonAccountId(db, readSettings),
  });

  router.get("/", async (_req, res) => {
    try {
      res.json(await snapshot());
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: "Failed to read settings" });
    }
  });

  router.patch("/", async (req, res) => {
    try {
      const { base_currency, amazon_account_id } = req.body as { base_currency?: unknown; amazon_account_id?: unknown };
      if (base_currency !== undefined) {
        if (typeof base_currency !== "string" || !CURRENCY_RE.test(base_currency)) {
          return res.status(400).json({ error: "base_currency must be a 3-letter currency code" });
        }
      }
      if (amazon_account_id !== undefined && amazon_account_id !== null) {
        if (!Number.isSafeInteger(amazon_account_id) || (amazon_account_id as number) <= 0) {
          return res.status(400).json({ error: "amazon_account_id must be a positive integer or null" });
        }
        const [account] = await db.select({ id: accounts.id }).from(accounts)
          .where(eq(accounts.id, amazon_account_id as number));
        if (!account) return res.status(400).json({ error: "account not found" });
      }
      if (base_currency !== undefined) await setSetting(db, "base_currency", base_currency as string);
      if (amazon_account_id !== undefined) {
        // An explicit "none" is stored as "" so it also overrides the JSON fallback.
        await setSetting(db, AMAZON_ACCOUNT_KEY, amazon_account_id === null ? "" : String(amazon_account_id));
      }
      res.json({ ok: true, ...(await snapshot()) });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: "Failed to update settings" });
    }
  });

  return router;
}
