import { ActorType, type PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { writeAuditLog } from "@/lib/audit";

import type { MailConfig } from "./config";
import type { MailCredentialVault } from "./credential-vault";
import type { MailImapConnector, MailImapSession } from "./imap";
import { MAIL_ORPHAN_BATCH, destroyOrphanedCredentials, type MailCleanupDeps } from "./purge";
import { MAIL_SYNC_MAX_MESSAGES_PER_PASS, MAIL_SYNC_PASS_DEADLINE_SECONDS } from "./sync";
import { closeMailTestClients, mailMysqlConfigured, mailTestClients, type MailTestClients } from "./testing/mysql-fixture";
import { listDueMailboxes, runMailWorkerCli, runMailWorkerPass, type MailWorkerDeps } from "./worker";

/**
 * The mail worker on a disposable MySQL (see lib/mail/testing/mysql-fixture.ts): which mailboxes a pass picks, what a
 * whole pass does to them, the orphaned-credential consumer, and a shutdown mid-pass. Every pass runs through the worker
 * identity with exactly its least-privilege grants; orphan records are written through the web identity, as the
 * connect action writes them. IMAP and the credential vault are in-memory fakes.
 */
const describeMysql = mailMysqlConfigured() ? describe.sequential : describe.skip;

const MAIL_TABLES = ["MailAttachment", "MailMessageBody", "MailMessage", "MailboxFolderState", "MailboxAccess", "Mailbox"];
const ORPHAN_ACTIONS = ["mail_credential_orphaned", "mail_credential_orphan_destroyed"];
const T0 = new Date("2026-12-03T08:00:00.000Z");
const INTERVAL_MS = 300_000;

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

type FakeMessage = { uid: number; internalDate: Date; source: Buffer };

/** In-memory IMAP accounts by address: an inbox with the given messages and an empty sent folder. */
class FakeImap {
  accounts = new Map<string, FakeMessage[]>();
  connects: string[] = [];
  beforeFetch: ((address: string, uid: number) => Promise<void> | void) | null = null;
  beforeConnect: ((address: string) => Promise<void>) | null = null;

  account(address: string, count: number) {
    const messages = Array.from({ length: count }, (_unused, index) => {
      const uid = index + 1;
      const internalDate = new Date(T0.getTime() - (count - index) * 3_600_000);
      const source = Buffer.from(
        [`Message-ID: <${address}.${uid}@example.com>`, "From: Sender <sender@example.com>", `To: ${address}`, `Subject: message ${uid}`,
          `Date: ${internalDate.toUTCString()}`, "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8", "", `body ${uid}`, ""].join("\r\n"),
      );
      return { uid, internalDate, source };
    });
    this.accounts.set(address, messages);
  }

  connector: MailImapConnector = async ({ address }) => {
    this.connects.push(address);
    await this.beforeConnect?.(address);
    const inbox = this.accounts.get(address) ?? [];
    let open: FakeMessage[] = [];
    const select = (range: { fromUid: number } | { uids: readonly number[] }) => {
      if (!("fromUid" in range)) return open.filter((m) => range.uids.includes(m.uid));
      const selected = open.filter((m) => m.uid >= range.fromUid);
      return selected.length === 0 && open.length > 0 ? [open[open.length - 1]!] : selected;
    };
    const session: MailImapSession = {
      listFolders: async () => [{ path: "INBOX", specialUse: null }, { path: "Sent", specialUse: "\\Sent" }],
      openReadOnly: async (path) => {
        open = path === "INBOX" ? inbox : [];
        return { uidValidity: 1n, uidNext: open.length + 1 };
      },
      searchUidsSince: async (since) => {
        const day = Date.UTC(since.getUTCFullYear(), since.getUTCMonth(), since.getUTCDate());
        return open.filter((m) => m.internalDate.getTime() >= day).map((m) => m.uid);
      },
      fetchHeaders: (range) => {
        const selected = select(range);
        return (async function* () {
          for (const m of selected) yield { uid: m.uid, sizeBytes: m.source.length, internalDate: m.internalDate };
        })();
      },
      fetchMessageIds: (range) => {
        const selected = select(range);
        return (async function* () {
          for (const m of selected) yield { uid: m.uid, rfcMessageId: `<${address}.${m.uid}@example.com>` };
        })();
      },
      fetchSource: async (uid, maxBytes) => {
        await this.beforeFetch?.(address, uid);
        const message = open.find((m) => m.uid === uid)!;
        return { source: message.source.subarray(0, maxBytes), truncated: message.source.length > maxBytes };
      },
      fetchTextParts: async () => {
        throw new Error("no oversized messages here");
      },
      abort: () => {},
      close: async () => {},
    };
    return session;
  };
}

const vaultState = {
  opened: [] as string[],
  destroyed: [] as string[],
  destroyFails: false,
  destroyRequired: true,
  beforeOpen: null as ((ref: string) => Promise<void>) | null,
};
const fakeVault: MailCredentialVault = {
  async seal() {
    throw new Error("the worker never seals");
  },
  async open(ref) {
    vaultState.opened.push(ref);
    await vaultState.beforeOpen?.(ref);
    return `secret-for-${ref}`;
  },
  async destroy(ref) {
    // A seal-only vault: the worker's role may not delete. A plain Error, as an implementation outside Core throws.
    if (vaultState.destroyFails) throw new Error(`secret store refused to delete ${ref}`);
    vaultState.destroyed.push(ref);
  },
  get destroyRequired() {
    return vaultState.destroyRequired;
  },
};

/** Runs `work` with this file's SIGTERM listener the only one, so emitting the signal reaches nothing else. */
async function withOwnSigterm<T>(work: () => Promise<T>): Promise<T> {
  const others = process.listeners("SIGTERM");
  process.removeAllListeners("SIGTERM");
  try {
    return await work();
  } finally {
    for (const listener of others) process.on("SIGTERM", listener);
  }
}

describeMysql("member mail worker on MySQL", () => {
  let clients: MailTestClients | undefined;
  let admin: PrismaClient;
  let mailAdmin: PrismaClient;
  let web: PrismaClient;
  let worker: PrismaClient;
  let workspaceId: string;
  let users: string[] = [];
  let imap: FakeImap;
  let clock: Date;
  let lines: string[];

  const deps = (overrides: Partial<MailWorkerDeps> = {}): MailWorkerDeps => ({
    db: worker,
    now: () => new Date(clock.getTime()),
    connectImap: imap.connector,
    vault: fakeVault,
    config: CONFIG,
    workerId: "worker-a",
    syncEnabled: true,
    state: { retentionCompletedAt: null },
    ...overrides,
  });

  /** One personal mailbox per member, numbered from 0. */
  async function seedMailbox(
    member: number,
    data: Partial<{ status: string; lastSyncAttemptAt: Date | null; credentialRef: string | null; disconnectRequestedAt: Date }> = {},
  ) {
    const { id } = await mailAdmin.mailbox.create({
      data: {
        workspaceId,
        kind: "PERSONAL",
        address: `member${member}@example.com`,
        ownerUserId: users[member]!,
        status: "ACTIVE",
        credentialRef: `ref-${member}`,
        consentVersion: "v1",
        consentAt: T0,
        consentByUserId: users[member]!,
        ...data,
      },
      select: { id: true },
    });
    return id;
  }
  const cleanupDeps = (overrides: Partial<MailCleanupDeps> = {}): MailCleanupDeps => ({
    db: worker,
    vault: fakeVault,
    now: () => new Date(clock.getTime()),
    workerId: "worker-a",
    ...overrides,
  });
  const mailboxRow = (id: string) => mailAdmin.mailbox.findUnique({ where: { id } });
  const messageCount = (mailboxId: string) => mailAdmin.mailMessage.count({ where: { mailboxId } });
  const jsonLines = () => lines.filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as Record<string, unknown>);

  /** As lib/mail/connect records a sealed reference no row holds: through the web identity, payload the reference only. */
  const recordOrphan = (ref: string) =>
    writeAuditLog(
      {
        workspaceId,
        userId: users[0]!,
        actor: "member",
        actorType: ActorType.USER,
        actionType: "mail_credential_orphaned",
        targetType: "Mailbox",
        targetId: "none",
        summary: "A sealed mail credential is held by no mailbox and awaits removal.",
        payload: { ref },
      },
      { client: web },
    );
  const destroyedRecords = async () =>
    (
      await admin.auditLog.findMany({
        where: { actionType: "mail_credential_orphan_destroyed" },
        select: { workspaceId: true, userId: true, actor: true, actorType: true, payload: true },
        orderBy: { createdAt: "asc" },
      })
    ).map(({ payload, ...row }) => ({ ...row, payload: JSON.parse(payload ?? "null") as unknown }));

  beforeAll(async () => {
    ({ admin, web, worker, mailAdmin } = clients = mailTestClients());
    const suffix = Date.now().toString(36);
    ({ id: workspaceId } = await admin.workspace.create({ data: { name: "Mail worker fixture", slug: `mail-worker-${suffix}` } }));
    users = [];
    for (let n = 0; n < 8; n += 1) {
      const { id } = await admin.user.create({ data: { email: `member${n}-${suffix}@example.com`, name: `member ${n}` } });
      await admin.membership.create({ data: { workspaceId, userId: id, role: "MEMBER" } });
      users.push(id);
    }
  });

  beforeEach(async () => {
    imap = new FakeImap();
    clock = T0;
    lines = [];
    vaultState.opened = [];
    vaultState.destroyed = [];
    vaultState.destroyFails = false;
    vaultState.destroyRequired = true;
    vaultState.beforeOpen = null;
    for (const table of MAIL_TABLES) await mailAdmin.$executeRawUnsafe(`DELETE FROM \`${table}\``);
    await admin.membership.updateMany({ where: { workspaceId }, data: { status: "ACTIVE" } });
    await admin.auditLog.deleteMany({ where: { OR: [{ workspaceId }, { actionType: { in: ORPHAN_ACTIONS } }] } });
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(" "));
      });
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.HELM_MEMBER_MAIL_ENABLED;
  });

  afterAll(async () => {
    if (admin) {
      for (const table of MAIL_TABLES) await mailAdmin.$executeRawUnsafe(`DELETE FROM \`${table}\``);
      await admin.auditLog.deleteMany({ where: { OR: [{ workspaceId }, { actionType: { in: ORPHAN_ACTIONS } }] } });
      await admin.workspace.deleteMany({ where: { id: workspaceId } });
      await admin.membership.deleteMany({ where: { userId: { in: users } } });
      await admin.user.deleteMany({ where: { id: { in: users } } });
    }
    await closeMailTestClients(clients ?? {});
  });

  it("only due mailboxes are synced; failed and disconnecting ones are left alone", async () => {
    const ago = (ms: number) => new Date(T0.getTime() - ms);
    const neverTried = await seedMailbox(0);
    const justInside = await seedMailbox(1, { lastSyncAttemptAt: ago(INTERVAL_MS) });
    const justPast = await seedMailbox(2, { lastSyncAttemptAt: ago(INTERVAL_MS + 1) });
    // PENDING_VERIFY waits out the same interval as ACTIVE, so a failing new password is not retried every pass; a
    // fresh connect has no attempt yet and is due at once.
    const pendingRecent = await seedMailbox(3, { status: "PENDING_VERIFY", lastSyncAttemptAt: ago(INTERVAL_MS - 1000) });
    const pendingNew = await seedMailbox(4, { status: "PENDING_VERIFY" });
    const failed = await seedMailbox(5, { status: "AUTH_FAILED" });
    const leaving = await seedMailbox(6, { status: "DISCONNECTING", disconnectRequestedAt: ago(60_000) });

    expect((await listDueMailboxes(worker, { now: T0, intervalSeconds: CONFIG.syncIntervalSeconds })).sort())
      .toEqual([neverTried, justPast, pendingNew].sort());
    // Longest waiting first: never tried before tried.
    expect((await listDueMailboxes(worker, { now: T0, intervalSeconds: CONFIG.syncIntervalSeconds })).at(-1)).toBe(justPast);

    const summary = await runMailWorkerPass(deps());

    expect(imap.connects.sort()).toEqual(["member0@example.com", "member2@example.com", "member4@example.com"]);
    expect(summary).toMatchObject({ ok: true, synced: 3, skipped: 0, authFailed: 0, purged: 1 });
    expect(await mailboxRow(neverTried)).toMatchObject({ status: "ACTIVE", lastSyncAttemptAt: T0, lastSyncAt: T0, leaseToken: null });
    expect(await mailboxRow(pendingNew)).toMatchObject({ status: "ACTIVE", lastSyncAt: T0 });
    expect(await mailboxRow(justInside)).toMatchObject({ lastSyncAttemptAt: ago(INTERVAL_MS), lastSyncAt: null });
    expect(await mailboxRow(pendingRecent)).toMatchObject({ status: "PENDING_VERIFY", lastSyncAt: null });
    expect(await mailboxRow(failed)).toMatchObject({ status: "AUTH_FAILED", lastSyncAttemptAt: null, leaseToken: null });
    expect(await mailboxRow(leaving)).toBeNull();
  });

  it("one mailbox with a long backfill does not keep another due mailbox from syncing in the same pass", { timeout: 120_000 }, async () => {
    imap.account("member0@example.com", MAIL_SYNC_MAX_MESSAGES_PER_PASS + 50);
    imap.account("member1@example.com", 3);
    // The large one is first in line, and only one mailbox syncs at a time.
    const large = await seedMailbox(0, { lastSyncAttemptAt: new Date(T0.getTime() - 2 * INTERVAL_MS) });
    const small = await seedMailbox(1, { lastSyncAttemptAt: new Date(T0.getTime() - INTERVAL_MS - 1) });

    const summary = await runMailWorkerPass(deps({ config: { ...CONFIG, syncConcurrency: 1 } }));

    expect(imap.connects).toEqual(["member0@example.com", "member1@example.com"]);
    expect(summary).toMatchObject({ synced: 2 });
    expect(await messageCount(large)).toBe(MAIL_SYNC_MAX_MESSAGES_PER_PASS);
    expect(await messageCount(small)).toBe(3);
    // The rest of the back-fill waits for the large mailbox's next turn.
    expect(await mailAdmin.mailboxFolderState.findUnique({ where: { mailboxId_folderRole: { mailboxId: large, folderRole: "INBOX" } } }))
      .toMatchObject({ backfillDone: false });
  });

  /** member1 syncs first; member0 then hangs at `hang` until past its deadline. The pass must still end and run retention. */
  async function passWithOneStalledMailbox(hang: (stall: () => Promise<never>) => void) {
    imap.account("member0@example.com", 1);
    imap.account("member1@example.com", 1);
    const stalled = await seedMailbox(0, { lastSyncAttemptAt: new Date(T0.getTime() - INTERVAL_MS - 1) });
    const healthy = await seedMailbox(1, { lastSyncAttemptAt: new Date(T0.getTime() - 2 * INTERVAL_MS) });
    hang(async () => {
      clock = new Date(T0.getTime() + MAIL_SYNC_PASS_DEADLINE_SECONDS * 1000);
      return new Promise<never>(() => {});
    });
    const state = { retentionCompletedAt: null as Date | null };
    const started = Date.now();
    const summary = await runMailWorkerPass(deps({ config: { ...CONFIG, syncConcurrency: 1 }, state }));
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(summary).toMatchObject({ synced: 1, skipped: 1, retention: { bodiesPurged: 0, messagesDeleted: 0 } });
    expect(state.retentionCompletedAt).not.toBeNull();
    expect(await messageCount(healthy)).toBe(1);
    expect(await messageCount(stalled)).toBe(0);
    return mailboxRow(stalled);
  }

  it("a vault that never answers holds one mailbox up to its deadline only; the pass ends and retention still runs", { timeout: 20_000 }, async () => {
    const stalled = await passWithOneStalledMailbox((stall) => {
      vaultState.beforeOpen = async (ref) => {
        if (ref === "ref-0") await stall();
      };
    });
    expect(stalled).toMatchObject({ lastSyncErrorCode: "vault_timeout", leaseToken: null });
    expect(imap.connects).toEqual(["member1@example.com"]);
  });

  it("a connection that never completes holds one mailbox up to its deadline only; the pass ends and retention still runs", { timeout: 20_000 }, async () => {
    const stalled = await passWithOneStalledMailbox((stall) => {
      imap.beforeConnect = async (address) => {
        if (address === "member0@example.com") await stall();
      };
    });
    expect(stalled).toMatchObject({ lastSyncErrorCode: "timeout", leaseToken: null });
  });

  it("an owner who is no longer an active member is disconnected and erased in the same pass, never synced", async () => {
    imap.account("member0@example.com", 2);
    const departed = await seedMailbox(0);
    const staying = await seedMailbox(1);
    await admin.membership.update({ where: { workspaceId_userId: { workspaceId, userId: users[0]! } }, data: { status: "INACTIVE" } });

    const summary = await runMailWorkerPass(deps());

    expect(summary).toMatchObject({ departed: 1, purged: 1, synced: 1 });
    expect(imap.connects).toEqual(["member1@example.com"]);
    expect(await mailboxRow(departed)).toBeNull();
    expect(await mailboxRow(staying)).toMatchObject({ status: "ACTIVE" });
    expect(vaultState.destroyed).toEqual(["ref-0"]);
    const audits = await admin.auditLog.findMany({ where: { workspaceId, targetId: departed }, select: { actionType: true } });
    expect(audits.map((row) => row.actionType).sort()).toEqual(["MAILBOX_AUTO_DISCONNECTED", "MAILBOX_PURGED"]);
  });

  it("a mailbox whose owner is no longer an active member is never synced, even when the departure step fails", async () => {
    imap.account("member0@example.com", 2);
    imap.account("member1@example.com", 2);
    imap.account("team@example.com", 2);
    const departed = await seedMailbox(0);
    const staying = await seedMailbox(1);
    // A shared mailbox has no owner, so no departure applies to it and it stays due.
    const { id: shared } = await mailAdmin.mailbox.create({
      data: { workspaceId, kind: "SHARED", address: "team@example.com", status: "ACTIVE", credentialRef: "ref-team", consentVersion: "v1", consentAt: T0, consentByUserId: users[1]! },
      select: { id: true },
    });
    await admin.membership.update({ where: { workspaceId_userId: { workspaceId, userId: users[0]! } }, data: { status: "INACTIVE" } });
    // The departure step's query fails outright, with a message that must not reach the log.
    const flaky = new Proxy(worker, {
      get(target, property) {
        if (property === "$queryRaw") {
          return async (strings: TemplateStringsArray, ...values: unknown[]) => {
            if (strings.join("?").includes("SELECT m.id, m.workspaceId FROM ? m")) throw new Error("lock wait timeout on member0@example.com");
            return target.$queryRaw(strings, ...values);
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });

    expect((await listDueMailboxes(worker, { now: T0, intervalSeconds: CONFIG.syncIntervalSeconds })).sort()).toEqual([staying, shared].sort());
    const summary = await runMailWorkerPass(deps({ db: flaky }));

    expect(summary).toMatchObject({ ok: false, failed: ["departed"], departed: 0, synced: 2 });
    expect(imap.connects.sort()).toEqual(["member1@example.com", "team@example.com"]);
    expect(vaultState.opened).not.toContain("ref-0");
    expect(await messageCount(departed)).toBe(0);
    expect(await mailboxRow(departed)).toMatchObject({ status: "ACTIVE", lastSyncAttemptAt: null, leaseToken: null });
    expect(lines.join("\n")).not.toMatch(/lock wait|member0/u);

    // With the database back, the next pass disconnects and erases it.
    clock = new Date(T0.getTime() + 30_000);
    expect(await runMailWorkerPass(deps())).toMatchObject({ ok: true, departed: 1, purged: 1 });
    expect(await mailboxRow(departed)).toBeNull();
  });

  it("orphaned credentials are destroyed once, recorded by reference only, and not handled again", async () => {
    await recordOrphan("orphan-1");
    // Written compactly rather than as writeAuditLog formats it: matched by the reference, not by the text.
    await web.auditLog.create({
      data: { workspaceId, actor: "member", actorType: ActorType.USER, actionType: "mail_credential_orphaned", targetType: "Mailbox", targetId: "none", summary: "orphan", payload: '{"ref":"orphan-2"}' },
    });
    // A connect whose outcome looked unknown but did commit: the reference is a mailbox's, not an orphan.
    await seedMailbox(0, { credentialRef: "held-ref", status: "AUTH_FAILED" });
    await recordOrphan("held-ref");

    expect(await runMailWorkerPass(deps({ syncEnabled: false }))).toMatchObject({ ok: true, orphansDestroyed: 2 });
    // Rows written in the same millisecond have no defined order, so both lists are compared sorted.
    expect(vaultState.destroyed.sort()).toEqual(["orphan-1", "orphan-2"]);
    const recorded = (await destroyedRecords()).sort((a, b) => JSON.stringify(a.payload).localeCompare(JSON.stringify(b.payload)));
    expect(recorded).toEqual([
      { workspaceId, userId: null, actor: "member mail sync", actorType: "SYSTEM", payload: { ref: "orphan-1" } },
      { workspaceId, userId: null, actor: "member mail sync", actorType: "SYSTEM", payload: { ref: "orphan-2" } },
    ]);

    clock = new Date(T0.getTime() + 30_000);
    expect(await runMailWorkerPass(deps({ syncEnabled: false }))).toMatchObject({ orphansDestroyed: 0 });
    expect(vaultState.destroyed).toHaveLength(2);
    expect(await destroyedRecords()).toHaveLength(2);
  });

  it("in a seal-only vault an orphaned credential stays for the next pass, with a closed code in the log", async () => {
    const { id: auditId } = await recordOrphan("orphan-1");
    vaultState.destroyFails = true;

    expect(await runMailWorkerPass(deps({ syncEnabled: false }))).toMatchObject({ ok: true, orphansDestroyed: 0 });
    expect(await destroyedRecords()).toEqual([]);
    // The record's id says which one is stuck; the record holds the reference, the log line does not.
    expect(jsonLines()).toContainEqual({ event: "mail_credential_orphan", auditId, code: "vault_unavailable" });
    expect(lines.join("\n")).not.toContain("orphan-1");

    vaultState.destroyFails = false;
    expect(await runMailWorkerPass(deps({ syncEnabled: false }))).toMatchObject({ orphansDestroyed: 1 });
    expect(await destroyedRecords()).toHaveLength(1);
  });

  it("a vault whose references are the ciphertext itself removes no orphan, and says so when there are some", async () => {
    vaultState.destroyRequired = false;
    expect(await runMailWorkerPass(deps({ syncEnabled: false }))).toMatchObject({ ok: true, orphansDestroyed: 0 });
    expect(jsonLines().filter((line) => line.event === "mail_credential_orphan")).toEqual([]);

    // A record only a vault that keeps credentials outside the row writes: this worker was given the wrong vault.
    await recordOrphan("orphan-1");
    await recordOrphan("orphan-2");
    expect(await runMailWorkerPass(deps({ syncEnabled: false }))).toMatchObject({ ok: true, orphansDestroyed: 0 });
    expect(vaultState.destroyed).toEqual([]);
    expect(await destroyedRecords()).toEqual([]);
    expect(jsonLines().filter((line) => line.event === "mail_credential_orphan")).toEqual([{ event: "mail_credential_orphan", code: "vault_unavailable", open: 2 }]);
    expect(lines.join("\n")).not.toContain("orphan-1");
  });

  it(`one pass tries at most ${MAIL_ORPHAN_BATCH} orphans; the rest wait for the next`, async () => {
    await web.auditLog.createMany({
      data: Array.from({ length: MAIL_ORPHAN_BATCH + 1 }, (_unused, n) => ({
        workspaceId, actor: "member", actorType: ActorType.USER, actionType: "mail_credential_orphaned", targetType: "Mailbox", targetId: "none",
        summary: "orphan", payload: JSON.stringify({ ref: `orphan-${n}` }),
      })),
    });

    expect(await destroyOrphanedCredentials(cleanupDeps())).toBe(MAIL_ORPHAN_BATCH);
    expect(vaultState.destroyed).toHaveLength(MAIL_ORPHAN_BATCH);
    expect(await destroyOrphanedCredentials(cleanupDeps())).toBe(1);
    expect(new Set(vaultState.destroyed).size).toBe(MAIL_ORPHAN_BATCH + 1);
    expect(await destroyedRecords()).toHaveLength(MAIL_ORPHAN_BATCH + 1);
  });

  it("the orphan step starts no further orphan once told to stop", async () => {
    for (const ref of ["orphan-1", "orphan-2", "orphan-3"]) await recordOrphan(ref);

    expect(await destroyOrphanedCredentials(cleanupDeps({ shouldStop: () => vaultState.destroyed.length >= 1 }))).toBe(1);
    expect(vaultState.destroyed).toHaveLength(1);
    expect(await destroyedRecords()).toHaveLength(1);
  });

  it("an orphan record that cannot be read is logged by its id once per process and never destroyed", async () => {
    const { id: auditId } = await web.auditLog.create({
      data: { workspaceId, actor: "member", actorType: ActorType.USER, actionType: "mail_credential_orphaned", targetType: "Mailbox", targetId: "none", summary: "orphan", payload: '{"credentialRef":"stray-ref"}' },
      select: { id: true },
    });
    await recordOrphan("orphan-1");

    expect(await destroyOrphanedCredentials(cleanupDeps())).toBe(1);
    clock = new Date(T0.getTime() + 30_000);
    expect(await destroyOrphanedCredentials(cleanupDeps())).toBe(0);

    expect(vaultState.destroyed).toEqual(["orphan-1"]);
    expect(jsonLines().filter((line) => line.code === "orphan_unreadable")).toEqual([{ event: "mail_credential_orphan", auditId, code: "orphan_unreadable" }]);
    expect(lines.join("\n")).not.toContain("stray-ref");
  });

  it("an orphan whose closing record cannot be written stays open alone; the others in the pass go on", async () => {
    const { id: failingId } = await recordOrphan("orphan-1");
    await recordOrphan("orphan-2");
    // The closing record for orphan-1 fails, with a message that must not reach the log.
    const failing = new Proxy(worker, {
      get(target, property) {
        if (property === "auditLog") {
          return new Proxy(target.auditLog, {
            get(inner, key) {
              if (key === "create") {
                return (args: { data: { payload?: string } }) => {
                  if (args.data.payload?.includes("orphan-1")) return Promise.reject(new Error("lock wait timeout closing orphan-1"));
                  return inner.create(args as Parameters<typeof inner.create>[0]);
                };
              }
              const value = Reflect.get(inner, key, inner) as unknown;
              return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(inner) : value;
            },
          });
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });

    expect(await destroyOrphanedCredentials(cleanupDeps({ db: failing }))).toBe(1);
    expect(vaultState.destroyed.sort()).toEqual(["orphan-1", "orphan-2"]);
    expect((await destroyedRecords()).map((row) => row.payload)).toEqual([{ ref: "orphan-2" }]);
    expect(jsonLines()).toContainEqual({ event: "mail_credential_orphan", auditId: failingId, code: "record_failed" });
    expect(lines.join("\n")).not.toMatch(/lock wait|orphan-1/u);

    // Destroying again is harmless, and the next pass closes it.
    expect(await destroyOrphanedCredentials(cleanupDeps())).toBe(1);
    expect((await destroyedRecords()).map((row) => row.payload)).toContainEqual({ ref: "orphan-1" });
  });

  it("SIGTERM lets the mailbox in hand finish, releases its lease and starts no other", async () => {
    process.env.HELM_MEMBER_MAIL_ENABLED = "true";
    imap.account("member0@example.com", 3);
    imap.account("member1@example.com", 3);
    const first = await seedMailbox(0, { lastSyncAttemptAt: new Date(T0.getTime() - 2 * INTERVAL_MS) });
    const second = await seedMailbox(1, { lastSyncAttemptAt: new Date(T0.getTime() - INTERVAL_MS - 1) });
    imap.beforeFetch = (address, uid) => {
      if (address === "member0@example.com" && uid === 1) process.emit("SIGTERM");
    };

    const code = await withOwnSigterm(() =>
      runMailWorkerCli(["--interval-seconds=3600"], {
        db: worker,
        now: () => new Date(clock.getTime()),
        connectImap: imap.connector,
        vault: fakeVault,
        config: { ...CONFIG, syncConcurrency: 1 },
        workerId: "worker-a",
      }),
    );

    expect(code).toBe(0);
    expect(imap.connects).toEqual(["member0@example.com"]);
    expect(await messageCount(first)).toBe(3);
    expect(await mailboxRow(first)).toMatchObject({ lastSyncAt: T0, leaseToken: null, leaseOwner: null, leaseExpiresAt: null });
    expect(await mailboxRow(second)).toMatchObject({ lastSyncAttemptAt: new Date(T0.getTime() - INTERVAL_MS - 1), leaseToken: null });
  });
});
