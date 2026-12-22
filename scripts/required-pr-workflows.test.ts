import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

type Job = {
  name: string;
  services?: { mysql?: { ports: string[] } };
  if?: string;
  needs?: string[];
  steps: Array<{ name?: string; run?: string; "continue-on-error"?: boolean }>;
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

  it("activates exactly the protected CI jobs and their existing prerequisites", () => {
    const pending = [...required];
    const visited = new Set<string>();
    while (pending.length) {
      const id = pending.pop()!;
      if (visited.has(id)) continue;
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
