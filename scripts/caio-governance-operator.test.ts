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
writeFileSync(inputFile, JSON.stringify({}));

function cli(args: string[], env: Record<string, string> = {}, input?: string) {
  const run = spawnSync(process.execPath, [
    "--import", "tsx", "--import", "./scripts/node-hooks/allow-server-only.mjs", "scripts/caio-governance-operator.ts", ...args,
  ], {
    cwd: process.cwd(),
    encoding: "utf8",
    timeout: 60_000,
    input,
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", DATABASE_URL: UNREACHABLE, ...env },
  });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

const runArgs = [
  "--operation=readObservationPrograms", "--workspace-id=workspace-1", "--actor-user-id=user-1",
  `--input-file=${inputFile}`,
];

const UNAVAILABLE = { operation: "readObservationPrograms", applied: false, ok: false, code: "unavailable" };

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
      expect(JSON.parse(lines[0])).toEqual(UNAVAILABLE);
      expect(run.stderr).toBe("");
      expectNoLeak(run.stdout);
    },
    90_000,
  );

  it("without --json, prints the same result as indented JSON", () => {
    const run = cli(runArgs, { NODE_ENV: "development" });
    expect(run.status).toBe(1);
    expect(run.stdout.split("\n").filter(Boolean).length).toBeGreaterThan(1);
    expect(JSON.parse(run.stdout)).toEqual(UNAVAILABLE);
    expect(run.stderr).toBe("");
    expectNoLeak(run.stdout);
  }, 90_000);

  it("reports usage errors as JSON on stdout with exit code 2, before any database access", () => {
    const run = cli([...runArgs, "--apply", "--json"]);
    expect(run.status).toBe(2);
    expect(JSON.parse(run.stdout)).toEqual({
      operation: "readObservationPrograms", applied: false, ok: false, code: "usage", reason: "read_only_operation_takes_no_apply",
    });
    expect(run.stderr).toBe("");
  }, 90_000);

  it("refuses --apply on the inventory confirmation read the same way", () => {
    const run = cli(["--operation=readAssetInventoryConfirmation", "--workspace-id=workspace-1", "--actor-user-id=user-1",
      `--input-file=${inputFile}`, "--apply", "--json"]);
    expect(run.status).toBe(2);
    expect(JSON.parse(run.stdout)).toEqual({
      operation: "readAssetInventoryConfirmation", applied: false, ok: false, code: "usage", reason: "read_only_operation_takes_no_apply",
    });
    expect(run.stderr).toBe("");
  }, 90_000);

  it("names no operation in a usage error when the given one is not registered, and never echoes it", () => {
    const run = cli(["--operation=notARegisteredOperation", "--workspace-id=workspace-1", "--actor-user-id=user-1",
      `--input-file=${inputFile}`, "--json"]);
    expect(run.status).toBe(2);
    expect(JSON.parse(run.stdout)).toEqual({ operation: null, applied: false, ok: false, code: "usage", reason: "unknown_operation" });
    expect(run.stdout).not.toContain("notARegisteredOperation");
  }, 90_000);

  it("in production, keeps the database client's structured category events on stderr and nothing else", () => {
    const run = cli([...runArgs, "--json"], { NODE_ENV: "production" });
    expect(run.status).toBe(1);
    expect(run.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line))).toEqual([UNAVAILABLE]);
    const events = run.stderr.split("\n").filter(Boolean);
    expect(events.length).toBeGreaterThan(0);
    for (const line of events) {
      expect(JSON.parse(line)).toEqual({ event: "database_client_error", category: expect.stringMatching(/^[a-z_]+$/u) });
    }
    expectNoLeak(run.stdout);
    expectNoLeak(run.stderr);
  }, 90_000);

  it("reads a write's input from stdin, so the reason never sits in the arguments, and never echoes it", () => {
    const writeArgs = ["--operation=confirmCatalogInventory", "--workspace-id=workspace-1", "--actor-user-id=user-1",
      "--input-file=/dev/stdin", "--apply", "--json"];
    const input = JSON.stringify({ assetId: "asset-1", expectedVersion: 1, reason: "stdin-only reason", evidenceRefs: ["evidence:stdin"] });
    // Valid JSON on stdin: the run gets as far as the database, which is unreachable here.
    const reached = cli(writeArgs, { NODE_ENV: "development" }, input);
    expect(reached.status).toBe(1);
    expect(JSON.parse(reached.stdout)).toEqual({ operation: "confirmCatalogInventory", applied: false, ok: false, code: "unavailable" });
    expect(reached.stderr).toBe("");
    expectNoLeak(reached.stdout);
    // Not JSON on stdin: refused before any database access, without echoing what was sent.
    const garbled = cli(writeArgs, { NODE_ENV: "development" }, "stdin-only reason, not JSON");
    expect(garbled.status).toBe(1);
    expect(JSON.parse(garbled.stdout)).toEqual({
      operation: "confirmCatalogInventory", applied: false, ok: false, code: "input_invalid", reason: "input_file_unreadable_or_not_json",
    });
    for (const run of [reached, garbled]) expect(run.stdout).not.toContain("stdin-only");
  }, 90_000);

  it("prints help offline", () => {
    const run = cli(["--help"]);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("readObservationPrograms");
    expect(run.stdout).toContain("readAssetInventoryConfirmation");
    expect(run.stdout).toContain("confirmCatalogInventory");
    expect(run.stdout).toContain("withdrawCatalogInventoryConfirmation");
    expect(run.stdout).toContain("renewObservationProgram");
    expect(run.stderr).toBe("");
  }, 90_000);
});
