import type { PrismaClient } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { MailConfig } from "./config";
import type { MailCredentialVault } from "./credential-vault";
import type { MailImapConnector } from "./imap";
import { destroyOrphanedCredentials, destroyRetiredCredentials, purgeDisconnectingMailboxes, type MailCleanupDeps } from "./purge";
import { applyMailRetention } from "./retention";
import { disconnectMailboxesOfDepartedOwners, syncMailboxOnce } from "./sync";
import { MAIL_WORKER_CLEANUP_BUDGET_SECONDS, runMailWorkerCli, runMailWorkerPass, type MailWorkerDeps } from "./worker";

/**
 * The worker's scheduling, with every step it calls replaced: what runs, in which order, how many at once, how often,
 * and what the command line prints and returns. What each step does to the database, and which mailboxes the due query
 * selects, is tested against MySQL in lib/mail/worker.mysql.test.ts and the steps' own test files.
 */

/** Stands in for the client the command line opens when none is passed in. */
const prismaClients = vi.hoisted(() => [] as Array<{ options: unknown; disconnected: boolean }>);
vi.mock("@prisma/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@prisma/client")>()),
  PrismaClient: class {
    readonly record: { options: unknown; disconnected: boolean };
    constructor(options: unknown) {
      this.record = { options, disconnected: false };
      prismaClients.push(this.record);
    }
    async $queryRaw() {
      return [];
    }
    async $disconnect() {
      this.record.disconnected = true;
    }
  },
}));
vi.mock("./purge", () => ({
  destroyOrphanedCredentials: vi.fn(),
  destroyRetiredCredentials: vi.fn(),
  purgeDisconnectingMailboxes: vi.fn(),
}));
vi.mock("./retention", () => ({ MAIL_RETENTION_BATCH: 500, applyMailRetention: vi.fn() }));
vi.mock("./sync", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./sync")>()),
  disconnectMailboxesOfDepartedOwners: vi.fn(),
  syncMailboxOnce: vi.fn(),
}));

const T0 = new Date("2026-12-03T08:00:00.000Z");
const HOUR_MS = 3_600_000;

const CONFIG: MailConfig = Object.freeze({
  imapHost: "imap.example.com",
  imapPort: 993,
  allowedDomains: ["example.com"],
  backfillDays: 180,
  bodyRetentionDays: 365,
  headerRetentionDays: 1095,
  syncIntervalSeconds: 300,
  syncConcurrency: 2,
  fetchMaxBytes: 52_428_800,
  bodyMaxBytes: 1_048_576,
  noticeUrl: null,
});

const vault: MailCredentialVault = {
  seal: async () => "unused",
  open: async () => "unused",
  destroy: async () => {},
  destroyRequired: true,
};
const connectImap: MailImapConnector = async () => {
  throw new Error("the steps are replaced; nothing connects");
};

let clock: Date;
let order: string[];
let due: string[];
let heartbeats: Date[];
let lines: string[];

/** The due query is the only statement the worker sends itself. */
const db = { $queryRaw: vi.fn(async () => { order.push("due"); return due.map((id) => ({ id })); }) } as unknown as PrismaClient;

const deps = (overrides: Partial<MailWorkerDeps> = {}): MailWorkerDeps => ({
  db,
  now: () => new Date(clock.getTime()),
  connectImap,
  vault,
  config: CONFIG,
  workerId: "worker-a",
  writeHeartbeat: async (at) => {
    order.push("heartbeat");
    heartbeats.push(at);
  },
  syncEnabled: true,
  state: { retentionCompletedAt: null },
  ...overrides,
});

/** Runs `work` with the CLI's SIGTERM and SIGINT listeners the only ones, so emitting a signal reaches nothing of the test runner's. */
async function withOwnSignals<T>(work: () => Promise<T>): Promise<T> {
  const others = { SIGTERM: process.listeners("SIGTERM"), SIGINT: process.listeners("SIGINT") };
  process.removeAllListeners("SIGTERM");
  process.removeAllListeners("SIGINT");
  try {
    return await work();
  } finally {
    for (const [signal, listeners] of Object.entries(others)) for (const listener of listeners) process.on(signal, listener);
  }
}

const jsonLines = () => lines.filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as Record<string, unknown>);

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("HELM_MEMBER_MAIL_DATABASE", "helm_member_mail");
  clock = T0;
  order = [];
  due = [];
  heartbeats = [];
  lines = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
  }
  vi.mocked(destroyOrphanedCredentials).mockImplementation(async () => (order.push("orphans"), 0));
  vi.mocked(disconnectMailboxesOfDepartedOwners).mockImplementation(async () => (order.push("departed"), 0));
  vi.mocked(destroyRetiredCredentials).mockImplementation(async () => (order.push("retired"), 0));
  vi.mocked(purgeDisconnectingMailboxes).mockImplementation(async () => (order.push("purge"), { purged: 0, pending: 0, oldestPendingSeconds: null }));
  vi.mocked(syncMailboxOnce).mockImplementation(async (_deps, mailboxId) => {
    order.push(`sync:${mailboxId}`);
    return { outcome: "synced", inserted: 1, placeholders: 0, duplicates: 0 };
  });
  vi.mocked(applyMailRetention).mockImplementation(async () => (order.push("retention"), { bodiesPurged: 0, messagesDeleted: 0 }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  delete process.env.HELM_MEMBER_MAIL_ENABLED;
});

describe("mail worker pass", () => {
  it("a pass purges before it syncs", async () => {
    due = ["mb-1"];

    const summary = await runMailWorkerPass(deps({ writeHeartbeat: undefined }));

    // The departed-owner check runs exactly once per pass, over every mailbox, before the purge, so a departed owner's
    // mailbox is erased in the same pass. Both come before the steps that wait on the vault for credentials no mailbox
    // holds any more, so a slow vault cannot hold up an erasure behind them.
    expect(order).toEqual(["departed", "purge", "orphans", "retired", "due", "sync:mb-1", "retention"]);
    expect(disconnectMailboxesOfDepartedOwners).toHaveBeenCalledTimes(1);
    expect(vi.mocked(disconnectMailboxesOfDepartedOwners).mock.calls[0]).toEqual([db, { now: T0 }]);
    expect(summary).toEqual({
      ok: true,
      at: T0.toISOString(),
      failed: [],
      orphansDestroyed: 0,
      departed: 0,
      retiredCleared: 0,
      purged: 0,
      purgePending: 0,
      oldestPendingSeconds: null,
      synced: 1,
      skipped: 0,
      authFailed: 0,
      retention: { bodiesPurged: 0, messagesDeleted: 0 },
    });
  });

  it("each step reads the clock afresh and the cleanup steps share one budget from the start of the pass", async () => {
    const seen: Array<{ step: string; now: number; stop: boolean }> = [];
    const record = (step: string, cleanup: MailCleanupDeps) => seen.push({ step, now: cleanup.now().getTime(), stop: cleanup.shouldStop!() });
    vi.mocked(purgeDisconnectingMailboxes).mockImplementation(async (cleanup) => {
      record("purge", cleanup);
      return { purged: 0, pending: 3, oldestPendingSeconds: 10 };
    });
    vi.mocked(destroyOrphanedCredentials).mockImplementation(async (cleanup) => {
      clock = new Date(T0.getTime() + (MAIL_WORKER_CLEANUP_BUDGET_SECONDS * 1000 - 1));
      record("orphans", cleanup);
      return 0;
    });
    vi.mocked(destroyRetiredCredentials).mockImplementation(async (cleanup) => {
      clock = new Date(T0.getTime() + MAIL_WORKER_CLEANUP_BUDGET_SECONDS * 1000);
      record("retired", cleanup);
      return 0;
    });
    vi.mocked(applyMailRetention).mockImplementation(async (input) => {
      order.push(`retention@${input.now.getTime() - T0.getTime()}`);
      return { bodiesPurged: 0, messagesDeleted: 0 };
    });
    due = ["mb-1"];

    const summary = await runMailWorkerPass(deps());

    expect(seen).toEqual([
      { step: "purge", now: T0.getTime(), stop: false },
      { step: "orphans", now: T0.getTime() + MAIL_WORKER_CLEANUP_BUDGET_SECONDS * 1000 - 1, stop: false },
      { step: "retired", now: T0.getTime() + MAIL_WORKER_CLEANUP_BUDGET_SECONDS * 1000, stop: true },
    ]);
    expect(MAIL_WORKER_CLEANUP_BUDGET_SECONDS).toBeLessThan(600);
    // The budget holds back only the cleanup; the due mailbox is still synced, and retention gets the current time.
    expect(order).toContain("sync:mb-1");
    expect(order).toContain(`retention@${MAIL_WORKER_CLEANUP_BUDGET_SECONDS * 1000}`);
    expect(summary).toMatchObject({ purgePending: 3, oldestPendingSeconds: 10, synced: 1 });
  });

  it("no more than the configured number of mailboxes connect at once", async () => {
    due = ["mb-1", "mb-2", "mb-3", "mb-4", "mb-5"];
    let running = 0;
    let peak = 0;
    const finish: Array<() => void> = [];
    vi.mocked(syncMailboxOnce).mockImplementation(async (_deps, mailboxId) => {
      running += 1;
      peak = Math.max(peak, running);
      order.push(`sync:${mailboxId}`);
      await new Promise<void>((resolve) => finish.push(resolve));
      running -= 1;
      return { outcome: mailboxId === "mb-2" ? "auth_failed" : mailboxId === "mb-3" ? "lease_busy" : "verified", inserted: 0, placeholders: 0, duplicates: 0 };
    });

    const pass = runMailWorkerPass(deps());
    // Let the slowest one hold its slot while the other slot works through the rest of the queue.
    for (let released = 0; released < 5; released += 1) {
      await vi.waitFor(() => expect(finish.length).toBeGreaterThan(released));
      expect(running).toBeLessThanOrEqual(CONFIG.syncConcurrency);
      finish[released === 0 ? 1 : released === 1 ? 0 : released]!();
    }
    const summary = await pass;

    expect(peak).toBe(CONFIG.syncConcurrency);
    expect(order.filter((step) => step.startsWith("sync:")).sort()).toEqual(due.map((id) => `sync:${id}`));
    expect(summary).toMatchObject({ synced: 3, authFailed: 1, skipped: 1 });
  });

  it("a slow mailbox holds one slot only: the rest of the queue goes through the other", async () => {
    due = ["slow", "mb-2", "mb-3", "mb-4"];
    let releaseSlow!: () => void;
    vi.mocked(syncMailboxOnce).mockImplementation(async (_deps, mailboxId) => {
      order.push(`sync:${mailboxId}`);
      if (mailboxId === "slow") await new Promise<void>((resolve) => (releaseSlow = resolve));
      return { outcome: "synced", inserted: 0, placeholders: 0, duplicates: 0 };
    });

    const pass = runMailWorkerPass(deps());
    await vi.waitFor(() => expect(order).toContain("sync:mb-4"));
    releaseSlow();
    await pass;

    expect(order.filter((step) => step.startsWith("sync:"))).toEqual(["sync:slow", "sync:mb-2", "sync:mb-3", "sync:mb-4"]);
  });

  it("retention runs on the first pass and not again within 24 hours", async () => {
    const state = { retentionCompletedAt: null };

    await runMailWorkerPass(deps({ state }));
    clock = new Date(T0.getTime() + 24 * HOUR_MS - 1);
    expect((await runMailWorkerPass(deps({ state }))).retention).toBeNull();
    clock = new Date(T0.getTime() + 24 * HOUR_MS);
    expect((await runMailWorkerPass(deps({ state }))).retention).toEqual({ bodiesPurged: 0, messagesDeleted: 0 });

    expect(applyMailRetention).toHaveBeenCalledTimes(2);
  });

  it("the daily retention run takes batches until both kinds are below a full batch, and sums them", async () => {
    const batches = [
      { bodiesPurged: 500, messagesDeleted: 12 },
      { bodiesPurged: 500, messagesDeleted: 0 },
      { bodiesPurged: 7, messagesDeleted: 0 },
    ];
    vi.mocked(applyMailRetention).mockImplementation(async () => batches.shift()!);
    const state = { retentionCompletedAt: null as Date | null };

    expect((await runMailWorkerPass(deps({ state }))).retention).toEqual({ bodiesPurged: 1007, messagesDeleted: 12 });
    expect(applyMailRetention).toHaveBeenCalledTimes(3);
    expect(state.retentionCompletedAt).toEqual(T0);
  });

  it("a retention run cut short by the budget carries on in the next pass", async () => {
    vi.mocked(applyMailRetention).mockImplementation(async () => {
      clock = new Date(clock.getTime() + MAIL_WORKER_CLEANUP_BUDGET_SECONDS * 1000);
      return { bodiesPurged: 500, messagesDeleted: 0 };
    });
    const state = { retentionCompletedAt: null as Date | null };

    expect((await runMailWorkerPass(deps({ state }))).retention).toEqual({ bodiesPurged: 500, messagesDeleted: 0 });
    expect(state.retentionCompletedAt).toBeNull();
    vi.mocked(applyMailRetention).mockImplementation(async () => ({ bodiesPurged: 3, messagesDeleted: 0 }));
    expect((await runMailWorkerPass(deps({ state }))).retention).toEqual({ bodiesPurged: 3, messagesDeleted: 0 });
    expect(state.retentionCompletedAt).not.toBeNull();
  });

  it("the heartbeat is written after each pass", async () => {
    due = ["mb-1", "mb-2"];
    vi.mocked(purgeDisconnectingMailboxes).mockImplementation(async (cleanup) => {
      order.push("purge");
      // Two mailboxes erased.
      await cleanup.afterMailbox!();
      await cleanup.afterMailbox!();
      return { purged: 2, pending: 0, oldestPendingSeconds: null };
    });
    vi.mocked(syncMailboxOnce).mockImplementation(async (_deps, mailboxId) => {
      order.push(`sync:${mailboxId}`);
      clock = new Date(clock.getTime() + 1000);
      return { outcome: "synced", inserted: 0, placeholders: 0, duplicates: 0 };
    });

    await runMailWorkerPass(deps({ config: { ...CONFIG, syncConcurrency: 1 } }));

    // After every mailbox purged or synced, so a long pass still shows signs of life, and once more at the end of the pass.
    expect(order).toEqual([
      "departed",
      "purge", "heartbeat", "heartbeat",
      "orphans", "retired",
      "due", "sync:mb-1", "heartbeat", "sync:mb-2", "heartbeat",
      "retention", "heartbeat",
    ]);
    expect(heartbeats.at(-1)).toEqual(new Date(T0.getTime() + 2000));
  });

  it("a heartbeat that cannot be written is logged and the pass goes on", async () => {
    due = ["mb-1"];
    const summary = await runMailWorkerPass(deps({
      writeHeartbeat: async () => {
        throw new Error("EACCES /run/heartbeat");
      },
    }));

    expect(summary).toMatchObject({ ok: true, synced: 1 });
    expect(jsonLines()).toContainEqual({ event: "mail_worker_heartbeat", code: "heartbeat_failed" });
    expect(lines.join("\n")).not.toContain("EACCES");
  });

  it("a failing step is logged with its name only, and the steps after it still run", async () => {
    // A failed departure step is not among the steps that may simply be passed over: the due query itself leaves out
    // personal mailboxes whose owner is no longer an active member (lib/mail/worker.mysql.test.ts), so syncing after it
    // fails cannot reach a departed member's mailbox. Here a step that guards nothing of the sort fails.
    due = ["mb-1"];
    vi.mocked(destroyRetiredCredentials).mockImplementation(async () => {
      throw new Error("connection lost while talking to alice@example.com");
    });
    vi.mocked(syncMailboxOnce).mockImplementation(async (_deps, mailboxId) => {
      order.push(`sync:${mailboxId}`);
      throw new Error("deadlock on alice@example.com");
    });

    const summary = await runMailWorkerPass(deps({ writeHeartbeat: undefined }));

    expect(order).toEqual(["departed", "purge", "orphans", "due", "sync:mb-1", "retention"]);
    expect(summary).toMatchObject({ ok: false, failed: ["retired"], synced: 0, skipped: 1 });
    expect(jsonLines()).toEqual([
      { event: "mail_worker_step", step: "retired", code: "step_failed" },
      { event: "mail_worker_sync", mailboxId: "mb-1", code: "sync_failed" },
    ]);
    expect(lines.join("\n")).not.toMatch(/alice|example\.com|connection lost|deadlock/u);
  });

  it("with sync switched off the pass still erases and applies retention, and connects to no mailbox", async () => {
    due = ["mb-1"];

    const summary = await runMailWorkerPass(deps({ syncEnabled: false }));

    expect(order).toEqual(["departed", "purge", "orphans", "retired", "retention", "heartbeat"]);
    expect(syncMailboxOnce).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ ok: true, synced: 0 });
  });

  it("once a stop is asked for, no further mailbox or step is started", async () => {
    due = ["mb-1", "mb-2", "mb-3"];
    let stop = false;
    vi.mocked(syncMailboxOnce).mockImplementation(async (_deps, mailboxId) => {
      order.push(`sync:${mailboxId}`);
      stop = true;
      return { outcome: "synced", inserted: 0, placeholders: 0, duplicates: 0 };
    });

    await runMailWorkerPass(deps({ config: { ...CONFIG, syncConcurrency: 1 }, stopRequested: () => stop }));

    expect(order).toEqual(["departed", "purge", "orphans", "retired", "due", "sync:mb-1", "heartbeat", "heartbeat"]);
  });
});

describe("mail worker command line", () => {
  const cli = (argv: string[], overrides: Partial<MailWorkerDeps> = {}) =>
    runMailWorkerCli(argv, { db, now: () => new Date(clock.getTime()), connectImap, vault, config: CONFIG, workerId: "worker-a", ...overrides });

  it('with the flag off the CLI prints "disabled" and exits 0', async () => {
    due = ["mb-1"];

    expect(await cli(["--once"])).toBe(0);

    expect(lines[0]).toBe('{"ok":true,"code":"disabled"}');
    expect(jsonLines()[1]).toMatchObject({ event: "mail_worker_start" });
    // Switched off, the worker stops syncing but still erases and applies retention: the 24-hour erase promise holds
    // whether the switch is on or off.
    expect(syncMailboxOnce).not.toHaveBeenCalled();
    expect(order).toEqual(["departed", "purge", "orphans", "retired", "retention"]);
    expect(jsonLines()[2]).toMatchObject({ ok: true, synced: 0 });
  });

  it("an unknown argument exits 2", async () => {
    expect(await cli(["--once", "--password=hunter2"])).toBe(2);

    expect(jsonLines()).toEqual([{ ok: false, code: "usage", reason: "unknown argument" }]);
    expect(lines.join("\n")).not.toContain("hunter2");
    expect(order).toEqual([]);
  });

  it.each([
    ["--interval-seconds=9"],
    ["--interval-seconds=3601"],
    ["--interval-seconds=30.5"],
    ["--heartbeat-file=run/heartbeat"],
    ["--heartbeat-file="],
  ])("%s is a usage error", async (arg) => {
    expect(await cli(["--once", arg])).toBe(2);
    expect(order).toEqual([]);
  });

  it("without a client passed in, the command line opens its own with Prisma's logging off and closes it on return", async () => {
    prismaClients.length = 0;
    vi.stubEnv("DATABASE_URL", "mysql://worker@db.example.com:3306/helm");
    try {
      expect(await runMailWorkerCli(["--once"], { now: () => clock, connectImap, vault, config: CONFIG, workerId: "worker-a", syncEnabled: true })).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(prismaClients).toEqual([{ options: { datasources: { db: { url: "mysql://worker@db.example.com:3306/helm" } }, log: [] }, disconnected: true }]);
  });

  it("a configuration error exits 1 before any step, naming the key but no value", async () => {
    process.env.HELM_MEMBER_MAIL_ENABLED = "true";
    vi.stubEnv("HELM_MEMBER_MAIL_IMAP_HOST", "imap.example.com:993");

    expect(await runMailWorkerCli(["--once"], { db, now: () => clock, connectImap, vault, workerId: "worker-a" })).toBe(1);

    expect(jsonLines()).toEqual([{ ok: false, code: "config_invalid", reason: expect.stringContaining("HELM_MEMBER_MAIL_IMAP_HOST") }]);
    expect(lines.join("\n")).not.toContain("imap.example.com");
    expect(order).toEqual([]);
    vi.unstubAllEnvs();
  });

  it("--once prints one summary line and exits 1 when a step failed", async () => {
    process.env.HELM_MEMBER_MAIL_ENABLED = "true";
    vi.mocked(purgeDisconnectingMailboxes).mockRejectedValue(new Error("lost"));

    expect(await cli(["--once"])).toBe(1);

    expect(jsonLines()).toEqual([
      { event: "mail_worker_start", layout: expect.any(String) },
      { event: "mail_worker_step", step: "purge", code: "step_failed" },
      expect.objectContaining({ ok: false, failed: ["purge"] }),
    ]);
  });

  it("without the mail database key it exits 1 before any step or client, naming the key", async () => {
    process.env.HELM_MEMBER_MAIL_ENABLED = "true";
    vi.stubEnv("HELM_MEMBER_MAIL_DATABASE", "");
    prismaClients.length = 0;

    expect(await runMailWorkerCli(["--once"], { now: () => clock, connectImap, vault, config: CONFIG, workerId: "worker-a" })).toBe(1);

    expect(jsonLines()).toEqual([{ ok: false, code: "config_invalid", reason: expect.stringContaining("HELM_MEMBER_MAIL_DATABASE") }]);
    expect(prismaClients).toEqual([]);
    expect(order).toEqual([]);
  });

  it("with the switch off too: the erasure needs the mail tables just the same", async () => {
    vi.stubEnv("HELM_MEMBER_MAIL_DATABASE", "");

    expect(await cli(["--once"])).toBe(1);

    expect(jsonLines()).toEqual([
      { ok: true, code: "disabled" },
      { ok: false, code: "config_invalid", reason: expect.stringContaining("HELM_MEMBER_MAIL_DATABASE") },
    ]);
    expect(db.$queryRaw).not.toHaveBeenCalled();
    expect(order).toEqual([]);
  });

  it("an invalid mail database name exits 1 without echoing it", async () => {
    vi.stubEnv("HELM_MEMBER_MAIL_DATABASE", "mail;drop");

    expect(await cli(["--once"])).toBe(1);

    expect(lines.join("\n")).not.toContain("mail;drop");
    expect(order).toEqual([]);
  });

  it.each([
    ["helm_member_mail", "same"],
    ["helm", "separate"],
  ])("with the main database %s the start-up line says %s and names neither database", async (main, layout) => {
    vi.stubEnv("DATABASE_URL", `mysql://worker@db.example.com:3306/${main}`);

    expect(await runMailWorkerCli(["--once"], { now: () => clock, connectImap, vault, config: CONFIG, workerId: "worker-a", syncEnabled: false })).toBe(0);

    expect(jsonLines()[1]).toEqual({ event: "mail_worker_start", layout });
    expect(lines.filter((line) => line.includes("mail_worker_start")).join("\n")).not.toMatch(/helm/u);
  });

  it("the heartbeat file is replaced whole with the time of each write", async () => {
    process.env.HELM_MEMBER_MAIL_ENABLED = "true";
    const fs = await import("node:fs/promises");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mail-worker-test-"));
    try {
      const file = path.join(dir, "heartbeat");
      // Written to a temporary file and renamed over the old one, so a reader never sees a truncated file: the
      // heartbeat ends up a new file, not the old one rewritten in place, and no temporary file is left behind.
      await fs.writeFile(file, "previous\n");
      const before = (await fs.stat(file)).ino;
      expect(await cli(["--once", `--heartbeat-file=${file}`], { writeHeartbeat: undefined })).toBe(0);
      expect(await fs.readFile(file, "utf8")).toBe(`${T0.toISOString()}\n`);
      expect((await fs.stat(file)).ino).not.toBe(before);
      expect(await fs.readdir(dir)).toEqual(["heartbeat"]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("SIGTERM lets the mailbox in hand finish, starts no other, wakes the loop from its sleep and exits 0", async () => {
    process.env.HELM_MEMBER_MAIL_ENABLED = "true";
    due = ["mb-1", "mb-2"];
    let finished = false;
    vi.mocked(syncMailboxOnce).mockImplementation(async (_deps, mailboxId) => {
      order.push(`sync:${mailboxId}`);
      process.emit("SIGTERM");
      await new Promise((resolve) => setTimeout(resolve, 10));
      finished = true;
      return { outcome: "synced", inserted: 0, placeholders: 0, duplicates: 0 };
    });

    // No --once: without the signal this would loop for good.
    const code = await withOwnSignals(async () => {
      const result = await cli(["--interval-seconds=3600"], { config: { ...CONFIG, syncConcurrency: 1 } });
      expect(process.listenerCount("SIGTERM")).toBe(0);
      return result;
    });

    expect(code).toBe(0);
    expect(finished).toBe(true);
    expect(order.filter((step) => step.startsWith("sync:"))).toEqual(["sync:mb-1"]);
  });

  it("SIGTERM during the sleep between passes ends the loop at once", async () => {
    process.env.HELM_MEMBER_MAIL_ENABLED = "true";
    // A signal follows every log line. Should a stopping worker ever log again, that second signal must show up here as
    // a call, not end the test run.
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as typeof process.exit);
    vi.mocked(console.log).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
      // The first summary line: the pass is over and the loop is about to sleep for an hour.
      setTimeout(() => process.emit("SIGTERM"), 5);
    });

    const code = await withOwnSignals(async () => {
      const result = await cli(["--interval-seconds=3600"]);
      expect(process.listenerCount("SIGTERM")).toBe(0);
      return result;
    });

    expect(code).toBe(0);
    expect(jsonLines().filter((line) => "at" in line)).toHaveLength(1);
    expect(exit).not.toHaveBeenCalled();
  });

  it("SIGINT stops the loop as SIGTERM does", async () => {
    process.env.HELM_MEMBER_MAIL_ENABLED = "true";
    // A signal follows every log line. Should a stopping worker ever log again, that second signal must show up here as
    // a call, not end the test run.
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as typeof process.exit);
    vi.mocked(console.log).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
      setTimeout(() => process.emit("SIGINT"), 5);
    });

    const code = await withOwnSignals(async () => {
      const result = await cli(["--interval-seconds=3600"]);
      expect(process.listenerCount("SIGINT")).toBe(0);
      return result;
    });

    expect(code).toBe(0);
    expect(jsonLines().filter((line) => "at" in line)).toHaveLength(1);
    expect(exit).not.toHaveBeenCalled();
  });

  it("a second signal exits 1 at once, without waiting for the mailbox in hand", async () => {
    process.env.HELM_MEMBER_MAIL_ENABLED = "true";
    due = ["mb-1"];
    const exits: Array<number | string | null | undefined> = [];
    // Recorded instead of ending the test run; the real exit leaves the lease in hand to run out on its own.
    vi.spyOn(process, "exit").mockImplementation(((code?: number | string | null) => {
      exits.push(code);
    }) as typeof process.exit);
    vi.mocked(syncMailboxOnce).mockImplementation(async (_deps, mailboxId) => {
      order.push(`sync:${mailboxId}`);
      process.emit("SIGTERM");
      expect(exits).toEqual([]);
      process.emit("SIGINT");
      expect(exits).toEqual([1]);
      return { outcome: "synced", inserted: 0, placeholders: 0, duplicates: 0 };
    });

    await withOwnSignals(() => cli(["--interval-seconds=3600"], { config: { ...CONFIG, syncConcurrency: 1 } }));

    expect(exits).toEqual([1]);
  });
});
