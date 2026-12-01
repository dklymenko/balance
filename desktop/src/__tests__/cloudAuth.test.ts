import { describe, expect, it } from "vitest";
import { parseTokenResponse, protocolClientArgs, shouldReuseSyncToken, syncTokenRefreshDue } from "../cloudAuth";

describe("cloud authentication token reuse", () => {
  it("reuses a stored token during normal startup", () => {
    expect(shouldReuseSyncToken("stored-token", true, false)).toBe(true);
  });

  it("does not reuse a rejected token during explicit sign-in", () => {
    expect(shouldReuseSyncToken("expired-token", true, true)).toBe(false);
  });

  it("cannot reuse a token before the embedded server is ready", () => {
    expect(shouldReuseSyncToken("stored-token", false, false)).toBe(false);
  });
});

describe("desktop auth protocol registration", () => {
  it("registers packaged apps without development arguments", () => {
    expect(protocolClientArgs(false, "/Applications/Balance.app/Contents/MacOS/Balance", undefined))
      .toEqual({ executable: undefined, args: undefined });
  });

  it("routes callbacks back to the development app entry", () => {
    expect(protocolClientArgs(true, "/path/to/Electron", "/repo/desktop"))
      .toEqual({ executable: "/path/to/Electron", args: ["/repo/desktop"] });
  });
});

// Synthetic unsigned JWT: only the payload's iat/exp matter to the shell.
function fakeJwt(payload: Record<string, unknown>): string {
  const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  return `${enc({ alg: "HS256", typ: "JWT" })}.${enc(payload)}.signature`;
}

describe("sync token refresh timing", () => {
  const HOUR = 60 * 60 * 1000;
  const now = Date.UTC(2026, 0, 10, 12, 0, 0);
  const sec = (ms: number) => Math.floor(ms / 1000);

  it("does not refresh a token issued less than a day ago", () => {
    const token = fakeJwt({ iat: sec(now - 23 * HOUR), exp: sec(now + 6 * 24 * HOUR) });
    expect(syncTokenRefreshDue(token, now)).toBe(false);
  });

  it("refreshes a token older than a day that has not expired", () => {
    const token = fakeJwt({ iat: sec(now - 25 * HOUR), exp: sec(now + 5 * 24 * HOUR) });
    expect(syncTokenRefreshDue(token, now)).toBe(true);
  });

  it("does not try to refresh an already expired token", () => {
    const token = fakeJwt({ iat: sec(now - 8 * 24 * HOUR), exp: sec(now - HOUR) });
    expect(syncTokenRefreshDue(token, now)).toBe(false);
  });

  it("treats an undecodable token as not refreshable", () => {
    expect(syncTokenRefreshDue("not-a-jwt", now)).toBe(false);
    expect(syncTokenRefreshDue("a.%%%.c", now)).toBe(false);
    expect(syncTokenRefreshDue(fakeJwt({ exp: sec(now + HOUR) }), now)).toBe(false);
  });
});

describe("token response parsing", () => {
  it("returns the token from a valid response", () => {
    expect(parseTokenResponse(JSON.stringify({ token: "abc" }))).toBe("abc");
  });

  it("rejects invalid JSON, missing tokens, and oversized tokens", () => {
    expect(() => parseTokenResponse("<html>")).toThrow(/invalid response/);
    expect(() => parseTokenResponse(JSON.stringify({}))).toThrow(/no valid token/);
    expect(() => parseTokenResponse(JSON.stringify({ token: "" }))).toThrow(/no valid token/);
    expect(() => parseTokenResponse(JSON.stringify({ token: "x".repeat(65_537) }))).toThrow(/no valid token/);
  });
});
