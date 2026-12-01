import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { checks as signedReceiptChecks } from "./ci/verify-jenkins-receipt.mjs";

type Job = {
  name: string;
  services?: { mysql?: { ports: string[] } };
  if?: string;
  needs?: string[];
  "continue-on-error"?: boolean | string;
  steps: Array<{
    name?: string;
    run?: string;
    env?: Record<string, string>;
    with?: { script?: string };
    "continue-on-error"?: boolean | string;
  }>;
};
type Workflow = { on: Record<string, unknown>; jobs: Record<string, Job> };

function workflow(file: string): Workflow {
  return parse(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8"));
}

const ci = workflow("ci.yml");
const preflight = workflow("preflight.yml");
const requiredCiNames = {
  "type-check": "Type Check",
  lint: "Lint",
  "repo-guards": "Repo Guards",
  "validate-env": "Validate Environment",
  build: "Build",
  test: "Test",
  "quality-regression": "Public Guard Regression",
  e2e: "Public Structure Smoke",
};
const preflightName = "Lint + Typecheck + Boundary";
const prEvent = "github.event_name == 'pull_request'";
const selection = "${{ " + prEvent + " }}";

const dependentSelection = "${{ always() && " + prEvent + " }}";
const prOrDispatch = "github.event_name == 'workflow_dispatch' || " + prEvent;
const baseChecks = ["type-check", "lint", "repo-guards"];
const mysqlChecks = [
  "model-egress-mysql", "caio-access-gateway-mysql", "caio-inference-mysql", "caio-context-memory-mysql",
  "caio-audit-state-mysql", "caio-attention-mysql", "caio-goal-ledger-mysql",
];
const extraMysqlChecks = ["caio-stage1-mysql", "caio-pro-v1-mysql", "member-gateway-signal-mysql"];
const directNeeds = {
  build: [...baseChecks, ...mysqlChecks],
  test: [...baseChecks, ...mysqlChecks, ...extraMysqlChecks],
  "quality-regression": [...baseChecks, "sidebar-navigation"],
  e2e: [...baseChecks, "browser-regression", "password-management"],
};

describe("默认运行的原生 PR 门禁", () => {
  it("每个 MySQL 服务仅绑定 runner 回环地址", () => {
    const mysqlJobs = Object.entries(ci.jobs).filter(([, job]) => job.services?.mysql);
    expect(mysqlJobs.length).toBeGreaterThan(0);
    for (const [id, job] of mysqlJobs) {
      expect(job.services?.mysql?.ports, id).toEqual(["127.0.0.1:3306:3306"]);
    }
  });

  it("使用默认 PR 活动类型并保留 push 分支范围", () => {
    // 默认活动类型包括 opened、reopened 和 synchronize。
    for (const definition of [ci, preflight]) {
      expect(definition.on).toEqual({ pull_request: null, push: { branches: ["main", "develop"] } });
    }
    expect(preflight.jobs.preflight.if).toBe(selection);
  });

  it("默认运行全部必需 CI 检查及其前置", () => {
    const conditions: Record<string, string | undefined> = {
      ...Object.fromEntries(Object.keys(directNeeds).map((id) => [id, dependentSelection])),
      ...Object.fromEntries([...extraMysqlChecks, "browser-regression"].map((id) => [id, prOrDispatch])),
      "sidebar-navigation": undefined,
      "password-management": undefined,
    };
    const pending = Object.keys(requiredCiNames);
    const visited = new Set<string>();
    while (pending.length) {
      const id = pending.pop()!;
      if (visited.has(id)) continue;
      visited.add(id);
      expect(ci.jobs[id].if, id).toBe(id in conditions ? conditions[id] : selection);
      pending.push(...(ci.jobs[id].needs ?? []));
    }
    const validation = ci.jobs["validate-env"].steps.find((step) => step.run === "npm run validate:env");
    expect(validation).toBeDefined();
  });

  it("必需 job 及其直接依赖禁止软失败和有条件的首步", () => {
    const allowedContinueOnError = [undefined, false];
    for (const [definition, requiredIds] of [[ci, Object.keys(requiredCiNames)], [preflight, ["preflight"]]] as const) {
      const ids = new Set(requiredIds.flatMap((id) => [id, ...(definition.jobs[id].needs ?? [])]));
      for (const id of ids) {
        const job = definition.jobs[id];
        expect(allowedContinueOnError, id).toContain(job["continue-on-error"]);
        expect(job.steps[0], id).not.toHaveProperty("if");
        for (const [index, step] of job.steps.entries()) {
          expect(allowedContinueOnError, `${id} step ${index + 1}`).toContain(step["continue-on-error"]);
        }
      }
    }
  });

  it.each(Object.entries(directNeeds))("%s 有完整的直接依赖", (id, needs) => {
    expect(ci.jobs[id].if).toBe(dependentSelection);
    expect(ci.jobs[id].needs?.toSorted()).toEqual(needs.toSorted());
  });

  it.each(Object.entries(directNeeds))("%s 实际执行首步并拒绝非成功或空结果", (id, needs) => {
    const firstStep = ci.jobs[id].steps[0];
    expect(firstStep.env?.UPSTREAM_RESULTS).toBe("${{ toJSON(needs.*.result) }}");
    const command = firstStep.run;
    expect(command).toBeTruthy();
    if (!command) throw new Error(`Missing upstream check command for ${id}`);

    const success = needs.map(() => "success");
    const nonSuccess = ["failure", "skipped", "cancelled"];
    const cases = [success, [], ...nonSuccess.flatMap((status) => [
      [status, ...success.slice(1)],
      [...success.slice(0, -1), status],
    ])];
    for (const results of cases) {
      const upstreamResults = JSON.stringify(results);
      const result = spawnSync("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", command], {
        env: { ...process.env, UPSTREAM_RESULTS: upstreamResults },
        encoding: "utf8",
        timeout: 5_000,
      });
      expect(result.error, upstreamResults).toBeUndefined();
      expect(result.signal, upstreamResults).toBeNull();
      expect(result.status, `${upstreamResults}: ${result.stderr}`).not.toBeNull();
      expect(result.status === 0, upstreamResults).toBe(results === success);
    }
  });

  it("浏览器回归复用同一次运行覆盖成员设置", () => {
    const memberSpec = "tests/e2e/formal-trial-flow.spec.ts";
    const steps = ci.jobs["browser-regression"].steps;
    const discoveryIndex = steps.findIndex((step) => step.run === `npx --no-install playwright test ${memberSpec} --list`);
    const browserIndex = steps.findIndex((step) => step.run === "npm run e2e:browser");
    expect(discoveryIndex).toBeGreaterThanOrEqual(0);
    expect(browserIndex).toBeGreaterThan(discoveryIndex);
    expect(steps[discoveryIndex]).not.toHaveProperty("if");
    expect(steps[browserIndex]).not.toHaveProperty("if");
    const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    const browserCommand = packageJson.scripts["e2e:browser"].split(/\s+/u);
    expect(browserCommand).toContain(memberSpec);
    expect(browserCommand).toContain("--forbid-only");
    expect(existsSync(new URL(`../${memberSpec}`, import.meta.url))).toBe(true);
  });

  it("九个必需检查仅在 PR 上使用正式名称", () => {
    const jobs: Record<string, Job> = { ...ci.jobs, preflight: preflight.jobs.preflight };
    for (const [id, name] of Object.entries({ ...requiredCiNames, preflight: preflightName })) {
      expect(jobs[id].name, id).toBe("${{ " + prEvent + " && '" + name + "' || 'Native " + name + " (inactive)' }}");
    }
  });

  it("Jenkins 已验签回执通过发布脚本逐项写入九个独立检查名", async () => {
    const requiredNames = [preflightName, ...Object.values(requiredCiNames)];
    expect(signedReceiptChecks).toEqual(requiredNames);

    const receipt = workflow("core-jenkins-receipt.yml");
    const publishStep = receipt.jobs.verify.steps.find((step) => step.name === "Publish verified checks on the reviewed head");
    expect(publishStep?.env?.VERIFIED).toBe("${{ steps.verify.outputs.verified }}");
    const publisher = publishStep?.with?.script;
    if (!publisher) throw new Error("Missing Jenkins receipt publishing script");

    const verified = {
      pr: 42, build: 7, base: "a".repeat(40), head: "b".repeat(40),
      merge: "c".repeat(40), tested: "c".repeat(40), checks: requiredNames,
    };
    const published: { name: string; head_sha: string }[] = [];
    await runInNewContext(`(async () => {\n${publisher}\n})()`, {
      process: { env: { VERIFIED: JSON.stringify(verified) } },
      context: { repo: { owner: "example", repo: "core" }, serverUrl: "https://github.com", runId: 8 },
      github: {
        rest: {
          pulls: { get: async () => ({ data: {
            state: "open", base: { ref: "main", sha: verified.base }, head: { sha: verified.head },
            merge_commit_sha: verified.merge,
          } }) },
          checks: { create: async (check: (typeof published)[number]) => { published.push(check); } },
        },
      },
    }, { timeout: 5_000 });
    expect(published).toHaveLength(9);
    expect(published.map((check) => check.head_sha)).toEqual(requiredNames.map(() => verified.head));
    const publishedNames = published.map((check) => check.name);
    expect(publishedNames).toEqual(requiredNames.map((name) => `Jenkins / ${name}`));
    expect(publishedNames.filter((name) => requiredNames.includes(name))).toEqual([]);
  });
});
