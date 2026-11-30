import { getSyncMode, getSyncValue, setSyncValue, setCursor, type DB as SyncDB } from "@balance/sync-client";

// One-time full re-pull for a Synced Desktop after an upgrade that taught the
// device to store more of what Cloud replicates (imported-row fields, split
// parts, USD amounts). Rows downloaded before the upgrade lack those fields;
// pushing an edit of such a row would send it as "not split" and could drop a
// split made in the browser. Resetting the pull cursor to 0 makes the next
// sync re-download the current state of every record once (pull applies are
// idempotent), so the replica is complete before the user edits anything.
// Bump the version to trigger another full re-pull after a future upgrade.
export const RESYNC_KEY = "full_resync_version";
export const RESYNC_VERSION = "1";

export function resyncOnceAfterUpgrade(db: SyncDB): boolean {
  if (getSyncMode(db) !== "cloud") return false;
  if (getSyncValue(db, RESYNC_KEY) === RESYNC_VERSION) return false;
  setCursor(db, 0);
  setSyncValue(db, RESYNC_KEY, RESYNC_VERSION);
  return true;
}
