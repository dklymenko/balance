// SimpleFIN Bridge HTTP client. Every side effect is injected (fetch, sleep,
// clock, and the server's DNS-based public-address check), so the same code
// runs in the browser, Node and tests.
//
// SECURITY: the access URL carries Basic-auth credentials and the claim URL is
// a one-time secret. Neither is ever put in an error, a log line or a URL
// handed to fetch (credentials travel only in the Authorization header). This
// module does no logging at all.

import { SimpleFinError } from "./errors.js";
import { isIsoDate, isValidTimeZone, startOfDayUnix } from "./dates.js";
import { base64Decode, base64Encode, utf8Decode, utf8Encode } from "./encoding.js";
import { normalizeSimpleFin } from "./simplefin.js";
import type { FeedResult } from "./types.js";

export interface HttpRequestInit {
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  // Redirects are refused: following one could reach a host that was never
  // checked by assertPublicHost.
  redirect: "manual";
  signal?: AbortSignal;
}

export interface HttpResponseLike {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}

// Structurally compatible with the WHATWG `fetch`.
export type FetchLike = (url: string, init: HttpRequestInit) => Promise<HttpResponseLike>;

export interface SimpleFinClientDeps {
  fetch: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  // Supplied by the server: resolves the hostname and rejects private,
  // loopback, link-local and reserved addresses. Called before every
  // request. A SimpleFinError it throws is passed through; anything else
  // becomes `private_address`.
  assertPublicHost?: (hostname: string) => Promise<void>;
  timeoutMs?: number;
  // Attempts per account-set fetch (retries on 5xx, timeouts and network
  // errors). claim() always makes exactly one attempt; see there.
  maxAttempts?: number;
  // First retry waits this long, doubling each attempt (capped at 60 s).
  retryBaseMs?: number;
  now?: () => number;
}

export interface FetchAccountsOptions {
  startDate?: string; // YYYY-MM-DD, inclusive
  endDate?: string; // YYYY-MM-DD, inclusive (sent as the exclusive end of that day)
  pending?: boolean;
  balancesOnly?: boolean;
  timeZone?: string; // IANA zone for dates both ways; default "UTC"
}

export interface SimpleFinClient {
  decodeSetupToken(token: string): string;
  claim(setupToken: string): Promise<string>;
  fetchAccounts(accessUrl: string, opts?: FetchAccountsOptions): Promise<FeedResult>;
}

const MAX_WAIT_MS = 60_000;

// Literal hosts that are never a bank bridge. The injected assertPublicHost
// does the real (DNS) check; this catches the obvious cases on clients that
// have no resolver, like the browser.
function isBlockedHostLiteral(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
  }
  if (h.includes(":")) {
    if (h === "::" || h === "::1") return true;
    if (/^f[cd]/.test(h) || /^fe[89ab]/.test(h) || /^ff/.test(h)) return true;
    if (h.startsWith("::ffff:")) return true; // IPv4-mapped: refuse rather than decode
  }
  return false;
}

function parseRetryAfter(value: string | null, now: number): number | null {
  if (!value) return null;
  const v = value.trim();
  let ms: number;
  if (/^\d+$/.test(v)) ms = Number(v) * 1000;
  else {
    const at = Date.parse(v);
    if (Number.isNaN(at)) return null;
    ms = at - now;
  }
  return Math.min(Math.max(ms, 0), MAX_WAIT_MS);
}

function statusError(status: number, retryAfterMs: number | null, during: "claim" | "accounts"): SimpleFinError {
  const opts = { status, retryAfterMs };
  if (status === 401) return new SimpleFinError("invalid_token", undefined, opts);
  if (status === 403) {
    return during === "claim"
      ? new SimpleFinError("token_already_claimed", undefined, opts)
      : new SimpleFinError("access_denied", undefined, opts);
  }
  if (status === 402) return new SimpleFinError("access_denied", "SimpleFIN says payment is required for this connection.", opts);
  if (status === 404) return new SimpleFinError("not_found", undefined, opts);
  if (status === 429) return new SimpleFinError("rate_limited", undefined, opts);
  if (status >= 500 && status <= 599) return new SimpleFinError("server", undefined, opts);
  if (status === 0 || (status >= 300 && status <= 399)) {
    return new SimpleFinError("bad_response", "SimpleFIN redirected the request, which Balance does not follow.", opts);
  }
  return new SimpleFinError("bad_response", `SimpleFIN answered with unexpected HTTP status ${status}.`, opts);
}

interface Target {
  url: string; // credential-free
  hostname: string;
}

function parseHttpsUrl(raw: string): URL | null {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" ? u : null;
  } catch {
    return null;
  }
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function createSimpleFinClient(deps: SimpleFinClientDeps): SimpleFinClient {
  const fetchImpl = deps.fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const timeoutMs = deps.timeoutMs ?? 30_000;
  const maxAttempts = Math.max(1, Math.floor(deps.maxAttempts ?? 3));
  const retryBaseMs = deps.retryBaseMs ?? 1_000;
  const now = deps.now ?? (() => Date.now());

  async function checkHost(hostname: string): Promise<void> {
    if (isBlockedHostLiteral(hostname)) throw new SimpleFinError("private_address");
    if (!deps.assertPublicHost) return;
    try {
      await deps.assertPublicHost(hostname);
    } catch (e) {
      if (e instanceof SimpleFinError) throw e;
      throw new SimpleFinError("private_address");
    }
  }

  async function once(target: Target, init: HttpRequestInit): Promise<{ status: number; retryAfter: string | null; body: string }> {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller?.abort();
        reject(new SimpleFinError("timeout"));
      }, timeoutMs);
    });
    const exchange = (async () => {
      const res = await fetchImpl(target.url, controller ? { ...init, signal: controller.signal } : init);
      const body = await res.text();
      return { status: res.status, retryAfter: res.headers.get("retry-after"), body };
    })();
    try {
      return await Promise.race([exchange, timeout]);
    } catch (e) {
      if (e instanceof SimpleFinError) throw e;
      // Never surface the underlying error: runtimes put URLs in messages.
      throw new SimpleFinError("network");
    } finally {
      clearTimeout(timer);
    }
  }

  async function request(target: Target, init: HttpRequestInit, during: "claim" | "accounts", attempts: number): Promise<string> {
    for (let attempt = 1; ; attempt++) {
      let failure: SimpleFinError;
      try {
        await checkHost(target.hostname);
        const res = await once(target, init);
        if (res.status >= 200 && res.status <= 299) return res.body;
        failure = statusError(res.status, parseRetryAfter(res.retryAfter, now()), during);
      } catch (e) {
        failure = e instanceof SimpleFinError ? e : new SimpleFinError("network");
      }
      if (!failure.retryable || attempt >= attempts) throw failure;
      await sleep(failure.retryAfterMs ?? Math.min(retryBaseMs * 2 ** (attempt - 1), MAX_WAIT_MS));
    }
  }

  function decodeSetupToken(token: string): string {
    const invalid = () => new SimpleFinError("invalid_token", "This doesn't look like a SimpleFIN setup token. Copy it again from SimpleFIN.");
    if (typeof token !== "string") throw invalid();
    const bytes = base64Decode(token.trim().replace(/\s+/g, ""));
    const text = bytes && bytes.length > 0 ? utf8Decode(bytes) : null;
    const url = text ? parseHttpsUrl(text.trim()) : null;
    if (!url || url.username || url.password || url.hash) throw invalid();
    if (!/\/simplefin\/claim\/[^/]+\/?$/.test(url.pathname)) throw invalid();
    return url.href;
  }

  // Exactly one attempt, whatever maxAttempts says: the setup token is
  // one-time. If a first POST reached the bridge but its answer was lost
  // (timeout, dropped connection, a 5xx from a proxy after the claim), the
  // token is already spent; a retry can only come back 403 "already claimed"
  // and hide what really happened, and it is one more request against the
  // connection's budget. The person gets the honest error and a new token.
  async function claim(setupToken: string): Promise<string> {
    const claimUrl = new URL(decodeSetupToken(setupToken));
    const body = await request(
      { url: claimUrl.href, hostname: claimUrl.hostname },
      { method: "POST", headers: { "Content-Length": "0" }, body: "", redirect: "manual" },
      "claim",
      1,
    );
    const accessUrl = body.trim();
    const parsed = parseHttpsUrl(accessUrl);
    if (!parsed || !parsed.username || !parsed.password) {
      throw new SimpleFinError("bad_response", "SimpleFIN did not return a usable access URL.");
    }
    return accessUrl;
  }

  async function fetchAccounts(accessUrl: string, opts: FetchAccountsOptions = {}): Promise<FeedResult> {
    const timeZone = opts.timeZone ?? "UTC";
    if (!isValidTimeZone(timeZone)) throw new RangeError("Unknown time zone");
    for (const d of [opts.startDate, opts.endDate]) {
      if (d !== undefined && !isIsoDate(d)) throw new RangeError("Dates must be YYYY-MM-DD");
    }
    if (opts.startDate && opts.endDate && opts.startDate > opts.endDate) {
      throw new RangeError("startDate is after endDate");
    }

    const parsed = typeof accessUrl === "string" ? parseHttpsUrl(accessUrl.trim()) : null;
    if (!parsed || !parsed.username || !parsed.password) {
      throw new SimpleFinError("invalid_token", "The saved SimpleFIN access URL is invalid. Reconnect this bank connection.");
    }
    const credentials = `${safeDecode(parsed.username)}:${safeDecode(parsed.password)}`;
    parsed.username = "";
    parsed.password = "";
    parsed.hash = "";
    parsed.pathname = `${parsed.pathname.replace(/\/+$/, "")}/accounts`;
    const query = parsed.searchParams;
    if (opts.startDate) query.set("start-date", String(startOfDayUnix(opts.startDate, timeZone)));
    if (opts.endDate) query.set("end-date", String(startOfDayUnix(opts.endDate, timeZone, 1)));
    if (opts.pending) query.set("pending", "1");
    if (opts.balancesOnly) query.set("balances-only", "1");

    const body = await request(
      { url: parsed.href, hostname: parsed.hostname },
      {
        method: "GET",
        headers: { Authorization: `Basic ${base64Encode(utf8Encode(credentials))}`, Accept: "application/json" },
        redirect: "manual",
      },
      "accounts",
      maxAttempts,
    );
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      throw new SimpleFinError("bad_response");
    }
    return normalizeSimpleFin(json, { timeZone });
  }

  return { decodeSetupToken, claim, fetchAccounts };
}
