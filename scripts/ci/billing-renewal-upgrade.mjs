// An executable (not a skipIf test): either both processes supply a verified receipt or the job fails.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkTarget } from "./billing-renewal-target.mjs";

const previous = "08c28bba964472edf6e0c84e4eae148bd527cb50"; // #754, before renewal readers or writes
const root = process.cwd();
const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
if (process.env.GITHUB_ACTIONS === "true") assert.equal(revision, process.env.GITHUB_SHA);
const target = await checkTarget(true);
const work = mkdtempSync(join(tmpdir(), "renewal-upgrade-"));
const env = { ...process.env, ...target, LLM_ENABLED: "false", HELM_MEMBER_MAIL_DATABASE: "" };
const nodeArgs = ["--import", "tsx", "--import", "./scripts/node-hooks/allow-server-only.mjs"];
function run(cwd, command, args, capture = false) {
  return execFileSync(command, args, { cwd, env, encoding: "utf8", stdio: ["ignore", capture ? "pipe" : "inherit", "inherit"] });
}
try {
  const archive = join(work, "source.tar");
  run(root, "git", ["archive", "--output", archive, previous]);
  run(work, "tar", ["-xf", archive]);
  assert(!existsSync(join(work, "lib/billing/renewals")));
  assert(!existsSync(join(work, "node_modules")));
  run(work, "npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--prefer-offline"]);
  run(work, "npm", ["run", "db:generate"]);
  run(work, "npm", ["run", "db:migrate"]);
  const fixture = "scripts/ci/billing-renewal-before.ts";
  for (const path of [fixture, "scripts/ci/billing-renewal-target.mjs"]) {
    copyFileSync(join(root, path), join(work, path));
  }
  const data = JSON.parse(run(work, process.execPath, [...nodeArgs, fixture], true));
  assert(data.paidId && data.unknown.reservationId && data.held.reservationId && data.request.previousGrantId);
  console.log("Previous Core", previous, "created and priced the original usage");
  const state = join(work, "usage.json");
  writeFileSync(state, JSON.stringify(data), { mode: 0o600 });
  run(root, "npm", ["run", "db:migrate"]);
  const receipt = run(root, process.execPath, [...nodeArgs, "scripts/ci/billing-renewal-after.ts", state], true);
  assert.equal(receipt.trim(), "mixed-blocked budget-carried pause-inherited original-settled original-released");
  console.log("renewal-upgrade: PASS", previous);
  assert(data.movement?.receipt?.chargeId && data.movement.pending.reservationId && data.movement.transactionId);
  const movement = run(root, process.execPath, [...nodeArgs, "scripts/ci/billing-movement-after.ts", state], true);
  assert.equal(movement.trim(), "original-unavailable insert-denied rollback-verified held-settled reader-verified");
  console.log("movement-upgrade: PASS", previous, revision);
} finally {
  rmSync(work, { recursive: true, force: true });
}
