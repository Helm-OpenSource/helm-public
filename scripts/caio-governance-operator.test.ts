import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

// Runs the real CLI entry point as a child process, the way an operator does. The database URL points at a
// closed local port, so every run that reaches the database fails to connect.
const UNREACHABLE = "mysql://cli_user@127.0.0.1:1/cli_unreachable";
const dir = mkdtempSync(path.join(tmpdir(), "caio-governance-cli-"));
const inputFile = path.join(dir, "input.json");
writeFileSync(inputFile, JSON.stringify({ assetId: "asset-1" }));

function cli(args: string[], env: Record<string, string> = {}) {
  const run = spawnSync(process.execPath, [
    "--import", "tsx", "--import", "./scripts/node-hooks/allow-server-only.mjs", "scripts/caio-governance-operator.ts", ...args,
  ], {
    cwd: process.cwd(),
    encoding: "utf8",
    timeout: 60_000,
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", DATABASE_URL: UNREACHABLE, ...env },
  });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

const runArgs = [
  "--operation=readAssetInventoryConfirmation", "--workspace-id=workspace-1", "--actor-user-id=user-1",
  `--input-file=${inputFile}`,
];

function expectNoLeak(text: string) {
  for (const leak of ["127.0.0.1", ":1", "cli_unreachable", "cli_user", "prisma", "Prisma", "invocation", "scripts/", "lib/", dir]) {
    expect(text).not.toContain(leak);
  }
}

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("caio governance CLI output", () => {
  it.each(["development", "test"])(
    "with --json, prints exactly one JSON line with a closed code when the database is unreachable (NODE_ENV=%s)",
    (nodeEnv) => {
      const run = cli([...runArgs, "--json"], { NODE_ENV: nodeEnv });
      expect(run.status).toBe(1);
      const lines = run.stdout.split("\n").filter(Boolean);
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0])).toEqual({ ok: false, code: "unavailable" });
      expect(run.stderr).toBe("");
      expectNoLeak(run.stdout);
    },
    90_000,
  );

  it("without --json, prints the same result as indented JSON", () => {
    const run = cli(runArgs, { NODE_ENV: "development" });
    expect(run.status).toBe(1);
    expect(run.stdout.split("\n").filter(Boolean).length).toBeGreaterThan(1);
    expect(JSON.parse(run.stdout)).toEqual({ ok: false, code: "unavailable" });
    expect(run.stderr).toBe("");
    expectNoLeak(run.stdout);
  }, 90_000);

  it("reports usage errors as JSON on stdout with exit code 2, before any database access", () => {
    const run = cli([...runArgs, "--apply", "--json"]);
    expect(run.status).toBe(2);
    expect(JSON.parse(run.stdout)).toEqual({ ok: false, code: "usage", reason: "read_only_operation_takes_no_apply" });
    expect(run.stderr).toBe("");
  }, 90_000);

  it("prints help offline", () => {
    const run = cli(["--help"]);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("readAssetInventoryConfirmation");
    expect(run.stderr).toBe("");
  }, 90_000);
});
