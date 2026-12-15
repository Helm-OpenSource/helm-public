import { randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { PrismaClient } from "@prisma/client";

import { getDatabaseNameFromUrl } from "@/lib/db-url";
import { isMemberMailEnabled } from "@/lib/feature-flags";
import { readEnvVarFromRootFiles } from "@/lib/root-env";

import { MailConfigError, readMailConfig, readMailDatabaseName } from "./config";
import { getMailCredentialVault } from "./credential-vault";
import { connectImapflow } from "./imap";
import { destroyOrphanedCredentials, destroyRetiredCredentials, purgeDisconnectingMailboxes, type MailCleanupDeps } from "./purge";
import { MAIL_RETENTION_BATCH, applyMailRetention } from "./retention";
import { MAILBOX_OWNER_IS_ACTIVE_MEMBER, disconnectMailboxesOfDepartedOwners, syncMailboxOnce, type MailSyncDeps } from "./sync";
import { mailDatabaseLayout, mailTables } from "./tables";

/**
 * The mail worker: one long-running process under the worker identity, the only one that opens member credentials and
 * connects to the mail server. Each pass, in order:
 *
 *   1. put into disconnect the personal mailboxes whose owner is no longer an active member: once per pass, over every
 *      mailbox, before the purge, so a departed member's mailbox is normally erased in the same pass;
 *   2. erase disconnecting mailboxes;
 *   3. destroy orphaned credentials (sealed for a row that was never written);
 *   4. destroy the retired credentials no sync pass will reach;
 *   5. sync the due mailboxes, at most `syncConcurrency` at a time. The due query itself leaves out personal mailboxes
 *      whose owner is no longer an active member, so a failed step 1 never lets one be synced;
 *   6. apply retention, at most once a day per process and on its first pass;
 *   7. write the heartbeat, which is also written after every mailbox purged or synced.
 *
 * The erasure comes before steps 3 and 4, which wait on the vault for credentials no mailbox holds any more, so a slow
 * vault does not hold an erasure back behind them under the shared budget.
 *
 * With HELM_MEMBER_MAIL_ENABLED off, step 5 is skipped and everything else runs: a disconnected mailbox is erased within
 * its deadline whether the feature is on or not. A failing step is logged by name and the later steps still run.
 * Logs carry mailbox ids, closed codes, step names and counts only.
 */

/**
 * Steps 1–4 start no new mailbox once this long has passed since the start of the pass; the rest wait for the next
 * pass. It is below one sync interval (300 s by default), so a backlog of erasures delays the due mailboxes by about
 * one interval at most, and well below the 600 s lease, so a pass never sits on cleanup for as long as a lease lasts.
 * A daily retention run gets the same budget, counted from its own start.
 */
export const MAIL_WORKER_CLEANUP_BUDGET_SECONDS = 240;
export const MAIL_RETENTION_INTERVAL_HOURS = 24;

const HOUR_MS = 3_600_000;

export type MailWorkerState = {
  /** When the last retention run finished draining both kinds; null until one has, in this process. */
  retentionCompletedAt: Date | null;
};
export type MailWorkerDeps = MailSyncDeps & {
  writeHeartbeat?: (at: Date) => Promise<void>;
  /** HELM_MEMBER_MAIL_ENABLED: false skips the sync and nothing else. */
  syncEnabled: boolean;
  /** Carried from pass to pass by the caller. */
  state: MailWorkerState;
  /** True once shutdown is asked for: the mailboxes in hand finish, nothing new starts. */
  stopRequested?: () => boolean;
};
export type MailWorkerStep = "orphans" | "departed" | "retired" | "purge" | "sync" | "retention";
export type MailWorkerPassSummary = {
  /** False when a step failed; `failed` names it. */
  ok: boolean;
  at: string;
  failed: MailWorkerStep[];
  orphansDestroyed: number;
  departed: number;
  retiredCleared: number;
  purged: number;
  purgePending: number;
  oldestPendingSeconds: number | null;
  synced: number;
  skipped: number;
  authFailed: number;
  retention: { bodiesPurged: number; messagesDeleted: number } | null;
};

function log(entry: Record<string, string | number>) {
  console.info(JSON.stringify(entry));
}

/**
 * The mailboxes due for a sync pass: PENDING_VERIFY or ACTIVE, and never tried or last tried earlier than
 * `intervalSeconds` ago. A connect or reconnect clears the attempt time, so a new password is tried on the next pass.
 * A personal mailbox whose owner is no longer an ACTIVE member is never due, whether or not the departure step has
 * disconnected it yet, so a failed departure step never lets such a mailbox be opened. A shared mailbox has no owner
 * and is due on its interval. Longest waiting first, never tried before all others.
 */
export async function listDueMailboxes(db: PrismaClient, input: { now: Date; intervalSeconds: number }): Promise<string[]> {
  const tables = mailTables();
  const cutoff = new Date(input.now.getTime() - input.intervalSeconds * 1000);
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    SELECT m.id FROM ${tables.Mailbox} m
    WHERE m.status IN ('PENDING_VERIFY', 'ACTIVE') AND (m.lastSyncAttemptAt IS NULL OR m.lastSyncAttemptAt < ${cutoff})
      AND (m.kind = 'SHARED' OR ${MAILBOX_OWNER_IS_ACTIVE_MEMBER})
    ORDER BY m.lastSyncAttemptAt, m.id`;
  return rows.map((row) => row.id);
}

/**
 * The worker's own database client, with Prisma's logging off. The shared client (lib/db) logs every failed query,
 * and a failed insert's message can quote the values it was given: a subject, an address, a piece of the body. The
 * worker reports such a failure by closed code instead. The connection string is found as lib/db finds it.
 */
function workerDatabaseUrl(): string | undefined {
  return process.env.DATABASE_URL ?? readEnvVarFromRootFiles("DATABASE_URL", { fileNames: [".env.local", ".env"] });
}

export function createMailWorkerDatabase(url: string | undefined = workerDatabaseUrl()): PrismaClient {
  return new PrismaClient({ ...(url ? { datasources: { db: { url } } } : {}), log: [] });
}

/** A heartbeat that cannot be written is the monitor's to notice; it must not stop an erasure. */
async function heartbeat(deps: MailWorkerDeps): Promise<void> {
  if (!deps.writeHeartbeat) return;
  try {
    await deps.writeHeartbeat(deps.now());
  } catch {
    log({ event: "mail_worker_heartbeat", code: "heartbeat_failed" });
  }
}

/** Runs the due mailboxes through `syncConcurrency` runners sharing one queue, so a slow mailbox holds one slot only. */
async function syncDueMailboxes(deps: MailWorkerDeps, stopping: () => boolean) {
  const queue = await listDueMailboxes(deps.db, { now: deps.now(), intervalSeconds: deps.config.syncIntervalSeconds });
  const counts = { synced: 0, skipped: 0, authFailed: 0 };
  const runner = async () => {
    for (let mailboxId = queue.shift(); mailboxId !== undefined && !stopping(); mailboxId = queue.shift()) {
      try {
        const { outcome } = await syncMailboxOnce(deps, mailboxId);
        if (outcome === "synced" || outcome === "verified") counts.synced += 1;
        else if (outcome === "auth_failed") counts.authFailed += 1;
        else counts.skipped += 1;
      } catch {
        // One mailbox's fault (the database, say) does not stop the others; its lease runs out if it could not be given
        // back. The error text may carry the address and is not logged.
        counts.skipped += 1;
        log({ event: "mail_worker_sync", mailboxId, code: "sync_failed" });
      }
      await heartbeat(deps);
    }
  };
  await Promise.all(Array.from({ length: Math.min(deps.config.syncConcurrency, queue.length) }, runner));
  return counts;
}

/**
 * Batches of retention until both kinds come back below a full batch, or the budget runs out or shutdown is asked for.
 * Only a drained run counts as the day's run; an interrupted one carries on in the next pass.
 */
async function runRetention(deps: MailWorkerDeps, stopping: () => boolean) {
  const started = deps.now();
  const total = { bodiesPurged: 0, messagesDeleted: 0 };
  for (;;) {
    const step = await applyMailRetention({ db: deps.db, now: deps.now(), config: deps.config });
    total.bodiesPurged += step.bodiesPurged;
    total.messagesDeleted += step.messagesDeleted;
    if (step.bodiesPurged < MAIL_RETENTION_BATCH && step.messagesDeleted < MAIL_RETENTION_BATCH) {
      deps.state.retentionCompletedAt = started;
      return total;
    }
    if (stopping() || deps.now().getTime() - started.getTime() >= MAIL_WORKER_CLEANUP_BUDGET_SECONDS * 1000) return total;
  }
}

export async function runMailWorkerPass(deps: MailWorkerDeps): Promise<MailWorkerPassSummary> {
  // Every step reaches the mail tables; without the mail database the pass is refused as a whole, not step by step.
  mailTables();
  const started = deps.now();
  const stopping = () => deps.stopRequested?.() ?? false;
  const budgetEnds = started.getTime() + MAIL_WORKER_CLEANUP_BUDGET_SECONDS * 1000;
  const cleanup: MailCleanupDeps = {
    db: deps.db,
    vault: deps.vault,
    now: deps.now,
    workerId: deps.workerId,
    shouldStop: () => stopping() || deps.now().getTime() >= budgetEnds,
    afterMailbox: () => heartbeat(deps),
  };
  const summary: MailWorkerPassSummary = {
    ok: true,
    at: started.toISOString(),
    failed: [],
    orphansDestroyed: 0,
    departed: 0,
    retiredCleared: 0,
    purged: 0,
    purgePending: 0,
    oldestPendingSeconds: null,
    synced: 0,
    skipped: 0,
    authFailed: 0,
    retention: null,
  };
  /** Runs a step unless shutdown was asked for; a failure is logged by the step's name only and the pass goes on. */
  const step = async <T>(name: MailWorkerStep, work: () => Promise<T>, record: (result: T) => void) => {
    if (stopping()) return;
    try {
      record(await work());
    } catch {
      summary.ok = false;
      summary.failed.push(name);
      log({ event: "mail_worker_step", step: name, code: "step_failed" });
    }
  };

  await step("departed", () => disconnectMailboxesOfDepartedOwners(deps.db, { now: deps.now() }), (n) => (summary.departed = n));
  await step("purge", () => purgeDisconnectingMailboxes(cleanup), (result) => {
    summary.purged = result.purged;
    summary.purgePending = result.pending;
    summary.oldestPendingSeconds = result.oldestPendingSeconds;
  });
  await step("orphans", () => destroyOrphanedCredentials(cleanup), (n) => (summary.orphansDestroyed = n));
  await step("retired", () => destroyRetiredCredentials(cleanup), (n) => (summary.retiredCleared = n));
  if (deps.syncEnabled) {
    await step("sync", () => syncDueMailboxes(deps, stopping), (counts) => Object.assign(summary, counts));
  }
  const { retentionCompletedAt } = deps.state;
  if (retentionCompletedAt === null || deps.now().getTime() - retentionCompletedAt.getTime() >= MAIL_RETENTION_INTERVAL_HOURS * HOUR_MS) {
    await step("retention", () => runRetention(deps, stopping), (result) => (summary.retention = result));
  }
  await heartbeat(deps);
  return summary;
}

/**
 * Written beside the target and renamed over it, so a monitor reading the file never sees it empty or half written.
 * Each write has its own temporary name: the runners of one worker may write at the same moment. One worker runs per
 * host (the deployment's service unit), so no lock is taken.
 */
async function writeHeartbeatFile(file: string, at: Date): Promise<void> {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${at.toISOString()}\n`, "utf8");
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

type CliArgs = { once: boolean; intervalMs: number; heartbeatFile: string | null };

/** Usage errors name the flag, never the value given: a mistyped command line can carry anything. */
function parseArgs(argv: readonly string[]): CliArgs | { error: string } {
  const args: CliArgs = { once: false, intervalMs: 30_000, heartbeatFile: null };
  for (const arg of argv) {
    if (arg === "--once") args.once = true;
    else if (arg.startsWith("--interval-seconds=")) {
      const raw = arg.slice("--interval-seconds=".length);
      const seconds = /^[0-9]+$/u.test(raw) ? Number(raw) : Number.NaN;
      if (!Number.isInteger(seconds) || seconds < 10 || seconds > 3600) return { error: "bad --interval-seconds" };
      args.intervalMs = seconds * 1000;
    } else if (arg.startsWith("--heartbeat-file=")) {
      const file = arg.slice("--heartbeat-file=".length);
      if (!path.isAbsolute(file)) return { error: "bad --heartbeat-file" };
      args.heartbeatFile = file;
    } else return { error: "unknown argument" };
  }
  return args;
}

/**
 * The worker's command line, also called by a deployment's own entry point after it has registered its credential
 * vault. Unless one is passed in, it opens its own database client (createMailWorkerDatabase) and closes it on return. Returns the exit code: 0 done or stopped, 2 usage error, 1 failure (configuration, or a step that failed
 * under --once). Prints one JSON line per pass. With the feature off it prints {"ok":true,"code":"disabled"} first and
 * goes on erasing. SIGTERM or SIGINT lets the mailboxes in hand finish and give back their leases, then returns; a
 * second one exits 1 at once.
 */
export async function runMailWorkerCli(argv: readonly string[], overrides: Partial<MailWorkerDeps> = {}): Promise<number> {
  const args = parseArgs(argv);
  if ("error" in args) {
    console.error(JSON.stringify({ ok: false, code: "usage", reason: args.error }));
    return 2;
  }
  const syncEnabled = overrides.syncEnabled ?? isMemberMailEnabled();
  if (!syncEnabled) console.log(JSON.stringify({ ok: true, code: "disabled" }));
  let config: MailSyncDeps["config"];
  let mailDatabase: string | null;
  try {
    config = overrides.config ?? readMailConfig();
    // Required whether the feature is on or off: the erasure the worker owes runs either way.
    mailDatabase = readMailDatabaseName();
    if (mailDatabase === null) throw new MailConfigError("HELM_MEMBER_MAIL_DATABASE is required");
  } catch (error) {
    if (!(error instanceof MailConfigError)) throw error;
    // The message names the key and never echoes its value.
    console.error(JSON.stringify({ ok: false, code: "config_invalid", reason: error.message }));
    return 1;
  }
  // Whether the mail tables share the main database, read from the connection string this process would use; neither
  // name is logged.
  log({ event: "mail_worker_start", layout: mailDatabaseLayout(mailDatabase, getDatabaseNameFromUrl(workerDatabaseUrl())) });

  let stopping = false;
  let wake: (() => void) | null = null;
  const onSignal = () => {
    // A second signal is someone who will not wait: exit now and let the leases in hand run out on their own, within
    // MAIL_SYNC_LEASE_SECONDS. Nothing is lost, since every message is stored in its own transaction.
    if (stopping) process.exit(1);
    stopping = true;
    wake?.();
  };
  const heartbeatFile = args.heartbeatFile;
  // A client the command line made itself is its own to close.
  const ownDb = overrides.db ? null : createMailWorkerDatabase();
  const deps: MailWorkerDeps = {
    db: overrides.db ?? ownDb!,
    now: overrides.now ?? (() => new Date()),
    connectImap: overrides.connectImap ?? connectImapflow,
    vault: overrides.vault ?? getMailCredentialVault(),
    config,
    // leaseOwner is VARCHAR(64).
    workerId: overrides.workerId ?? `mail-worker:${process.pid}:${randomUUID()}`,
    writeHeartbeat: overrides.writeHeartbeat ?? (heartbeatFile === null ? undefined : (at) => writeHeartbeatFile(heartbeatFile, at)),
    syncEnabled,
    state: overrides.state ?? { retentionCompletedAt: null },
    stopRequested: () => stopping || (overrides.stopRequested?.() ?? false),
  };

  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  try {
    for (;;) {
      try {
        const summary = await runMailWorkerPass(deps);
        console.log(JSON.stringify(summary));
        if (args.once) return summary.ok ? 0 : 1;
      } catch {
        // Steps catch their own failures, so this is a fault in the worker itself; the text is not logged.
        console.error(JSON.stringify({ ok: false, code: "pass_failed" }));
        if (args.once) return 1;
      }
      if (stopping) return 0;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, args.intervalMs);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      wake = null;
      if (stopping) return 0;
    }
  } finally {
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
    await ownDb?.$disconnect();
  }
}
