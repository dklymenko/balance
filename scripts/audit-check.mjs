// `npm run audit:all`: fail on any high or critical advisory, in production
// and development dependencies alike, except development-only advisories
// listed in npm-advisory-exceptions.json before their expiry date. Production
// dependencies are always audited strictly, without the list.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SEVERE = new Set(["high", "critical"]);

// Advisories (not dependency chains) at high or critical severity.
export function severeAdvisories(report) {
  const out = [];
  for (const [pkg, v] of Object.entries(report?.vulnerabilities ?? {})) {
    for (const via of v.via ?? []) {
      if (typeof via !== "object" || !SEVERE.has(via.severity)) continue;
      out.push({ package: via.name ?? pkg, id: String(via.url ?? via.source).split("/").pop(), title: via.title ?? "" });
    }
  }
  return out;
}

// Splits the advisories into allowed and blocking ones, and lists entries of
// the allowlist that have expired (an expired entry blocks by itself).
export function judge(advisories, allowlist, today) {
  const live = (allowlist?.advisories ?? []).filter(e => e.expires >= today);
  const expired = (allowlist?.advisories ?? []).filter(e => e.expires < today);
  const allowed = [], blocking = [];
  for (const a of advisories) {
    (live.some(e => e.package === a.package && e.ids.includes(a.id)) ? allowed : blocking).push(a);
  }
  return { allowed, blocking, expired };
}

function audit(args) {
  try {
    return JSON.parse(execFileSync("npm", ["audit", "--json", ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
  } catch (e) {
    // npm audit exits non-zero when it finds anything; its JSON is still on stdout.
    if (e.stdout) return JSON.parse(e.stdout);
    throw e;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const allowlist = JSON.parse(readFileSync(join(root, "npm-advisory-exceptions.json"), "utf8"));
  const today = new Date().toISOString().slice(0, 10);
  const prod = severeAdvisories(audit(["--omit=dev"]));
  const all = judge(severeAdvisories(audit([])), allowlist, today);
  let failed = false;
  for (const a of prod) { failed = true; console.error(`production: ${a.package} ${a.id} ${a.title}`); }
  for (const a of all.blocking) { failed = true; console.error(`blocking: ${a.package} ${a.id} ${a.title}`); }
  for (const e of all.expired) { failed = true; console.error(`expired allowlist entry for ${e.package} (expired ${e.expires}): fix or remove it`); }
  if (all.allowed.length) console.log(`allowed until expiry: ${all.allowed.length} development-only advisories (${[...new Set(all.allowed.map(a => a.package))].join(", ")})`);
  if (failed) process.exit(1);
  console.log("audit: no blocking high or critical advisories");
}
