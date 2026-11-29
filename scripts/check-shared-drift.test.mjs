import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { compareManifest, hashSharedSources } from "./check-shared-drift.mjs";

test("hashes nested shared files by repository-relative path", () => {
  const root = mkdtempSync(join(tmpdir(), "shared-drift-"));
  try {
    mkdirSync(join(root, "pkg/src/nested"), { recursive: true });
    writeFileSync(join(root, "pkg/src/b.ts"), "export const b = 1;\n");
    writeFileSync(join(root, "pkg/src/nested/a.ts"), "export const a = 1;\n");
    const hashes = hashSharedSources(root, ["pkg/src"]);
    assert.deepEqual(Object.keys(hashes), ["pkg/src/b.ts", "pkg/src/nested/a.ts"]);
    assert.match(hashes["pkg/src/b.ts"], /^[0-9a-f]{64}$/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reports changed, missing, and unlisted files", () => {
  assert.deepEqual(compareManifest({ a: "1" }, { a: "1" }), []);
  assert.deepEqual(compareManifest({ a: "1", b: "2" }, { a: "9", c: "3" }), [
    "a: contents differ from the manifest",
    "b: listed in the manifest but missing",
    "c: not listed in the manifest",
  ]);
});
