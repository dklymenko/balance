import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  SimpleFinError,
  createSimpleFinClient,
  type FetchLike,
  type HttpRequestInit,
  type SimpleFinClientDeps,
  type SimpleFinErrorKind,
} from "../src/index.js";

const USER = "sfuser-9f3a2c71";
const PASS = "sfpass-b8e44d0f6a";
const ACCESS_URL = `https://${USER}:${PASS}@bridge.example.test/simplefin`;
const CLAIM_SECRET = "claimsecret-7d1e9a";
const CLAIM_URL = `https://bridge.example.test/simplefin/claim/${CLAIM_SECRET}`;
const SETUP_TOKEN = Buffer.from(CLAIM_URL).toString("base64");
const ACCOUNT_SET = readFileSync(new URL("./fixtures/simplefin/account-set.json", import.meta.url), "utf8");

interface Reply {
  status?: number;
  body?: string;
  headers?: Record<string, string>;
  throws?: unknown;
  hang?: boolean;
}

function fakeFetch(replies: Reply[]) {
  const calls: { url: string; init: HttpRequestInit }[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const r = replies[Math.min(calls.length - 1, replies.length - 1)];
    if (r.hang) return new Promise(() => {});
    if (r.throws !== undefined) throw r.throws;
    const headers = Object.fromEntries(Object.entries(r.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    return {
      status: r.status ?? 200,
      headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
      text: async () => r.body ?? "",
    };
  };
  return { fetch, calls };
}

function setup(replies: Reply[], deps: Partial<SimpleFinClientDeps> = {}) {
  const { fetch, calls } = fakeFetch(replies);
  const sleeps: number[] = [];
  const hosts: string[] = [];
  const client = createSimpleFinClient({
    fetch,
    sleep: async (ms) => { sleeps.push(ms); },
    assertPublicHost: async (h) => { hosts.push(h); },
    now: () => Date.parse("2026-11-26T12:00:00Z"),
    ...deps,
  });
  return { client, calls, sleeps, hosts };
}

async function failure(p: Promise<unknown>): Promise<SimpleFinError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(SimpleFinError);
    return e as SimpleFinError;
  }
  throw new Error("expected a SimpleFinError");
}

describe("decodeSetupToken", () => {
  const { client } = setup([]);

  it("decodes standard, URL-safe and unpadded base64", () => {
    expect(client.decodeSetupToken(`  ${SETUP_TOKEN}\n`)).toBe(CLAIM_URL);
    const weird = "https://bridge.example.test/simplefin/claim/a?b>~";
    const std = Buffer.from(weird).toString("base64");
    expect(std).toMatch(/[+/=]/);
    expect(client.decodeSetupToken(Buffer.from(weird).toString("base64url"))).toBe(new URL(weird).href);
    expect(client.decodeSetupToken(std.replace(/=+$/, ""))).toBe(new URL(weird).href);
  });

  it("rejects anything that is not an https claim URL", () => {
    const b64 = (s: string) => Buffer.from(s).toString("base64");
    for (const bad of [
      "", "not base64 !!", b64("hello"), b64("http://bridge.example.test/simplefin/claim/abc"),
      b64("https://bridge.example.test/simplefin/accounts"), b64("https://bridge.example.test/simplefin/claim/"),
      b64("https://u:p@bridge.example.test/simplefin/claim/abc"), "/w==",
    ]) {
      expect(() => client.decodeSetupToken(bad)).toThrowError(expect.objectContaining({ kind: "invalid_token" }));
    }
  });
});

describe("claim", () => {
  it("POSTs an empty body to the claim URL and returns the access URL", async () => {
    const { client, calls, hosts } = setup([{ status: 200, body: `${ACCESS_URL}\n` }]);
    await expect(client.claim(SETUP_TOKEN)).resolves.toBe(ACCESS_URL);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(CLAIM_URL);
    expect(calls[0].init).toMatchObject({ method: "POST", body: "", redirect: "manual", headers: { "Content-Length": "0" } });
    expect(hosts).toEqual(["bridge.example.test"]);
  });

  it("explains a 403 as an already-used token and does not retry", async () => {
    const { client, calls } = setup([{ status: 403 }]);
    const err = await failure(client.claim(SETUP_TOKEN));
    expect(err.kind).toBe("token_already_claimed");
    expect(err.message).toBe("This setup token was already used or is invalid. Create a new one at SimpleFIN.");
    expect(calls).toHaveLength(1);
  });

  it("never retries: the setup token is one-time", async () => {
    for (const reply of [{ status: 500 }, { status: 503 }, { throws: new TypeError("socket hang up") }]) {
      const { client, calls, sleeps } = setup([reply, { body: ACCESS_URL }], { maxAttempts: 5 });
      await failure(client.claim(SETUP_TOKEN));
      expect(calls).toHaveLength(1);
      expect(sleeps).toEqual([]);
    }
    const slow = setup([{ hang: true }, { body: ACCESS_URL }], { timeoutMs: 5, maxAttempts: 5 });
    expect((await failure(slow.client.claim(SETUP_TOKEN))).kind).toBe("timeout");
    expect(slow.calls).toHaveLength(1);
  });

  it("rejects a response that is not an https URL with credentials", async () => {
    for (const body of ["https://bridge.example.test/simplefin", "http://u:p@bridge.example.test/x", "<html>oops</html>"]) {
      const { client } = setup([{ status: 200, body }]);
      expect((await failure(client.claim(SETUP_TOKEN))).kind).toBe("bad_response");
    }
  });
});

describe("fetchAccounts", () => {
  it("sends Basic auth in a header and never puts credentials in the URL", async () => {
    const { client, calls, hosts } = setup([{ body: ACCOUNT_SET }]);
    const result = await client.fetchAccounts(ACCESS_URL);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://bridge.example.test/simplefin/accounts");
    expect(calls[0].url).not.toContain(USER);
    expect(calls[0].init.method).toBe("GET");
    expect(calls[0].init.redirect).toBe("manual");
    expect(calls[0].init.headers.Authorization).toBe(`Basic ${Buffer.from(`${USER}:${PASS}`).toString("base64")}`);
    expect(hosts).toEqual(["bridge.example.test"]);
    expect(result.accounts).toHaveLength(3);
    expect(result.transactions.length).toBeGreaterThan(0);
  });

  it("decodes percent-encoded credentials before encoding them for Basic auth", async () => {
    const { client, calls } = setup([{ body: ACCOUNT_SET }]);
    await client.fetchAccounts("https://us%40er:p%3Ass@bridge.example.test/simplefin/");
    expect(calls[0].url).toBe("https://bridge.example.test/simplefin/accounts");
    expect(calls[0].init.headers.Authorization).toBe(`Basic ${Buffer.from("us@er:p:ss").toString("base64")}`);
  });

  it("sends the date window, pending and balances-only as query parameters", async () => {
    const { client, calls } = setup([{ body: ACCOUNT_SET }]);
    await client.fetchAccounts(ACCESS_URL, { startDate: "2026-11-19", endDate: "2026-11-26", pending: true, balancesOnly: true });
    const url = new URL(calls[0].url);
    expect(url.pathname).toBe("/simplefin/accounts");
    expect(url.searchParams.get("start-date")).toBe("1795046400"); // 2026-11-19T00:00Z
    expect(url.searchParams.get("end-date")).toBe("1795737600"); // 2026-11-27T00:00Z, exclusive end of the 26th
    expect(url.searchParams.get("pending")).toBe("1");
    expect(url.searchParams.get("balances-only")).toBe("1");
  });

  it("omits optional query parameters and honours the time zone for the window", async () => {
    const { client, calls } = setup([{ body: ACCOUNT_SET }]);
    await client.fetchAccounts(ACCESS_URL, { startDate: "2026-11-19", timeZone: "America/New_York" });
    const url = new URL(calls[0].url);
    expect([...url.searchParams.keys()]).toEqual(["start-date"]);
    expect(url.searchParams.get("start-date")).toBe(String(1795046400 + 5 * 3600)); // EST is UTC-5
  });

  it("rejects bad date options as programmer errors", async () => {
    const { client } = setup([{ body: ACCOUNT_SET }]);
    await expect(client.fetchAccounts(ACCESS_URL, { startDate: "2026-02-30" })).rejects.toThrow(RangeError);
    await expect(client.fetchAccounts(ACCESS_URL, { startDate: "2026-11-20", endDate: "2026-11-19" })).rejects.toThrow(RangeError);
  });

  it("rejects an access URL without credentials or https", async () => {
    for (const bad of ["https://bridge.example.test/simplefin", "http://u:p@bridge.example.test/simplefin", "garbage"]) {
      const { client, calls } = setup([{ body: ACCOUNT_SET }]);
      expect((await failure(client.fetchAccounts(bad))).kind).toBe("invalid_token");
      expect(calls).toHaveLength(0);
    }
  });

  it.each([
    [401, "invalid_token"],
    [402, "access_denied"],
    [403, "access_denied"],
    [404, "not_found"],
    [429, "rate_limited"],
    [400, "bad_response"],
    [302, "bad_response"],
  ] as const)("maps HTTP %i to %s without retrying", async (status, kind) => {
    const { client, calls, sleeps } = setup([{ status, headers: { "Retry-After": "5" } }, { body: ACCOUNT_SET }]);
    const err = await failure(client.fetchAccounts(ACCESS_URL));
    expect(err.kind).toBe(kind);
    expect(err.status).toBe(status);
    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("exposes Retry-After on a 429 for the caller", async () => {
    const { client } = setup([{ status: 429, headers: { "Retry-After": "30" } }]);
    expect((await failure(client.fetchAccounts(ACCESS_URL))).retryAfterMs).toBe(30_000);
  });

  it("retries 5xx with exponential backoff, then succeeds", async () => {
    const { client, calls, sleeps, hosts } = setup([{ status: 503 }, { status: 500 }, { body: ACCOUNT_SET }]);
    const result = await client.fetchAccounts(ACCESS_URL);
    expect(result.accounts).toHaveLength(3);
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([1000, 2000]);
    expect(hosts).toHaveLength(3); // the host is re-checked before every attempt
  });

  it("gives up after maxAttempts", async () => {
    const { client, calls } = setup([{ status: 502 }], { maxAttempts: 4 });
    expect((await failure(client.fetchAccounts(ACCESS_URL))).kind).toBe("server");
    expect(calls).toHaveLength(4);
  });

  it("honours Retry-After in seconds and as an HTTP date, capped at 60 s", async () => {
    const { client, sleeps } = setup([
      { status: 503, headers: { "Retry-After": "7" } },
      { status: 503, headers: { "Retry-After": "Thu, 26 Nov 2026 12:00:20 GMT" } },
      { status: 503, headers: { "Retry-After": "3600" } },
      { body: ACCOUNT_SET },
    ], { maxAttempts: 4 });
    await client.fetchAccounts(ACCESS_URL);
    expect(sleeps).toEqual([7000, 20000, 60000]);
  });

  it("retries network errors and timeouts", async () => {
    const net = setup([{ throws: new TypeError("fetch failed") }, { body: ACCOUNT_SET }]);
    await expect(net.client.fetchAccounts(ACCESS_URL)).resolves.toBeTruthy();
    expect(net.calls).toHaveLength(2);

    const slow = setup([{ hang: true }], { timeoutMs: 5, maxAttempts: 2 });
    const err = await failure(slow.client.fetchAccounts(ACCESS_URL));
    expect(err.kind).toBe("timeout");
    expect(slow.calls).toHaveLength(2);
    expect(slow.calls[0].init.signal?.aborted).toBe(true);
  });

  it("refuses private addresses before connecting", async () => {
    const dns = setup([{ body: ACCOUNT_SET }], { assertPublicHost: async () => { throw new Error("10.0.0.5 is private"); } });
    const err = await failure(dns.client.fetchAccounts(ACCESS_URL));
    expect(err.kind).toBe("private_address");
    expect(err.message).not.toContain("10.0.0.5");
    expect(dns.calls).toHaveLength(0);

    for (const host of ["127.0.0.1", "localhost", "10.1.2.3", "169.254.169.254", "192.168.1.1", "[::1]", "[fd00::1]", "[::ffff:127.0.0.1]", "2130706433"]) {
      const lit = setup([{ body: ACCOUNT_SET }]);
      expect((await failure(lit.client.fetchAccounts(`https://u:p@${host}/simplefin`))).kind).toBe("private_address");
      expect(lit.calls).toHaveLength(0);
      expect(lit.hosts).toHaveLength(0);
    }

    const claimDns = setup([{ body: ACCESS_URL }], { assertPublicHost: async () => { throw new Error("nope"); } });
    expect((await failure(claimDns.client.claim(SETUP_TOKEN))).kind).toBe("private_address");
    expect(claimDns.calls).toHaveLength(0);
  });

  it("reports unreadable bodies as bad_response", async () => {
    for (const body of ["not json", "[]", '{"accounts": "x"}']) {
      const { client } = setup([{ body }]);
      expect((await failure(client.fetchAccounts(ACCESS_URL))).kind).toBe("bad_response");
    }
  });
});

describe("secrets never leak", () => {
  // Make every error kind happen, with the secrets in reach of every code path.
  const scenarios: [SimpleFinErrorKind, () => Promise<unknown>][] = [
    ["invalid_token", () => setup([{ status: 401, body: ACCESS_URL }]).client.fetchAccounts(ACCESS_URL)],
    ["invalid_token", () => setup([]).client.fetchAccounts(`http://${USER}:${PASS}@bridge.example.test/x`)],
    ["invalid_token", async () => setup([]).client.decodeSetupToken(Buffer.from(`http://x/simplefin/claim/${CLAIM_SECRET}`).toString("base64"))],
    ["token_already_claimed", () => setup([{ status: 403, body: CLAIM_URL }]).client.claim(SETUP_TOKEN)],
    ["access_denied", () => setup([{ status: 403, body: ACCESS_URL }]).client.fetchAccounts(ACCESS_URL)],
    ["not_found", () => setup([{ status: 404, body: ACCESS_URL }]).client.fetchAccounts(ACCESS_URL)],
    ["rate_limited", () => setup([{ status: 429 }]).client.fetchAccounts(ACCESS_URL)],
    ["server", () => setup([{ status: 500, body: ACCESS_URL }]).client.fetchAccounts(ACCESS_URL)],
    ["server", () => setup([{ status: 500, body: CLAIM_URL }]).client.claim(SETUP_TOKEN)],
    ["timeout", () => setup([{ hang: true }], { timeoutMs: 2, maxAttempts: 1 }).client.fetchAccounts(ACCESS_URL)],
    ["network", () => setup([{ throws: new TypeError(`fetch failed for ${ACCESS_URL}`) }]).client.fetchAccounts(ACCESS_URL)],
    ["network", () => setup([{ throws: new TypeError(`fetch failed for ${CLAIM_URL}`) }]).client.claim(SETUP_TOKEN)],
    ["bad_response", () => setup([{ body: `{"oops": "${ACCESS_URL}"` }]).client.fetchAccounts(ACCESS_URL)],
    ["bad_response", () => setup([{ body: `https://${USER}@bridge.example.test/` }]).client.claim(SETUP_TOKEN)],
    ["private_address", () => setup([], { assertPublicHost: async () => { throw new Error(ACCESS_URL); } }).client.fetchAccounts(ACCESS_URL)],
  ];

  it("covers every error kind", () => {
    const kinds: SimpleFinErrorKind[] = [
      "invalid_token", "token_already_claimed", "access_denied", "not_found", "rate_limited",
      "server", "timeout", "network", "bad_response", "private_address",
    ];
    expect(new Set(scenarios.map(([k]) => k))).toEqual(new Set(kinds));
  });

  it.each(scenarios.map(([kind, run], i) => [`${kind} #${i}`, kind, run] as const))(
    "%s keeps credentials and claim secrets out of the error",
    async (_label, kind, run) => {
      const err = await failure(run());
      expect(err.kind).toBe(kind);
      const surfaces = [
        JSON.stringify(err), String(err), err.stack ?? "", err.message,
        JSON.stringify(Object.getOwnPropertyNames(err).map((k) => (err as unknown as Record<string, unknown>)[k])),
        String((err as { cause?: unknown }).cause ?? ""),
      ];
      for (const s of surfaces) {
        for (const secret of [USER, PASS, CLAIM_SECRET, SETUP_TOKEN]) expect(s).not.toContain(secret);
      }
    },
  );
});
