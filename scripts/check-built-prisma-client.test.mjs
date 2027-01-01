import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./check-built-prisma-client.mjs", import.meta.url));
const PLAIN = 'e.x("@prisma/client-2c3a283f134fdcb6",()=>require("@prisma/client-2c3a283f134fdcb6"))';
const RUNTIME = 'e.x("@prisma/client-2c3a283f134fdcb6/runtime/library.js",()=>0)';

function run(t, files) {
  const root = mkdtempSync(path.join(os.tmpdir(), "built-prisma-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), body);
  }
  return spawnSync(process.execPath, [script, root], { encoding: "utf8" });
}

test("passes when every chunk uses the plain import", (t) => {
  const result = run(t, { "chunks/a.js": PLAIN, "app/b.js": "0" });
  assert.equal(result.status, 0, result.stderr);
});

test("fails and names the chunk that loads the runtime by its subpath", (t) => {
  const result = run(t, { "chunks/a.js": PLAIN, "chunks/deep/b.js": RUNTIME });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /1 server chunk\(s\).*b\.js/u);
});

test("ignores source maps, which quote the original source", (t) => {
  assert.equal(run(t, { "chunks/a.js": PLAIN, "chunks/a.js.map": RUNTIME }).status, 0);
});

test("fails when nothing matches, so a new build layout cannot pass unseen", (t) => {
  assert.equal(run(t, { "chunks/a.js": "0" }).status, 1);
});

test("runs after every npm build", () => {
  const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(scripts.postbuild, "node scripts/check-built-prisma-client.mjs");
});
