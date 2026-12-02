import assert from "node:assert/strict";
import test from "node:test";
import { judge, severeAdvisories } from "./audit-check.mjs";

const report = {
  vulnerabilities: {
    tar: { via: [{ name: "tar", severity: "high", url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc", title: "t1" }] },
    "node-gyp": { via: ["tar"] },
    left: { via: [{ name: "left", severity: "critical", url: "https://github.com/advisories/GHSA-zzzz-yyyy-xxxx", title: "x" }] },
    mild: { via: [{ name: "mild", severity: "moderate", url: "https://github.com/advisories/GHSA-mmmm-mmmm-mmmm", title: "m" }] },
  },
};
const allowlist = { advisories: [{ package: "tar", ids: ["GHSA-aaaa-bbbb-cccc"], expires: "2027-01-02" }] };

test("collects only high and critical advisories, not dependency chains", () => {
  assert.deepEqual(severeAdvisories(report).map(a => a.id), ["GHSA-aaaa-bbbb-cccc", "GHSA-zzzz-yyyy-xxxx"]);
});

test("an allowlisted advisory passes until its expiry; others block", () => {
  const r = judge(severeAdvisories(report), allowlist, "2026-12-02");
  assert.deepEqual(r.allowed.map(a => a.id), ["GHSA-aaaa-bbbb-cccc"]);
  assert.deepEqual(r.blocking.map(a => a.id), ["GHSA-zzzz-yyyy-xxxx"]);
  assert.equal(r.expired.length, 0);
});

test("after the expiry date the entry blocks and is reported as expired", () => {
  const r = judge(severeAdvisories(report), allowlist, "2027-01-03");
  assert.equal(r.allowed.length, 0);
  assert.deepEqual(r.blocking.map(a => a.id), ["GHSA-aaaa-bbbb-cccc", "GHSA-zzzz-yyyy-xxxx"]);
  assert.equal(r.expired.length, 1);
});

test("an id allowed for one package does not cover another package", () => {
  const r = judge([{ package: "other", id: "GHSA-aaaa-bbbb-cccc", title: "" }], allowlist, "2026-12-02");
  assert.equal(r.blocking.length, 1);
});
