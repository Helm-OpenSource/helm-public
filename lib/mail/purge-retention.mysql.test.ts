import { Prisma, type PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { MailConfig } from "./config";
import { defaultMailCredentialVault, type MailCredentialVault } from "./credential-vault";
import type { MailImapConnector } from "./imap";
import { MAIL_PURGE_BATCH, destroyRetiredCredentials, purgeDisconnectingMailboxes } from "./purge";
import { MAIL_RETENTION_BATCH, applyMailRetention } from "./retention";
import { MAIL_SYNC_LEASE_SECONDS, claimMailboxLease, releaseMailboxLease, syncMailboxOnce } from "./sync";
import { closeMailTestClients, mailMysqlConfigured, mailTestClients, type MailTestClients } from "./testing/mysql-fixture";

/**
 * Disconnect purge and retention on a disposable MySQL (see lib/mail/testing/mysql-fixture.ts). Everything under test
 * runs through the worker identity with exactly its least-privilege grants; the admin client seeds and inspects rows.
 * The credential vault is an in-memory fake that keeps its entries, so a test can see what is left in it.
 */
const describeMysql = mailMysqlConfigured() ? describe.sequential : describe.skip;

const MAIL_TABLES = ["MailAttachment", "MailMessageBody", "MailMessage", "MailboxFolderState", "MailboxAccess", "Mailbox"];
const T0 = new Date("2026-12-03T08:00:00.000Z");
const DAY_MS = 86_400_000;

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

const vaultState = {
  secrets: new Map<string, string>(),
  destroyed: [] as string[],
  destroyFails: false,
  destroyRequired: true,
  onDestroy: null as ((ref: string) => Promise<void>) | null,
};
const fakeVault: MailCredentialVault = {
  async seal() {
    throw new Error("the worker never seals");
  },
  async open(ref) {
    return vaultState.secrets.get(ref) ?? null;
  },
  async destroy(ref) {
    vaultState.destroyed.push(ref);
    await vaultState.onDestroy?.(ref);
    // A plain Error: an implementation outside Core need not use Core's error class.
    if (vaultState.destroyFails) throw new Error("secret store refused the delete");
    vaultState.secrets.delete(ref);
  },
  get destroyRequired() {
    return vaultState.destroyRequired;
  },
};

/** An account with an empty inbox and sent folder: enough for a pass to verify a credential. */
const emptyImap: MailImapConnector = async () => ({
  listFolders: async () => [
    { path: "INBOX", specialUse: null },
    { path: "Sent", specialUse: "\\Sent" },
  ],
  openReadOnly: async () => ({ uidValidity: 1n, uidNext: 1 }),
  searchUidsSince: async () => [],
  fetchHeaders: () => (async function* () {})(),
  fetchMessageIds: () => (async function* () {})(),
  fetchSource: async () => {
    throw new Error("the account is empty");
  },
  fetchTextParts: async () => {
    throw new Error("the account is empty");
  },
  abort: () => {},
  close: async () => {},
});

const key = (n: number) => n.toString(16).padStart(64, "0");
const ago = (days: number, plusMs = 0) => new Date(T0.getTime() - days * DAY_MS + plusMs);

describeMysql("member mail purge and retention on MySQL", () => {
  let clients: MailTestClients | undefined;
  let admin: PrismaClient;
  let mailAdmin: PrismaClient;
  let tables: MailTestClients["tables"];
  let worker: PrismaClient;
  let workspaceId: string;
  const users = { alice: "", bob: "" };
  let nextUid = 1;

  async function seedMailbox(
    owner: keyof typeof users,
    data: Partial<{ status: string; credentialRef: string | null; retiredCredentialRef: string | null; disconnectRequestedAt: Date | null }> = {},
  ) {
    const { id } = await mailAdmin.mailbox.create({
      data: {
        workspaceId,
        kind: "PERSONAL",
        address: `${owner}@example.com`,
        ownerUserId: users[owner],
        status: "ACTIVE",
        credentialRef: `ref-${owner}`,
        consentVersion: "v1",
        consentAt: T0,
        consentByUserId: users[owner],
        ...data,
      },
      select: { id: true },
    });
    return id;
  }

  /** A mailbox with everything a sync leaves behind: an access row, two folder states, and messages. */
  async function seedContent(mailboxId: string, userId: string, messages: Array<{ receivedAt: Date; body?: boolean; attachments?: number }>) {
    await mailAdmin.mailboxAccess.create({ data: { mailboxId, userId, canRead: true, canSend: true, grantedByUserId: userId } });
    for (const folderRole of ["INBOX", "SENT"]) {
      await mailAdmin.mailboxFolderState.create({ data: { mailboxId, folderRole, folderPath: folderRole, uidValidity: 1n, lastUid: 10n } });
    }
    return seedMessages(mailboxId, messages);
  }

  async function seedMessages(mailboxId: string, messages: Array<{ receivedAt: Date; body?: boolean; attachments?: number }>) {
    const rows = messages.map((message) => {
      const uid = nextUid++;
      return {
        id: `msg-${mailboxId.slice(-6)}-${uid}`,
        workspaceId,
        mailboxId,
        folderRole: "INBOX",
        uidValidity: 1n,
        uid: BigInt(uid),
        threadKey: key(uid),
        subject: `subject ${uid}`,
        toJson: "[]",
        ccJson: "[]",
        receivedAt: message.receivedAt,
        direction: "INBOUND",
        hasAttachments: (message.attachments ?? 0) > 0,
        sizeBytes: 100,
        bodyState: message.body === false ? "PARSE_FAILED" : "STORED",
      };
    });
    await mailAdmin.mailMessage.createMany({ data: rows });
    const bodies = rows.filter((_row, index) => messages[index]!.body !== false);
    await mailAdmin.mailMessageBody.createMany({ data: bodies.map((row) => ({ messageId: row.id, textBody: `body of ${row.subject}`, truncated: false, bytes: 10 })) });
    const attachments = rows.flatMap((row, index) =>
      Array.from({ length: messages[index]!.attachments ?? 0 }, (_unused, n) => ({ messageId: row.id, filename: `file-${n}.pdf`, contentType: "application/pdf", sizeBytes: 1000 })),
    );
    if (attachments.length > 0) await mailAdmin.mailAttachment.createMany({ data: attachments });
    return rows.map((row) => row.id);
  }

  /**
   * Rows of one mailbox in each of the six tables. Bodies and attachments carry no mailbox id; they are found by the
   * message id prefix seedMessages gives them, so one left behind by a deleted message is still counted.
   */
  async function rowCounts(mailboxId: string) {
    const ownMessage = { startsWith: `msg-${mailboxId.slice(-6)}-` };
    return {
      Mailbox: await mailAdmin.mailbox.count({ where: { id: mailboxId } }),
      MailboxAccess: await mailAdmin.mailboxAccess.count({ where: { mailboxId } }),
      MailboxFolderState: await mailAdmin.mailboxFolderState.count({ where: { mailboxId } }),
      MailMessage: await mailAdmin.mailMessage.count({ where: { mailboxId } }),
      MailMessageBody: await mailAdmin.mailMessageBody.count({ where: { messageId: ownMessage } }),
      MailAttachment: await mailAdmin.mailAttachment.count({ where: { messageId: ownMessage } }),
    };
  }
  const EMPTY = { Mailbox: 0, MailboxAccess: 0, MailboxFolderState: 0, MailMessage: 0, MailMessageBody: 0, MailAttachment: 0 };

  const purgeAudits = async () =>
    (
      await admin.auditLog.findMany({
        where: { workspaceId, actionType: "MAILBOX_PURGED" },
        select: { userId: true, actor: true, actorType: true, targetType: true, targetId: true, summary: true, payload: true },
        orderBy: { createdAt: "asc" },
      })
    ).map(({ payload, ...row }) => ({ ...row, payload: JSON.parse(payload ?? "null") as unknown }));

  const purge = (now: Date, workerId = "worker-a", db: PrismaClient = worker) =>
    purgeDisconnectingMailboxes({ db, vault: fakeVault, now: () => now, workerId });

  beforeAll(async () => {
    ({ admin, worker, mailAdmin, tables } = clients = mailTestClients());
    const suffix = Date.now().toString(36);
    ({ id: workspaceId } = await admin.workspace.create({ data: { name: "Mail purge fixture", slug: `mail-purge-${suffix}` } }));
    for (const name of Object.keys(users) as Array<keyof typeof users>) {
      ({ id: users[name] } = await admin.user.create({ data: { email: `${name}-${suffix}@example.com`, name } }));
      await admin.membership.create({ data: { workspaceId, userId: users[name], role: "MEMBER" } });
    }
  });

  beforeEach(async () => {
    vaultState.secrets = new Map([
      ["ref-alice", "app-secret-alice"],
      ["ref-old", "app-secret-old"],
      ["ref-bob", "app-secret-bob"],
      ["ref-new", "app-secret-new"],
    ]);
    vaultState.destroyed = [];
    vaultState.destroyFails = false;
    vaultState.destroyRequired = true;
    vaultState.onDestroy = null;
    for (const table of MAIL_TABLES) await mailAdmin.$executeRawUnsafe(`DELETE FROM \`${table}\``);
    await admin.auditLog.deleteMany({ where: { workspaceId } });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    if (admin) {
      for (const table of MAIL_TABLES) await mailAdmin.$executeRawUnsafe(`DELETE FROM \`${table}\``);
      const ids = Object.values(users).filter(Boolean);
      await admin.auditLog.deleteMany({ where: { workspaceId } });
      await admin.workspace.deleteMany({ where: { id: workspaceId } });
      await admin.membership.deleteMany({ where: { userId: { in: ids } } });
      await admin.user.deleteMany({ where: { id: { in: ids } } });
    }
    await closeMailTestClients(clients ?? {});
  });

  it("after a purge the vault holds no credential and no row of the mailbox remains in any of the six tables", async () => {
    expect(MAIL_PURGE_BATCH).toBe(500);
    const gone = await seedMailbox("alice", { status: "DISCONNECTING", retiredCredentialRef: "ref-old", disconnectRequestedAt: ago(0, -3_600_000) });
    // One more than a batch, so the purge has to take a second one.
    await seedContent(gone, users.alice, [
      ...Array.from({ length: MAIL_PURGE_BATCH }, (_unused, n) => ({ receivedAt: ago(n % 100), attachments: n % 50 === 0 ? 2 : 0 })),
      { receivedAt: ago(3), body: false },
    ]);
    // Another member's mailbox is left exactly as it was.
    const kept = await seedMailbox("bob");
    await seedContent(kept, users.bob, [{ receivedAt: ago(1), attachments: 1 }, { receivedAt: ago(2) }]);
    const keptBefore = await rowCounts(kept);

    expect(await purge(T0)).toEqual({ purged: 1, pending: 0, oldestPendingSeconds: null });

    expect([...vaultState.secrets.keys()].sort()).toEqual(["ref-bob", "ref-new"]);
    expect(vaultState.destroyed.sort()).toEqual(["ref-alice", "ref-old"]);
    expect(await rowCounts(gone)).toEqual(EMPTY);
    expect(await rowCounts(kept)).toEqual(keptBefore);
    expect(await mailAdmin.mailbox.findUniqueOrThrow({ where: { id: kept } })).toMatchObject({ credentialRef: "ref-bob", leaseToken: null });
  });

  it("the purge audit row carries counts only", async () => {
    const mailboxId = await seedMailbox("alice", { status: "DISCONNECTING", disconnectRequestedAt: T0 });
    await seedContent(mailboxId, users.alice, [{ receivedAt: ago(1), attachments: 3 }, { receivedAt: ago(2), attachments: 1 }, { receivedAt: ago(3), body: false }]);

    await purge(T0);

    expect(await purgeAudits()).toEqual([
      {
        userId: null,
        actor: "member mail sync",
        actorType: "SYSTEM",
        targetType: "Mailbox",
        targetId: mailboxId,
        summary: expect.any(String),
        payload: { messages: 3, bodies: 2, attachments: 4 },
      },
    ]);
    const [audit] = await purgeAudits();
    expect(`${audit!.summary} ${JSON.stringify(audit!.payload)}`).not.toMatch(/@|alice|ref-|subject|body of|file-/u);
  });

  it("a retired credential is destroyed on the next pass", async () => {
    // A reconnect whose new password failed at once: the mailbox is no longer polled, so no sync pass will retire the
    // old credential, and until it is gone the member cannot try again.
    const failed = await seedMailbox("alice", { status: "AUTH_FAILED", credentialRef: "ref-new", retiredCredentialRef: "ref-alice" });
    // A polled mailbox's retired credential is the sync pass's to destroy.
    const polled = await seedMailbox("bob", { status: "PENDING_VERIFY", credentialRef: "ref-new-bob", retiredCredentialRef: "ref-bob" });

    expect(await destroyRetiredCredentials({ db: worker, vault: fakeVault, now: () => T0, workerId: "worker-a" })).toBe(1);

    expect(vaultState.destroyed).toEqual(["ref-alice"]);
    expect(vaultState.secrets.has("ref-alice")).toBe(false);
    expect(await mailAdmin.mailbox.findUniqueOrThrow({ where: { id: failed } })).toMatchObject({
      status: "AUTH_FAILED",
      credentialRef: "ref-new",
      retiredCredentialRef: null,
      leaseToken: null,
      updatedAt: T0,
    });
    expect(await mailAdmin.mailbox.findUniqueOrThrow({ where: { id: polled } })).toMatchObject({ retiredCredentialRef: "ref-bob" });

    // A vault that cannot delete leaves the column for the pass after.
    await mailAdmin.mailbox.update({ where: { id: failed }, data: { retiredCredentialRef: "ref-old" } });
    vaultState.destroyFails = true;
    expect(await destroyRetiredCredentials({ db: worker, vault: fakeVault, now: () => T0, workerId: "worker-a" })).toBe(0);
    expect(await mailAdmin.mailbox.findUniqueOrThrow({ where: { id: failed } })).toMatchObject({ retiredCredentialRef: "ref-old", leaseToken: null });
    vaultState.destroyFails = false;
    expect(await destroyRetiredCredentials({ db: worker, vault: fakeVault, now: () => T0, workerId: "worker-a" })).toBe(1);
    expect(vaultState.destroyed).toEqual(["ref-alice", "ref-old", "ref-old"]);
    expect(await mailAdmin.mailbox.findUniqueOrThrow({ where: { id: failed } })).toMatchObject({ retiredCredentialRef: null });
  });

  it("the sweep leaves a disconnecting mailbox's retired credential to the purge, which destroys it with the row", async () => {
    const leaving = await seedMailbox("alice", { status: "DISCONNECTING", retiredCredentialRef: "ref-old", disconnectRequestedAt: ago(0, -60_000) });

    expect(await destroyRetiredCredentials({ db: worker, vault: fakeVault, now: () => T0, workerId: "worker-a" })).toBe(0);
    expect(vaultState.destroyed).toEqual([]);
    expect(await mailAdmin.mailbox.findUniqueOrThrow({ where: { id: leaving } })).toMatchObject({ retiredCredentialRef: "ref-old", leaseToken: null });

    expect(await purge(T0)).toMatchObject({ purged: 1 });
    expect(vaultState.destroyed.sort()).toEqual(["ref-alice", "ref-old"]);
  });

  it("with the default vault a reference it did not seal is never cleared, and its mailbox is not recorded as erased", async () => {
    vi.stubEnv("CONNECTOR_TOKEN_SECRET", "default-vault-fixture-key-0123456789abcdef");
    const logged: string[] = [];
    vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
    try {
      const vault = defaultMailCredentialVault;
      const deps = { db: worker, vault, now: () => T0, workerId: "worker-a" };
      // Sealed by this vault: the ciphertext is the reference, so clearing the column is deleting the credential.
      const own = await seedMailbox("alice", {
        status: "DISCONNECTING",
        credentialRef: await vault.seal("app-secret-alice"),
        retiredCredentialRef: await vault.seal("old-secret-alice"),
        disconnectRequestedAt: ago(0, -120_000),
      });
      // Sealed by another vault (a secret store the web process was given), which this worker cannot delete from.
      const foreign = await seedMailbox("bob", { status: "DISCONNECTING", credentialRef: "secret-store/entry-bob", disconnectRequestedAt: ago(0, -60_000) });
      await seedContent(foreign, users.bob, [{ receivedAt: ago(1), attachments: 1 }]);

      expect(await purgeDisconnectingMailboxes(deps)).toMatchObject({ purged: 1, pending: 1 });
      expect(await rowCounts(own)).toEqual(EMPTY);
      // The mail is gone; the reference is kept for a worker that can delete it, and no row says it was removed.
      expect(await rowCounts(foreign)).toMatchObject({ Mailbox: 1, MailMessage: 0, MailMessageBody: 0, MailAttachment: 0 });
      expect(await mailAdmin.mailbox.findUniqueOrThrow({ where: { id: foreign } })).toMatchObject({ credentialRef: null, retiredCredentialRef: "secret-store/entry-bob" });
      expect((await purgeAudits()).map((audit) => audit.targetId)).toEqual([own]);
      expect(logged).toContain(JSON.stringify({ event: "mail_sync_retired_credential", mailboxId: foreign, code: "vault_unavailable" }));
      expect(logged.join("\n")).not.toContain("secret-store");

      // The sweep of mailboxes no pass visits follows the same rule.
      const failed = await seedMailbox("alice", { status: "AUTH_FAILED", credentialRef: await vault.seal("new-secret"), retiredCredentialRef: "secret-store/entry-alice" });
      expect(await destroyRetiredCredentials(deps)).toBe(0);
      expect(await mailAdmin.mailbox.findUniqueOrThrow({ where: { id: failed } })).toMatchObject({ retiredCredentialRef: "secret-store/entry-alice" });
      await mailAdmin.mailbox.update({ where: { id: failed }, data: { retiredCredentialRef: await vault.seal("old-secret") } });
      expect(await destroyRetiredCredentials(deps)).toBe(1);
      expect(await mailAdmin.mailbox.findUniqueOrThrow({ where: { id: failed } })).toMatchObject({ retiredCredentialRef: null });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("a retired credential seen by both the sync pass and destroyRetiredCredentials is destroyed exactly once", async () => {
    const sync = (mailboxId: string) =>
      syncMailboxOnce({ db: worker, now: () => T0, connectImap: emptyImap, vault: fakeVault, config: CONFIG, workerId: "worker-a" }, mailboxId);
    const sweep = () => destroyRetiredCredentials({ db: worker, vault: fakeVault, now: () => T0, workerId: "worker-a" });

    // Polled: the sync pass retires it once the new credential works; the sweep leaves it alone before and after.
    const polled = await seedMailbox("alice", { status: "PENDING_VERIFY", credentialRef: "ref-new", retiredCredentialRef: "ref-alice" });
    expect(await sweep()).toBe(0);
    expect(vaultState.destroyed).toEqual([]);
    expect(await sync(polled)).toMatchObject({ outcome: "verified" });
    expect(await sweep()).toBe(0);
    expect(vaultState.destroyed).toEqual(["ref-alice"]);

    // Not polled: the sweep retires it and the sync pass, finding the mailbox inactive, does not touch it.
    const failed = await seedMailbox("bob", { status: "AUTH_FAILED", credentialRef: "ref-new-bob", retiredCredentialRef: "ref-bob" });
    expect(await sweep()).toBe(1);
    expect(await sync(failed)).toMatchObject({ outcome: "not_active" });
    expect(await sweep()).toBe(0);
    expect(vaultState.destroyed).toEqual(["ref-alice", "ref-bob"]);
  });

  it("a mailbox reconnected between the sweep's query and its lease is left to the sync pass", async () => {
    const mailboxId = await seedMailbox("alice", { status: "AUTH_FAILED", credentialRef: "ref-new", retiredCredentialRef: "ref-alice" });
    // Meanwhile another worker retired ref-alice and the member reconnected: ref-new is now retired, unverified.
    const raced = new Proxy(worker, {
      get(target, property) {
        if (property === "$queryRaw") {
          return async (strings: TemplateStringsArray, ...values: unknown[]) => {
            const rows: unknown = await target.$queryRaw(strings, ...values);
            if (strings.join("?").includes("status NOT IN ('PENDING_VERIFY', 'ACTIVE', 'DISCONNECTING')")) {
              await mailAdmin.mailbox.update({
                where: { id: mailboxId },
                data: { status: "PENDING_VERIFY", credentialRef: "ref-newer", retiredCredentialRef: "ref-new" },
              });
            }
            return rows;
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });

    expect(await destroyRetiredCredentials({ db: raced, vault: fakeVault, now: () => T0, workerId: "worker-a" })).toBe(0);
    expect(vaultState.destroyed).toEqual([]);
    expect(await mailAdmin.mailbox.findUniqueOrThrow({ where: { id: mailboxId } })).toMatchObject({ retiredCredentialRef: "ref-new", leaseToken: null });
  });

  it("when the vault cannot delete, content is still removed and the mailbox row is kept for retry", async () => {
    const mailboxId = await seedMailbox("alice", { status: "DISCONNECTING", disconnectRequestedAt: ago(0, -60_000) });
    await seedContent(mailboxId, users.alice, [{ receivedAt: ago(1), attachments: 1 }, { receivedAt: ago(2) }]);
    vaultState.destroyFails = true;

    expect(await purge(T0)).toEqual({ purged: 0, pending: 1, oldestPendingSeconds: 60 });

    expect(vaultState.secrets.has("ref-alice")).toBe(true);
    expect(await rowCounts(mailboxId)).toEqual({ ...EMPTY, Mailbox: 1 });
    const kept = await mailAdmin.mailbox.findUniqueOrThrow({ where: { id: mailboxId } });
    // The credential is still referenced, so the next pass can destroy it; the lease is free for that pass.
    expect([kept.credentialRef, kept.retiredCredentialRef]).toContain("ref-alice");
    expect(kept).toMatchObject({ status: "DISCONNECTING", leaseToken: null, leaseOwner: null });
    expect(await purgeAudits()).toEqual([]);

    vaultState.destroyFails = false;
    expect(await purge(new Date(T0.getTime() + 300_000))).toEqual({ purged: 1, pending: 0, oldestPendingSeconds: null });
    expect(vaultState.secrets.has("ref-alice")).toBe(false);
    expect(await rowCounts(mailboxId)).toEqual(EMPTY);
    expect((await purgeAudits()).map((row) => row.payload)).toEqual([{ messages: 0, bodies: 0, attachments: 0 }]);
  });

  it("a failure on one mailbox leaves it for the next pass and does not stop the others", async () => {
    const lines: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(" "));
      });
    }
    const failing = await seedMailbox("alice", { status: "DISCONNECTING", disconnectRequestedAt: ago(0, -120_000) });
    await seedContent(failing, users.alice, [{ receivedAt: ago(1) }]);
    const next = await seedMailbox("bob", { status: "DISCONNECTING", disconnectRequestedAt: ago(0, -60_000) });
    await seedContent(next, users.bob, [{ receivedAt: ago(1), attachments: 1 }]);
    // The database fails part-way through the first mailbox, with a message that must not reach the log.
    const flaky = new Proxy(worker, {
      get(target, property) {
        if (property === "$executeRaw") {
          return async (strings: TemplateStringsArray, ...values: unknown[]) => {
            const query = Prisma.sql(strings, ...values);
            if (query.sql.includes(`DELETE FROM ${tables.MailboxFolderState.sql}`) && query.values[0] === failing) {
              throw new Error("connection lost while talking to alice@example.com");
            }
            return target.$executeRaw(strings, ...values);
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });

    expect(await purge(T0, "worker-a", flaky)).toEqual({ purged: 1, pending: 1, oldestPendingSeconds: 120 });

    expect(await rowCounts(next)).toEqual(EMPTY);
    // The failed mailbox keeps its row and its lease is free for the next pass.
    expect(await mailAdmin.mailbox.findUniqueOrThrow({ where: { id: failing } })).toMatchObject({ status: "DISCONNECTING", leaseToken: null });
    const output = lines.join("\n");
    expect(lines.filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as unknown)).toContainEqual({ event: "mail_purge_mailbox", mailboxId: failing, code: "purge_failed" });
    for (const forbidden of ["connection lost", "@example.com", "alice", "ref-"]) expect(output).not.toContain(forbidden);

    // The next pass, with the database back, finishes it.
    expect(await purge(T0)).toEqual({ purged: 1, pending: 0, oldestPendingSeconds: null });
    expect(await rowCounts(failing)).toEqual(EMPTY);
  });

  it("a failure on one retired credential leaves it for the next sweep and does not stop the others", async () => {
    const lines: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(" "));
      });
    }
    const failing = await seedMailbox("alice", { status: "AUTH_FAILED", credentialRef: "ref-new", retiredCredentialRef: "ref-alice" });
    const next = await seedMailbox("bob", { status: "AUTH_FAILED", credentialRef: "ref-new-bob", retiredCredentialRef: "ref-bob" });
    // The database fails while the first mailbox is read under its lease, with a message that must not reach the log.
    const flaky = new Proxy(worker, {
      get(target, property) {
        if (property === "$queryRaw") {
          return async (strings: TemplateStringsArray, ...values: unknown[]) => {
            const query = Prisma.sql(strings, ...values);
            if (query.sql.includes(`SELECT status, credentialRef, retiredCredentialRef FROM ${tables.Mailbox.sql}`) && query.values[0] === failing) {
              throw new Error("connection lost while reading ref-alice for alice@example.com");
            }
            return target.$queryRaw(strings, ...values);
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    const sweep = (db: PrismaClient) => destroyRetiredCredentials({ db, vault: fakeVault, now: () => T0, workerId: "worker-a" });

    expect(await sweep(flaky)).toBe(1);

    expect(vaultState.destroyed).toEqual(["ref-bob"]);
    expect(await mailAdmin.mailbox.findUniqueOrThrow({ where: { id: next } })).toMatchObject({ retiredCredentialRef: null });
    expect(await mailAdmin.mailbox.findUniqueOrThrow({ where: { id: failing } })).toMatchObject({ retiredCredentialRef: "ref-alice", leaseToken: null });
    expect(lines.filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as unknown))
      .toContainEqual({ event: "mail_retired_credential_sweep", mailboxId: failing, code: "sweep_failed" });
    for (const forbidden of ["connection lost", "@example.com", "alice", "ref-"]) expect(lines.join("\n")).not.toContain(forbidden);

    expect(await sweep(worker)).toBe(1);
    expect(vaultState.destroyed).toEqual(["ref-bob", "ref-alice"]);
  });

  it("purge and the retired sweep start no new mailbox once told to stop, and report each mailbox they finish", async () => {
    await seedMailbox("alice", { status: "DISCONNECTING", disconnectRequestedAt: ago(0, -120_000) });
    await seedMailbox("bob", { status: "DISCONNECTING", disconnectRequestedAt: ago(0, -60_000) });
    let finished = 0;
    const pace = { shouldStop: () => finished >= 1, afterMailbox: async () => void (finished += 1) };

    expect(await purgeDisconnectingMailboxes({ db: worker, vault: fakeVault, now: () => T0, workerId: "worker-a", ...pace }))
      .toEqual({ purged: 1, pending: 1, oldestPendingSeconds: 60 });
    expect(finished).toBe(1);

    for (const table of MAIL_TABLES) await mailAdmin.$executeRawUnsafe(`DELETE FROM \`${table}\``);
    await seedMailbox("alice", { status: "AUTH_FAILED", credentialRef: "ref-new", retiredCredentialRef: "ref-alice" });
    await seedMailbox("bob", { status: "AUTH_FAILED", credentialRef: "ref-new-bob", retiredCredentialRef: "ref-bob" });
    finished = 0;
    vaultState.destroyed = [];

    expect(await destroyRetiredCredentials({ db: worker, vault: fakeVault, now: () => T0, workerId: "worker-a", ...pace })).toBe(1);
    expect(finished).toBe(1);
    expect(vaultState.destroyed).toHaveLength(1);
  });

  it("a mailbox whose lease is held is purged only after the lease ends", async () => {
    const mailboxId = await seedMailbox("alice", { status: "DISCONNECTING", disconnectRequestedAt: T0 });
    await seedContent(mailboxId, users.alice, [{ receivedAt: ago(1), attachments: 1 }]);
    const before = await rowCounts(mailboxId);
    // A sync pass that was running when the member disconnected still holds the lease.
    const holder = await claimMailboxLease(worker, { mailboxId, workerId: "worker-a", now: T0 });
    expect(holder).not.toBeNull();

    const during = new Date(T0.getTime() + (MAIL_SYNC_LEASE_SECONDS - 1) * 1000);
    expect(await purge(during, "worker-b")).toEqual({ purged: 0, pending: 1, oldestPendingSeconds: MAIL_SYNC_LEASE_SECONDS - 1 });
    expect(vaultState.destroyed).toEqual([]);
    expect(await rowCounts(mailboxId)).toEqual(before);
    expect(await mailAdmin.mailbox.findUniqueOrThrow({ where: { id: mailboxId } })).toMatchObject({ leaseToken: holder, leaseOwner: "worker-a", credentialRef: "ref-alice" });

    // Once the lease has run out the purge takes over; the stalled holder's writes no longer land.
    const after = new Date(T0.getTime() + MAIL_SYNC_LEASE_SECONDS * 1000);
    let seenToken: string | null | undefined;
    vaultState.onDestroy = async () => {
      await releaseMailboxLease(worker, { mailboxId, leaseToken: holder!, now: after });
      ({ leaseToken: seenToken } = await mailAdmin.mailbox.findUniqueOrThrow({ where: { id: mailboxId } }));
    };
    expect(await purge(after, "worker-b")).toEqual({ purged: 1, pending: 0, oldestPendingSeconds: null });
    expect(seenToken).toEqual(expect.any(String));
    expect(seenToken).not.toBe(holder);
    expect(await rowCounts(mailboxId)).toEqual(EMPTY);
  });

  it("a purge that loses its lease midway writes nothing more to the mailbox row", async () => {
    const takeOver = async (mailboxId: string) => {
      await mailAdmin.$executeRaw`
        UPDATE Mailbox SET leaseOwner = 'worker-c', leaseToken = 'token-of-worker-c', leaseExpiresAt = ${new Date(T0.getTime() + 3_600_000)}
        WHERE id = ${mailboxId}`;
    };
    /** The worker client, except that another holder takes the lease just before a statement containing `fragment`. */
    const takenOverBefore = (fragment: string, mailboxId: string): PrismaClient =>
      new Proxy(worker, {
        get(target, property) {
          if (property === "$executeRaw") {
            return async (strings: TemplateStringsArray, ...values: unknown[]) => {
              if (Prisma.sql(strings, ...values).sql.includes(fragment)) await takeOver(mailboxId);
              return target.$executeRaw(strings, ...values);
            };
          }
          const value = Reflect.get(target, property, target) as unknown;
          return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      });
    const row = (id: string) => mailAdmin.mailbox.findUniqueOrThrow({ where: { id } });

    // While the retired credential is destroyed: its column is not cleared, and the current one is not retired.
    const first = await seedMailbox("alice", { status: "DISCONNECTING", retiredCredentialRef: "ref-old", disconnectRequestedAt: T0 });
    vaultState.onDestroy = () => takeOver(first);
    expect(await purge(T0)).toMatchObject({ purged: 0, pending: 1 });
    expect(vaultState.destroyed).toEqual(["ref-old"]);
    expect(await row(first)).toMatchObject({ credentialRef: "ref-alice", retiredCredentialRef: "ref-old", leaseToken: "token-of-worker-c", leaseOwner: "worker-c" });
    await mailAdmin.mailbox.delete({ where: { id: first } });
    vaultState.onDestroy = null;
    vaultState.destroyed = [];

    // Before the current credential is retired: it stays where it is and is not destroyed.
    const second = await seedMailbox("alice", { status: "DISCONNECTING", disconnectRequestedAt: T0 });
    expect(await purge(T0, "worker-a", takenOverBefore("SET retiredCredentialRef = credentialRef", second))).toMatchObject({ purged: 0, pending: 1 });
    expect(vaultState.destroyed).toEqual([]);
    expect(await row(second)).toMatchObject({ credentialRef: "ref-alice", retiredCredentialRef: null, leaseToken: "token-of-worker-c" });
    await mailAdmin.mailbox.delete({ where: { id: second } });

    // After the credentials are gone, while the content is removed: the row is left to the new holder, unaudited.
    const third = await seedMailbox("alice", { status: "DISCONNECTING", disconnectRequestedAt: T0 });
    await seedContent(third, users.alice, [{ receivedAt: ago(1) }]);
    expect(await purge(T0, "worker-a", takenOverBefore(`DELETE FROM ${tables.MailboxAccess.sql}`, third))).toMatchObject({ purged: 0, pending: 1 });
    expect(await row(third)).toMatchObject({ credentialRef: null, retiredCredentialRef: null, leaseToken: "token-of-worker-c" });
    expect(await purgeAudits()).toEqual([]);
  });

  it("a body 365 days old is purged and its header kept; one second younger is untouched", async () => {
    const mailboxId = await seedMailbox("alice");
    const [old, young] = await seedMessages(mailboxId, [
      { receivedAt: ago(365), attachments: 1 },
      { receivedAt: ago(365, 1000), attachments: 1 },
    ]);

    expect(await applyMailRetention({ db: worker, now: T0, config: CONFIG })).toEqual({ bodiesPurged: 1, messagesDeleted: 0 });

    expect(await mailAdmin.mailMessage.findUniqueOrThrow({ where: { id: old! } })).toMatchObject({ bodyState: "PURGED" });
    expect(await mailAdmin.mailMessageBody.count({ where: { messageId: old! } })).toBe(0);
    expect(await mailAdmin.mailAttachment.count({ where: { messageId: old! } })).toBe(1);
    expect(await mailAdmin.mailMessage.findUniqueOrThrow({ where: { id: young! } })).toMatchObject({ bodyState: "STORED" });
    expect(await mailAdmin.mailMessageBody.count({ where: { messageId: young! } })).toBe(1);

    // A second pass finds nothing more to do.
    expect(await applyMailRetention({ db: worker, now: T0, config: CONFIG })).toEqual({ bodiesPurged: 0, messagesDeleted: 0 });
  });

  it("a message 1095 days old is deleted with its attachments", async () => {
    const mailboxId = await seedMailbox("alice");
    const [old, failed, young] = await seedMessages(mailboxId, [
      { receivedAt: ago(1095), attachments: 2 },
      { receivedAt: ago(1200), body: false, attachments: 1 },
      { receivedAt: ago(1095, 1000), attachments: 1 },
    ]);

    expect(await applyMailRetention({ db: worker, now: T0, config: CONFIG })).toEqual({ bodiesPurged: 1, messagesDeleted: 2 });

    for (const id of [old!, failed!]) {
      expect(await mailAdmin.mailMessage.count({ where: { id } })).toBe(0);
      expect(await mailAdmin.mailMessageBody.count({ where: { messageId: id } })).toBe(0);
      expect(await mailAdmin.mailAttachment.count({ where: { messageId: id } })).toBe(0);
    }
    // One second younger keeps its header and attachments; only its body is past the body retention.
    expect(await mailAdmin.mailMessage.findUniqueOrThrow({ where: { id: young! } })).toMatchObject({ bodyState: "PURGED" });
    expect(await mailAdmin.mailAttachment.count({ where: { messageId: young! } })).toBe(1);
  });

  it("each retention pass removes at most 500 rows per kind", async () => {
    expect(MAIL_RETENTION_BATCH).toBe(500);
    const mailboxId = await seedMailbox("alice");
    await seedMessages(mailboxId, [
      ...Array.from({ length: MAIL_RETENTION_BATCH + 1 }, (_unused, n) => ({ receivedAt: ago(1100 + n), attachments: n === 0 ? 1 : 0 })),
      ...Array.from({ length: MAIL_RETENTION_BATCH + 1 }, (_unused, n) => ({ receivedAt: ago(400 + n) })),
    ]);
    const stored = () => mailAdmin.mailMessage.count({ where: { mailboxId, bodyState: "STORED" } });

    expect(await applyMailRetention({ db: worker, now: T0, config: CONFIG })).toEqual({ bodiesPurged: 500, messagesDeleted: 500 });
    expect(await mailAdmin.mailMessage.count({ where: { mailboxId } })).toBe(MAIL_RETENTION_BATCH + 2);
    expect(await stored()).toBe(2);

    // The oldest header goes; the two bodies the first pass had no room for go too.
    expect(await applyMailRetention({ db: worker, now: T0, config: CONFIG })).toEqual({ bodiesPurged: 2, messagesDeleted: 1 });
    expect(await mailAdmin.mailMessage.count({ where: { mailboxId } })).toBe(MAIL_RETENTION_BATCH + 1);
    expect(await stored()).toBe(0);
    expect(await mailAdmin.mailMessageBody.count({ where: { messageId: { startsWith: `msg-${mailboxId.slice(-6)}-` } } })).toBe(0);
  });
});
