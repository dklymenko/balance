import { describe, it, expect, vi, beforeEach } from "vitest";
import { resyncOnceAfterUpgrade, RESYNC_KEY, RESYNC_VERSION } from "../resyncOnce";

const state = new Map<string, string>();
let cursor = 42;
let mode = "cloud";
vi.mock("@balance/sync-client", () => ({
  getSyncMode: () => mode,
  getSyncValue: (_db: unknown, k: string) => state.get(k) ?? null,
  setSyncValue: (_db: unknown, k: string, v: string) => { state.set(k, v); },
  setCursor: (_db: unknown, c: number) => { cursor = c; },
}));

const db = {} as never;

describe("resyncOnceAfterUpgrade", () => {
  beforeEach(() => { state.clear(); cursor = 42; mode = "cloud"; });

  it("resets the pull cursor once for a synced profile", () => {
    expect(resyncOnceAfterUpgrade(db)).toBe(true);
    expect(cursor).toBe(0);
    expect(state.get(RESYNC_KEY)).toBe(RESYNC_VERSION);
    cursor = 99;
    expect(resyncOnceAfterUpgrade(db)).toBe(false);
    expect(cursor).toBe(99);
  });

  it("does nothing for a standalone profile", () => {
    mode = "local";
    expect(resyncOnceAfterUpgrade(db)).toBe(false);
    expect(cursor).toBe(42);
    expect(state.has(RESYNC_KEY)).toBe(false);
  });
});
