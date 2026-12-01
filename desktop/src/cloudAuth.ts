// A stored token is useful during normal startup, but an explicit Sign In
// action follows an auth_required response from the sync engine. In that path
// the stored token has already been rejected and must never short-circuit the
// browser flow.
export function shouldReuseSyncToken(
  token: string | null,
  serverReady: boolean,
  forceFresh: boolean,
): token is string {
  return !forceFresh && serverReady && !!token;
}

export function protocolClientArgs(
  defaultApp: boolean,
  executable: string,
  appEntry: string | undefined,
): { executable: string | undefined; args: string[] | undefined } {
  if (!defaultApp) return { executable: undefined, args: undefined };
  return { executable, args: appEntry ? [appEntry] : [] };
}

// The cloud mints 7-day session JWTs and re-mints them via POST /auth/refresh.
// Devices refresh once a token is a day old, so a session only lapses after a
// week without opening the app.
export const SYNC_TOKEN_REFRESH_AGE_MS = 24 * 60 * 60 * 1000;

// Reads iat/exp from the JWT payload without verifying the signature: this is
// only a scheduling hint, the server remains the authority on validity.
// Undecodable or expired tokens are not refreshable (the server would refuse).
export function syncTokenRefreshDue(token: string, nowMs: number): boolean {
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return false;
  }
  const { iat, exp } = (payload ?? {}) as { iat?: unknown; exp?: unknown };
  if (typeof iat !== "number" || !Number.isFinite(iat)) return false;
  if (typeof exp === "number" && exp * 1000 <= nowMs) return false;
  return nowMs - iat * 1000 >= SYNC_TOKEN_REFRESH_AGE_MS;
}

// Shared by /auth/device/exchange and /auth/refresh, which both answer { token }.
export function parseTokenResponse(raw: string): string {
  let payload: unknown;
  try { payload = JSON.parse(raw); }
  catch { throw new Error("Sign-in exchange returned an invalid response"); }
  const token = (payload as { token?: unknown } | null)?.token;
  if (typeof token !== "string" || token.length === 0 || token.length > 65_536) {
    throw new Error("Sign-in exchange returned no valid token");
  }
  return token;
}
