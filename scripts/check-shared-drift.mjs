// Shared-code drift guard. packages/core/src and packages/sync-client/src are
// copied between Balance Desktop and Balance Cloud and must stay identical
// unless the owner approves a difference. This check fails when either tree
// differs from the checked-in SHA-256 manifest. The manifest only changes on
// purpose: run with --write after copying the shared sources, and land the
// same change in both repositories together.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const SHARED_ROOTS = ["packages/core/src", "packages/sync-client/src"];
export const MANIFEST_PATH = "packages/shared-code.sha256.json";

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path) : entry.isFile() ? [path] : [];
  });
}

// Maps each shared file (repository-relative, forward slashes) to the SHA-256
// of its exact bytes, sorted by path so the manifest diffs cleanly.
export function hashSharedSources(root, roots = SHARED_ROOTS) {
  const entries = roots.flatMap((sharedRoot) => walk(join(root, sharedRoot))).map((file) => [
    relative(root, file).split(sep).join("/"),
    createHash("sha256").update(readFileSync(file)).digest("hex"),
  ]);
  return Object.fromEntries(entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export function compareManifest(expected, actual) {
  const problems = [];
  for (const [path, hash] of Object.entries(expected)) {
    if (!(path in actual)) problems.push(`${path}: listed in the manifest but missing`);
    else if (actual[path] !== hash) problems.push(`${path}: contents differ from the manifest`);
  }
  for (const path of Object.keys(actual)) {
    if (!(path in expected)) problems.push(`${path}: not listed in the manifest`);
  }
  return problems;
}

function main() {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const actual = hashSharedSources(root);
  const manifestFile = join(root, MANIFEST_PATH);
  if (process.argv.includes("--write")) {
    writeFileSync(manifestFile, `${JSON.stringify(actual, null, 2)}\n`);
    console.log(`Wrote ${Object.keys(actual).length} shared-file hashes to ${MANIFEST_PATH}.`);
    return;
  }
  const problems = compareManifest(JSON.parse(readFileSync(manifestFile, "utf8")), actual);
  if (problems.length > 0) {
    throw new Error(
      `Shared code differs from ${MANIFEST_PATH}:\n${problems.join("\n")}\n` +
        "Shared sources must match the other edition. If this change is deliberate, " +
        "make it in both repositories and run `npm run shared:write` in each.",
    );
  }
  console.log(`Verified ${Object.keys(actual).length} shared files against ${MANIFEST_PATH}.`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
