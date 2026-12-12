import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

type Job = {
  name: string;
  services?: { mysql?: { ports: string[] } };
  if?: string;
  needs?: string[];
  steps: Array<{ run?: string; "continue-on-error"?: boolean }>;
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
});
