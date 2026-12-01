import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// `npm run start` / `npm run app` launch the Electron that the desktop
// workspace installs (it is not hoisted to the root), from that workspace.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const desktop = JSON.parse(readFileSync(join(root, "desktop/package.json"), "utf8"));

test("start builds, then runs app with the passed-through arguments", () => {
  assert.equal(pkg.scripts.start, "npm run build && npm run app --");
});

test("app runs the desktop workspace's electron from that workspace", () => {
  assert.equal(pkg.scripts.app, `npm exec --workspace=${desktop.name} -- electron .`);
  assert.ok(desktop.devDependencies.electron, "electron is a desktop devDependency");
});

test("the desktop workspace resolves an electron binary", () => {
  const electronPkgPath = createRequire(join(root, "desktop/package.json")).resolve("electron/package.json");
  const electronPkg = JSON.parse(readFileSync(electronPkgPath, "utf8"));
  const bin = typeof electronPkg.bin === "string" ? electronPkg.bin : electronPkg.bin?.electron;
  assert.ok(bin, "electron declares a bin");
  assert.ok(existsSync(join(dirname(electronPkgPath), bin)), "electron's bin file exists");
});
