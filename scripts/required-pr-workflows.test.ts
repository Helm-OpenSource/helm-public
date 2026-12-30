import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

type Job = {
  name: string;
  services?: { mysql?: { ports: string[] } };
  if?: string;
  needs?: string[];
  outputs?: Record<string, string>;
  steps: Array<{ name?: string; id?: string; env?: Record<string, string>; run?: string; "continue-on-error"?: boolean }>;
};
type Workflow = { on: { pull_request: null | { types: string[] } }; jobs: Record<string, Job> };

function workflow(file: string): Workflow {
  return parse(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8"));
}

const ci = workflow("ci.yml");
const preflight = workflow("preflight.yml");
const required = ["type-check", "lint", "repo-guards", "validate-env", "build", "test", "quality-regression", "e2e"];
const selection = "${{ github.event_name == 'workflow_dispatch' || (github.event_name == 'pull_request' && contains(github.event.pull_request.labels.*.name, 'ci:required-checks')) }}";

const failOnSkippedPrerequisite = new Set(["build", "test", "quality-regression", "e2e"]);
const dependentSelection = "${{ always() && (" + selection.slice(4, -3) + ") }}";

describe("maintainer-selected protected PR workflows", () => {
  it("runs the own connection list regression after MySQL migration on selected PRs", () => {
    const job = ci.jobs["caio-access-gateway-mysql"];
    expect(job.if).toBe(selection);
    const prepare = job.steps.findIndex((step) => step.run === "npx tsx prisma/setup-db.ts prepare");
    const matches = job.steps.filter((step) => step.run?.includes("lib/ai-device/business-action-ai-access-list.mysql.test.ts"));
    expect(matches).toHaveLength(1);
    const [step] = matches;
    expect(prepare).toBeGreaterThanOrEqual(0);
    expect(job.steps.indexOf(step)).toBeGreaterThan(prepare);
    expect(step).not.toHaveProperty("if");
    expect(step["continue-on-error"]).not.toBe(true);
    expect(step.run?.trim().split("\n")).toEqual([
      "set -euo pipefail",
      ': "${CAIO_ACCESS_GATEWAY_DATABASE_URL:?Isolated MySQL database URL is required}"',
      'test "$DATABASE_URL" = "$CAIO_ACCESS_GATEWAY_DATABASE_URL"',
      'export MEMBER_MCP_DATABASE_URL="$CAIO_ACCESS_GATEWAY_DATABASE_URL"',
      "npx --no-install vitest run --config vitest.public.config.ts lib/ai-device/business-action-ai-access-list.mysql.test.ts",
    ]);
  });

  it("requires all confirmed memory status MySQL suites after migration on labelled PRs", () => {
    const jobId = "caio-access-gateway-mysql";
    const job = ci.jobs[jobId];
    expect(job.if).toBe(selection);
    expect(ci.jobs.build.needs).toContain(jobId);
    expect(ci.jobs.test.needs).toContain(jobId);
    const prepare = job.steps.findIndex((step) => step.run === "npx tsx prisma/setup-db.ts prepare");
    const run = job.steps.findIndex((step) => step.name === "Verify confirmed blocker and commitment status changes against MySQL");
    const workspaceReads = job.steps.findIndex((step) => step.name === "Verify terminal workspace reads against MySQL");
    expect(prepare).toBeGreaterThanOrEqual(0);
    expect(run).toBeGreaterThan(prepare);
    expect(workspaceReads).toBeGreaterThan(run);
    const step = job.steps[run];
    expect(step).not.toHaveProperty("if");
    expect(step["continue-on-error"]).not.toBe(true);
    expect(step.run).toContain("set -euo pipefail");
    expect(step.run).toContain('test "$DATABASE_URL" = "$CAIO_ACCESS_GATEWAY_DATABASE_URL"');
    expect(step.run).toContain('bash scripts/core-memory-status-fixture-grants.sh "${HELM_CI_MYSQL_DATABASE}" % with-commitment');
    expect(step.run).toContain('export HELM_MEMORY_STATUS_DATABASE_URL="mysql://${fixture_identity}@');
    expect(step.run).toContain('export MEMBER_MCP_DATABASE_URL="$DATABASE_URL"');
    expect(step.run).toContain(String.raw`npx --no-install vitest run --config vitest.public.config.ts --fileParallelism=false \
  lib/ai-device/business-action-blocker-status.mysql.test.ts \
  lib/ai-device/business-action-blocker-evolution.mysql.test.ts \
  lib/ai-device/business-action-commitment-status.mysql.test.ts`);
  });

  it("runs the operator terminal memory read regressions after MySQL migration on selected PRs", () => {
    const jobId = "caio-access-gateway-mysql";
    const job = ci.jobs[jobId];
    expect(job.if).toBe(selection);
    expect(ci.jobs.build.needs).toContain(jobId);
    expect(ci.jobs.test.needs).toContain(jobId);
    const prepare = job.steps.findIndex((step) => step.run === "npx tsx prisma/setup-db.ts prepare");
    const matches = job.steps.filter((step) => step.run?.includes("lib/ai-device/business-action-memory-read-routes.mysql.test.ts"));
    expect(matches).toHaveLength(1);
    const [step] = matches;
    expect(prepare).toBeGreaterThanOrEqual(0);
    expect(job.steps.indexOf(step)).toBeGreaterThan(prepare);
    expect(step).not.toHaveProperty("if");
    expect(step["continue-on-error"]).not.toBe(true);
    expect(step.run?.trim().split("\n")).toEqual([
      "set -euo pipefail",
      ': "${CAIO_ACCESS_GATEWAY_DATABASE_URL:?Isolated MySQL database URL is required}"',
      'test "$DATABASE_URL" = "$CAIO_ACCESS_GATEWAY_DATABASE_URL"',
      'export MEMBER_MCP_DATABASE_URL="$CAIO_ACCESS_GATEWAY_DATABASE_URL"',
      "npx --no-install vitest run --config vitest.public.config.ts --fileParallelism=false " +
        "lib/ai-device/business-action-memory-read-routes.mysql.test.ts lib/ai-device/business-action-memory-references.mysql.test.ts",
    ]);
  });

  it("publishes each MySQL service on runner loopback only", () => {
    const mysqlJobs = Object.entries(ci.jobs).filter(([, job]) => job.services?.mysql);
    expect(mysqlJobs.length).toBeGreaterThan(0);
    for (const [id, job] of mysqlJobs) {
      expect(job.services?.mysql?.ports, id).toEqual(["127.0.0.1:3306:3306"]);
    }
  });

  it("runs workspace-read database tests on labelled PRs using the migrated MySQL service", () => {
    const job = ci.jobs["caio-access-gateway-mysql"];
    expect(job.if).toBe(selection);
    const prepare = job.steps.findIndex((step) => step.run === "npx tsx prisma/setup-db.ts prepare");
    const run = job.steps.findIndex((step) => step.run?.includes("lib/ai-device/business-action-workspace-read-routes.mysql.test.ts"));
    expect(prepare).toBeGreaterThanOrEqual(0);
    expect(run).toBeGreaterThan(prepare);
    expect(job.steps[run].run).toContain('export MEMBER_MCP_DATABASE_URL="${DATABASE_URL}"');
    expect(job.steps[run].run).toContain("lib/ai-device/business-action-delta-events.mysql.test.ts");
    expect(job.steps[run]).not.toHaveProperty("if");
    expect(job.steps[run].run?.trim().split("\n")).toContain(
      "npx --no-install vitest run --config vitest.public.config.ts lib/ai-device/business-action-support-pack-reads.mysql.test.ts",
    );
    expect(job.steps[run].run).toContain("GRANT SELECT (workspaceId, eventType, objectType, createdAt)");
    expect(job.steps[run].run).toContain("export DELTA_EVENT_READER_DATABASE_URL=");
    expect(job.steps[run].run).toMatch(/--user=root --batch\s+rm -f "\$\{RUNNER_TEMP\}\/helm-delta-events-root"/);
    expect(job.steps[run]["continue-on-error"]).not.toBe(true);
  });

  it("accepts PR updates and checks the persisted opt-in label on each event", () => {
    // GitHub's default pull_request events include opened, reopened and synchronize.
    for (const definition of [ci, preflight]) {
      expect(definition.on).toHaveProperty("pull_request");
      if (definition.on.pull_request) expect(definition.on.pull_request.types).toContain("synchronize");
    }
    expect(preflight.jobs.preflight.if).toBe(selection);
  });

  it("runs the business-action device session regression after MySQL migration on selected PRs", () => {
    const job = ci.jobs["caio-access-gateway-mysql"];
    expect(job.if).toBe(selection);
    const prepare = job.steps.findIndex((step) => step.run === "npx tsx prisma/setup-db.ts prepare");
    const matches = job.steps.filter((step) => step.run?.includes("lib/ai-device/business-action-device.mysql.test.ts"));
    expect(matches).toHaveLength(1);
    const [step] = matches;
    expect(prepare).toBeGreaterThanOrEqual(0);
    expect(job.steps.indexOf(step)).toBeGreaterThan(prepare);
    expect(step).not.toHaveProperty("if");
    expect(step["continue-on-error"]).not.toBe(true);
    expect(step.run?.trim().split("\n")).toEqual([
      "set -euo pipefail",
      ': "${CAIO_ACCESS_GATEWAY_DATABASE_URL:?Isolated MySQL database URL is required}"',
      'test "$DATABASE_URL" = "$CAIO_ACCESS_GATEWAY_DATABASE_URL"',
      'export MEMBER_MCP_DATABASE_URL="$CAIO_ACCESS_GATEWAY_DATABASE_URL"',
      "npx --no-install vitest run --config vitest.public.config.ts lib/ai-device/business-action-device.mysql.test.ts",
    ]);
  });

  it("runs the operator terminal billing read regression after MySQL migration on selected PRs", () => {
    const jobId = "caio-access-gateway-mysql";
    const job = ci.jobs[jobId];
    expect(job.if).toBe(selection);
    expect(ci.jobs.build.needs).toContain(jobId);
    expect(ci.jobs.test.needs).toContain(jobId);
    const prepare = job.steps.findIndex((step) => step.run === "npx tsx prisma/setup-db.ts prepare");
    const matches = job.steps.filter((step) => step.run?.includes("lib/ai-device/business-action-billing-read-routes.mysql.test.ts"));
    expect(matches).toHaveLength(1);
    const [step] = matches;
    expect(prepare).toBeGreaterThanOrEqual(0);
    expect(job.steps.indexOf(step)).toBeGreaterThan(prepare);
    expect(step).not.toHaveProperty("if");
    expect(step["continue-on-error"]).not.toBe(true);
    expect(step.run?.trim().split("\n")).toEqual([
      "set -euo pipefail",
      ': "${CAIO_ACCESS_GATEWAY_DATABASE_URL:?Isolated MySQL database URL is required}"',
      'test "$DATABASE_URL" = "$CAIO_ACCESS_GATEWAY_DATABASE_URL"',
      'export MEMBER_MCP_DATABASE_URL="$CAIO_ACCESS_GATEWAY_DATABASE_URL"',
      "npx --no-install vitest run --config vitest.public.config.ts lib/ai-device/business-action-billing-read-routes.mysql.test.ts",
    ]);
  });

  it("runs the member role hierarchy and account guard regressions after MySQL migration on selected PRs", () => {
    const jobId = "caio-access-gateway-mysql";
    const job = ci.jobs[jobId];
    expect(job.if).toBe(selection);
    expect(ci.jobs.build.needs).toContain(jobId);
    expect(ci.jobs.test.needs).toContain(jobId);
    const prepare = job.steps.findIndex((step) => step.run === "npx tsx prisma/setup-db.ts prepare");
    const matches = job.steps.filter((step) => step.run?.includes("features/settings/member-rank.mysql.test.ts"));
    expect(matches).toHaveLength(1);
    const [step] = matches;
    expect(prepare).toBeGreaterThanOrEqual(0);
    expect(job.steps.indexOf(step)).toBeGreaterThan(prepare);
    expect(step).not.toHaveProperty("if");
    expect(step["continue-on-error"]).not.toBe(true);
    expect(step).toHaveProperty("env.SEAT_DEVICE_MYSQL_REQUIRED", "1");
    expect(step.run?.trim().split("\n")).toEqual([
      "set -euo pipefail",
      ': "${CAIO_ACCESS_GATEWAY_DATABASE_URL:?Isolated MySQL database URL is required}"',
      'test "$DATABASE_URL" = "$CAIO_ACCESS_GATEWAY_DATABASE_URL"',
      'export SEAT_DEVICE_DATABASE_URL="$CAIO_ACCESS_GATEWAY_DATABASE_URL"',
      "npx --no-install vitest run --config vitest.public.config.ts --fileParallelism=false features/settings/member-rank.mysql.test.ts features/settings/account-guards.mysql.test.ts features/settings/platform-accounts.mysql.test.ts",
    ]);
  });

  it("runs the signup account regression after MySQL migration on selected PRs", () => {
    const jobId = "caio-access-gateway-mysql";
    const job = ci.jobs[jobId];
    expect(job.if).toBe(selection);
    expect(ci.jobs.build.needs).toContain(jobId);
    expect(ci.jobs.test.needs).toContain(jobId);
    const prepare = job.steps.findIndex((step) => step.run === "npx tsx prisma/setup-db.ts prepare");
    const matches = job.steps.filter((step) => step.run?.includes("features/auth/signup-existing-account.mysql.test.ts"));
    expect(matches).toHaveLength(1);
    const [step] = matches;
    expect(prepare).toBeGreaterThanOrEqual(0);
    expect(job.steps.indexOf(step)).toBeGreaterThan(prepare);
    expect(step).not.toHaveProperty("if");
    expect(step["continue-on-error"]).not.toBe(true);
    expect(step.run?.trim().split("\n")).toEqual([
      "set -euo pipefail",
      ': "${CAIO_ACCESS_GATEWAY_DATABASE_URL:?Isolated MySQL database URL is required}"',
      'test "$DATABASE_URL" = "$CAIO_ACCESS_GATEWAY_DATABASE_URL"',
      "npx --no-install vitest run --config vitest.public.config.ts features/auth/signup-existing-account.mysql.test.ts",
    ]);
  });

  it("activates exactly the protected CI jobs and their existing prerequisites", () => {
    const pending = [...required];
    const visited = new Set<string>();
    while (pending.length) {
      const id = pending.pop()!;
      // This dependency runs on every PR. Its unconditional path is checked separately below.
      if (visited.has(id) || id === "billing-renewal-gate") continue;
      visited.add(id);
      expect(ci.jobs[id].if, id).toBe(failOnSkippedPrerequisite.has(id) ? dependentSelection : selection);
      if (failOnSkippedPrerequisite.has(id)) {
        expect(ci.jobs[id].steps[0].run).toContain("UPSTREAM_RESULTS");
      }
      pending.push(...(ci.jobs[id].needs ?? []));
    }
    const selected = Object.keys(ci.jobs).filter((id) => ci.jobs[id].if === selection || ci.jobs[id].if === dependentSelection);
    expect(selected.sort()).toEqual([...visited].sort());
    const validation = ci.jobs["validate-env"].steps.find((step) => step.run === "npm run validate:env");
    expect(validation).toBeDefined();
    expect(validation?.["continue-on-error"]).not.toBe(true);
  });

  it("runs the coach queue MySQL regression after migrations on a labelled PR", () => {
    const job = ci.jobs["caio-access-gateway-mysql"];
    expect(job.if).toBe(selection);
    const prepare = job.steps.findIndex((step) => step.run === "npx tsx prisma/setup-db.ts prepare");
    const run = job.steps.findIndex((step) => step.run?.includes("lib/helm-v2/player-coach-queue.mysql.test.ts"));
    expect(prepare).toBeGreaterThanOrEqual(0);
    expect(run).toBeGreaterThan(prepare);
    expect(job.steps[run].run).toContain("set -euo pipefail");
    expect(job.steps[run].run).toContain('"${CAIO_ACCESS_GATEWAY_DATABASE_URL:?');
    expect(job.steps[run].run).toContain('test "$DATABASE_URL" = "$CAIO_ACCESS_GATEWAY_DATABASE_URL"');
    expect(job.steps[run].run).toContain('export MEMBER_MCP_DATABASE_URL="$CAIO_ACCESS_GATEWAY_DATABASE_URL"');
    expect(job.steps[run]["continue-on-error"]).not.toBe(true);
  });
});

describe("blocking spend grant upgrade", () => {
  const job = ci.jobs["billing-renewal-upgrade"];
  const gate = ci.jobs["billing-renewal-gate"];
  const upgrade = job.steps.find(step => step.id === "upgrade")!;
  it("requires the pinned upgrade and its receipt on ordinary PRs and in both protected paths", () => {
    expect(ci.on).toHaveProperty("pull_request");
    expect(job.if).toBeUndefined();
    expect(job.needs).toBeUndefined();
    expect(job.outputs?.verified).toBe("${{ steps.upgrade.outputs.verified }}");
    expect(upgrade).not.toHaveProperty("if");
    expect(upgrade["continue-on-error"]).not.toBe(true);
    expect(upgrade.run).toContain("npm run test:billing:upgrade");
    expect(gate.needs).toEqual(["billing-renewal-upgrade"]);
    expect(gate.if).toBe("${{ always() }}");
    expect(gate.steps).toHaveLength(1);
    expect(gate.steps[0]).not.toHaveProperty("if");
    expect(gate.steps[0]["continue-on-error"]).not.toBe(true);
    expect(gate.steps[0].env).toEqual({
      RESULT: "${{ needs.billing-renewal-upgrade.result }}",
      VERIFIED: "${{ needs.billing-renewal-upgrade.outputs.verified }}",
    });
    for (const id of ["build", "test"]) expect(ci.jobs[id].needs).toContain("billing-renewal-gate");
  });

  it("retains applied renewals and tests earlier rollbacks with real repayments on a separate database", () => {
    const steps = ci.jobs["model-egress-mysql"].steps;
    const billing = steps.findIndex(step => step.run === "npm run test:billing:mysql");
    const rollback = steps.findIndex(step => step.run?.includes("rollback_billing_inflow_repay.sql"));
    expect(billing).toBeGreaterThan(-1);
    const owner = steps.findIndex(step => step.run?.includes("lib/billing/prepaid/owner-wallet.mysql.test.ts"));
    expect(owner).toBeGreaterThan(billing);
    expect(steps[owner]).not.toHaveProperty("if");
    expect(steps[owner].env).toMatchObject({ OWNER_WALLET_MYSQL: "1", BILLING_MYSQL_DATABASE_URL: "${{ env.DATABASE_URL }}" });
    expect(rollback).toBeGreaterThan(owner);
    const step = steps[rollback];
    expect(step).not.toHaveProperty("if");
    expect(step["continue-on-error"]).not.toBe(true);
    let last = -1;
    for (const command of ["set -euo pipefail", "rollback_billing_settlement_movement.sql", 'test "$count" -gt 0',
      "rollback refused: prepaid evidence exists", "rollback refused: consumer accounts exist", "export HELM_CI_MYSQL_DATABASE=helm_billing_rollback_ci",
      "npm run db:migrate", "lib/billing/credit/inflow-repay.mysql.test.ts", 'q <"$resolution"', 'q <"$windows"', 'q <"$movement"', 'q <"$rollout"',
      "rollback_billing_reconciliation_indexes.sql", "rollback_billing_inflow_repay.sql", "rollback refused: repayment rows exist",
      "npm run db:migrate", "lib/billing/renewals/renewal.mysql.test.ts", 'q <"$movement"', 'test "$count" -gt 0',
      "rollback refused: renewal pending or applied", "npm run db:migrate", 'q <"$resolution"', 'q <"$windows"',
      "settles exactly once into the journal", "rollback refused: movement evidence or read grants exist",
      "npm run db:migrate", "INSERT INTO PayerAccount", 'if output="$(q <"$resolution" 2>&1)"; then',
      "rollback refused: consumer accounts exist", 'test "$(q -N -e "$prepaid_state")" = "$before"']) {
      const index = step.run!.indexOf(command, last + 1);
      expect(index, command).toBeGreaterThan(last);
      last = index;
    }
  });

  it("accepts both isolated CI targets for each suite used after switching to the rollback database", () => {
    for (const file of ["credit/inflow-repay", "renewals/renewal", "reservations/reservations"]) {
      const suite = readFileSync(new URL(`../lib/billing/${file}.mysql.test.ts`, import.meta.url), "utf8");
      expect(suite, file).toContain('!["/helm_caio_p1d_ci", "/helm_billing_rollback_ci"].includes(parsed.pathname)');
    }
  });

  it("refuses resolution rollback for an unused consumer before removing tables or migration history", () => {
    const sql = readFileSync(new URL("../prisma/rollback/20261229_rollback_billing_prepaid_resolution.sql", import.meta.url), "utf8");
    const checks = sql.split(/DROP TABLE|DELETE FROM _prisma_migrations/i, 1)[0];
    expect(checks).toMatch(/later billing migration[\s\S]*prepaid evidence exists[\s\S]*IF EXISTS \(SELECT 1 FROM PayerAccount WHERE kind = 'consumer'\) THEN\s+SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'rollback refused: consumer accounts exist'/);
  });

  it("executes the workflow checks against missing, skipped, failed and wrong-revision results", () => {
    const sha = "f".repeat(40);
    const previous = "08c28bba964472edf6e0c84e4eae148bd527cb50";
    const renewal = "renewal-upgrade: PASS " + previous;
    const movement = "movement-upgrade: PASS " + previous + " " + sha;
    const receipt = renewal + "\n" + movement;
    // Exercise the exact gate shell. Only the expensive producer is replaced in this negative test.
    const produce = (output: string, code: number) => {
      const dir = mkdtempSync(join(tmpdir(), "upgrade-gate-"));
      const file = join(dir, "output");
      try {
        writeFileSync(file, "");
        const { status } = spawnSync("bash", ["-c", 'npm() { echo "$OUTPUT"; return "$CODE"; }\n' + upgrade.run!], {
          env: { PATH: process.env.PATH, GITHUB_SHA: sha, GITHUB_OUTPUT: file, OUTPUT: output, CODE: String(code) },
        });
        return { status, verified: readFileSync(file, "utf8").trim() };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    };
    expect(produce(receipt, 0)).toEqual({ status: 0, verified: "verified=" + sha });
    for (const result of [produce("", 0), produce("skipped", 0), produce(renewal, 0), produce(movement, 0),
      produce(receipt.replace(sha, "a".repeat(40)), 0), produce(receipt, 1)]) {
      expect(result.status).not.toBe(0);
      expect(result.verified).toBe("");
    }
    const verify = (result: string, verified: string) => spawnSync("bash", ["-c", gate.steps[0].run!], {
      env: { GITHUB_SHA: sha, RESULT: result, VERIFIED: verified },
    }).status;
    expect(verify("success", sha)).toBe(0);
    for (const state of ["", "skipped", "cancelled", "failure"]) expect(verify(state, sha)).not.toBe(0);
    for (const evidence of ["", "wrong-sha"]) expect(verify("success", evidence)).not.toBe(0);
  });
});
