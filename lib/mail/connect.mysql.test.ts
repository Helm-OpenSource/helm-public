import type { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Lets a test fail the audit write inside the reconnect transaction, to drive the path where that transaction throws.
const audit = vi.hoisted(() => ({ failAction: null as string | null }));
vi.mock("@/lib/audit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/audit")>();
  return {
    ...actual,
    writeAuditLog: async (...args: Parameters<typeof actual.writeAuditLog>) => {
      if (args[0].actionType === audit.failAction) throw new Error("injected audit failure");
      return actual.writeAuditLog(...args);
    },
  };
});

import { listReadableMailboxes } from "./access";
import {
  connectPersonalMailbox,
  getMyMailboxConnection,
  hasMailboxSettingsEntry,
  reconfirmMailConsent,
  requestMailboxDisconnect,
} from "./connect";
import { MAIL_CONSENT_VERSION } from "./consent";
import { registerMailCredentialVault, type MailCredentialVault } from "./credential-vault";
import { destroyOrphanedCredentials } from "./purge";
import { closeMailTestClients, mailMysqlConfigured, mailTestClients, type MailTestClients } from "./testing/mysql-fixture";
import type { MailViewer } from "./types";

/**
 * Connect, reconnect, consent and disconnect on a disposable MySQL (see lib/mail/testing/mysql-fixture.ts). The
 * functions under test run through the web identity with exactly its least-privilege grants; the admin client only
 * seeds and inspects rows. The vault is seal-only, as the web process's vault access may be write-only: destroy throws,
 * so any web-side destroy fails the test. It keeps credentials outside the row (destroyRequired) unless a test says
 * otherwise.
 */
const describeMysql = mailMysqlConfigured() ? describe.sequential : describe.skip;

const MAIL_TABLES = ["MailAttachment", "MailMessageBody", "MailMessage", "MailboxFolderState", "MailboxAccess", "Mailbox"];
const T0 = new Date("2026-12-02T08:00:00.000Z");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const T1 = new Date("2026-12-02T09:30:00.000Z");
const OLD_CONSENT = "2026-01-v0";

const MAIL_ENV = {
  HELM_MEMBER_MAIL_ENABLED: "true",
  HELM_MEMBER_MAIL_ALLOWED_USER_IDS: "",
  HELM_MEMBER_MAIL_IMAP_HOST: "imap.example.com",
  HELM_MEMBER_MAIL_ALLOWED_DOMAINS: "example.com",
} as const;

const REGISTRY = Symbol.for("helm.mail-credential-vault");
const registry = globalThis as Record<symbol, unknown>;

/** Seal-only fake: records what it sealed, can fail or run a hook between the pre-checks and the insert. */
const vault = {
  sealed: [] as string[],
  destroyCalls: 0,
  failSeal: false,
  destroyRequired: true,
  beforeSealReturns: null as null | (() => Promise<unknown>),
  reset() {
    this.sealed = [];
    this.destroyCalls = 0;
    this.failSeal = false;
    this.destroyRequired = true;
    this.beforeSealReturns = null;
  },
};
const fakeVault: MailCredentialVault = {
  async seal(secret) {
    // A plain Error, not MailVaultError: an implementation outside Core need not use Core's error class.
    if (vault.failSeal) throw new Error("kms endpoint unreachable");
    await vault.beforeSealReturns?.();
    vault.sealed.push(secret);
    return `fake-ref-${vault.sealed.length}`;
  },
  async open() {
    throw new Error("the web path never opens a credential");
  },
  async destroy() {
    vault.destroyCalls += 1;
    throw new Error("seal-only vault: destroy is not permitted from the web process");
  },
  get destroyRequired() {
    return vault.destroyRequired;
  },
};

describeMysql("member mail connect, consent and disconnect on MySQL", () => {
  let clients: MailTestClients | undefined;
  let admin: PrismaClient;
  let mailAdmin: PrismaClient;
  let web: PrismaClient;
  let worker: PrismaClient;
  let workspaceId: string;
  let previousVault: unknown;
  const previousEnv: Record<string, string | undefined> = {};
  const users: Record<"alice" | "bob" | "carol" | "owner", string> = { alice: "", bob: "", carol: "", owner: "" };
  const viewer = (user: keyof typeof users): MailViewer => ({ workspaceId, userId: users[user] });

  const connect = (user: keyof typeof users, address: string, appPassword: string, extra: { consentVersion?: string; now?: Date } = {}) =>
    connectPersonalMailbox(web, {
      viewer: viewer(user),
      actorName: user,
      address,
      appPassword,
      consentVersion: extra.consentVersion ?? MAIL_CONSENT_VERSION,
      now: extra.now ?? T0,
    });
  const mailboxOf = (user: keyof typeof users) =>
    mailAdmin.mailbox.findFirst({ where: { workspaceId, ownerUserId: users[user] } });
  const auditRows = () => admin.auditLog.findMany({ where: { workspaceId }, orderBy: { createdAt: "asc" } });
  const auditActions = async () => (await auditRows()).map((row) => row.actionType);

  beforeAll(async () => {
    ({ admin, web, worker, mailAdmin } = clients = mailTestClients());
    for (const key of Object.keys(MAIL_ENV)) previousEnv[key] = process.env[key];
    previousVault = registry[REGISTRY];
    delete registry[REGISTRY];
    registerMailCredentialVault(fakeVault);

    const suffix = Date.now().toString(36);
    ({ id: workspaceId } = await admin.workspace.create({ data: { name: "Mail connect fixture", slug: `mail-connect-${suffix}` } }));
    for (const name of Object.keys(users) as Array<keyof typeof users>) {
      ({ id: users[name] } = await admin.user.create({ data: { email: `${name}-${suffix}@example.com`, name } }));
      await admin.membership.create({ data: { workspaceId, userId: users[name], role: name === "owner" ? "OWNER" : "MEMBER" } });
    }
  });

  beforeEach(async () => {
    Object.assign(process.env, MAIL_ENV, { HELM_MEMBER_MAIL_ALLOWED_USER_IDS: [users.alice, users.bob, users.owner].join(",") });
    vault.reset();
    audit.failAction = null;
    for (const table of MAIL_TABLES) await mailAdmin.$executeRawUnsafe(`DELETE FROM \`${table}\``);
    await admin.auditLog.deleteMany({ where: { workspaceId } });
  });

  afterEach(() => {
    // No path in the web process may destroy a credential.
    expect(vault.destroyCalls).toBe(0);
  });

  afterAll(async () => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (previousVault === undefined) delete registry[REGISTRY];
    else registry[REGISTRY] = previousVault;
    if (admin) {
      for (const table of MAIL_TABLES) await mailAdmin.$executeRawUnsafe(`DELETE FROM \`${table}\``);
      const ids = Object.values(users).filter(Boolean);
      await admin.workspace.deleteMany({ where: { id: workspaceId } });
      await admin.membership.deleteMany({ where: { userId: { in: ids } } });
      await admin.user.deleteMany({ where: { id: { in: ids } } });
    }
    await closeMailTestClients(clients ?? {});
  });

  it("connecting records consent and a pending mailbox with a sealed reference", async () => {
    const result = await connect("alice", "  Alice@Example.com ", "app-pass-one");
    expect(result).toEqual({ ok: true, mailboxId: expect.any(String) });
    const mailboxId = (result as { mailboxId: string }).mailboxId;

    expect(await mailAdmin.mailbox.findUniqueOrThrow({ where: { id: mailboxId } })).toMatchObject({
      workspaceId,
      kind: "PERSONAL",
      address: "alice@example.com",
      ownerUserId: users.alice,
      status: "PENDING_VERIFY",
      credentialRef: "fake-ref-1",
      retiredCredentialRef: null,
      consentVersion: MAIL_CONSENT_VERSION,
      consentAt: T0,
      consentByUserId: users.alice,
      authFailureCount: 0,
      disconnectRequestedAt: null,
    });
    expect(await mailAdmin.mailboxAccess.findMany({ where: { mailboxId } })).toEqual([
      expect.objectContaining({ userId: users.alice, canRead: true, canSend: true, grantedByUserId: users.alice }),
    ]);
    expect(vault.sealed).toEqual(["app-pass-one"]);

    const [audit] = await auditRows();
    expect(audit).toMatchObject({
      actionType: "MAILBOX_CONNECT_REQUESTED",
      targetType: "Mailbox",
      targetId: mailboxId,
      userId: users.alice,
      actorType: "USER",
    });
    expect(JSON.parse(audit.payload!)).toEqual({ consentVersion: MAIL_CONSENT_VERSION, kind: "PERSONAL" });

    // The owner reads it through the access module; the page sees it without any credential column.
    expect((await listReadableMailboxes(web, viewer("alice"))).map((mailbox) => mailbox.id)).toEqual([mailboxId]);
    expect(await getMyMailboxConnection(web, viewer("alice"))).toEqual({
      id: mailboxId,
      address: "alice@example.com",
      status: "PENDING_VERIFY",
      consentVersion: MAIL_CONSENT_VERSION,
      lastSyncAt: null,
      lastSyncErrorCode: null,
      disconnectRequestedAt: null,
    });
    expect(await getMyMailboxConnection(web, viewer("bob"))).toBeNull();
  });

  it("a new mailbox and its roster row get random UUIDs and the request's clock as UTC, never a column default", async () => {
    const result = await connect("alice", "alice@example.com", "app-pass-one");
    const mailboxId = (result as { mailboxId: string }).mailboxId;
    const utc = T0.toISOString().replace("T", " ").replace("Z", "000");
    // DATE_FORMAT reads the stored value as it is, with no time zone applied on the way out.
    expect(await mailAdmin.$queryRaw`
      SELECT id, DATE_FORMAT(createdAt, '%Y-%m-%d %H:%i:%s.%f') AS createdAt, DATE_FORMAT(updatedAt, '%Y-%m-%d %H:%i:%s.%f') AS updatedAt
      FROM Mailbox WHERE id = ${mailboxId}`).toEqual([{ id: mailboxId, createdAt: utc, updatedAt: utc }]);
    const [access] = await mailAdmin.$queryRaw<Array<{ id: string; createdAt: string }>>`
      SELECT id, DATE_FORMAT(createdAt, '%Y-%m-%d %H:%i:%s.%f') AS createdAt FROM MailboxAccess WHERE mailboxId = ${mailboxId}`;
    expect(access).toEqual({ id: expect.stringMatching(UUID), createdAt: utc });
    expect(mailboxId).toMatch(UUID);
    expect(access.id).not.toBe(mailboxId);
  });

  it("leading and trailing whitespace in the app password is trimmed before sealing", async () => {
    expect(await connect("alice", "alice@example.com", " \tapp-pass-one\r\n")).toMatchObject({ ok: true });
    expect(vault.sealed).toEqual(["app-pass-one"]);
  });

  it("an app password with inner whitespace is refused before the vault is called", async () => {
    for (const typed of ["app pass", "app\tpass", "app\npass", "   ", ""]) {
      expect(await connect("alice", "alice@example.com", typed), JSON.stringify(typed)).toEqual({ ok: false, code: "password_shape_invalid" });
    }
    expect(vault.sealed).toEqual([]);
    expect(await mailboxOf("alice")).toBeNull();
  });

  it("a domain outside the allow-list is refused before the vault is called", async () => {
    expect(await connect("alice", "alice@other.example.org", "app-pass-one")).toEqual({ ok: false, code: "domain_not_allowed" });
    expect(await connect("alice", "alice@mail.example.com", "app-pass-one")).toEqual({ ok: false, code: "domain_not_allowed" });
    for (const address of ["alice", "alice@", "@example.com", "a b@example.com", "a@b@example.com"]) {
      expect(await connect("alice", address, "app-pass-one"), address).toEqual({ ok: false, code: "address_invalid" });
    }
    expect(vault.sealed).toEqual([]);
    expect(await mailboxOf("alice")).toBeNull();
  });

  it("a user outside the rollout list gets feature_disabled", async () => {
    expect(await connect("carol", "carol@example.com", "app-pass-one")).toEqual({ ok: false, code: "feature_disabled" });
    process.env.HELM_MEMBER_MAIL_ENABLED = "false";
    expect(await connect("alice", "alice@example.com", "app-pass-one")).toEqual({ ok: false, code: "feature_disabled" });
    expect(vault.sealed).toEqual([]);
  });

  it("a broken deployment configuration gets config_invalid", async () => {
    delete process.env.HELM_MEMBER_MAIL_IMAP_HOST;
    expect(await connect("alice", "alice@example.com", "app-pass-one")).toEqual({ ok: false, code: "config_invalid" });
    expect(vault.sealed).toEqual([]);
  });

  it("a consent version other than the current one is refused before the vault is called", async () => {
    for (const consentVersion of [OLD_CONSENT, "", "2099-01-v9"]) {
      expect(await connect("alice", "alice@example.com", "app-pass-one", { consentVersion }), consentVersion).toEqual({ ok: false, code: "consent_outdated" });
    }
    expect(vault.sealed).toEqual([]);
    expect(await mailboxOf("alice")).toBeNull();
  });

  it("any vault failure is reported as vault_unavailable and nothing is written", async () => {
    vault.failSeal = true;
    expect(await connect("alice", "alice@example.com", "app-pass-one")).toEqual({ ok: false, code: "vault_unavailable" });
    expect(await mailboxOf("alice")).toBeNull();
    expect(await auditRows()).toEqual([]);
  });

  it("a second mailbox for the same member is refused", async () => {
    await connect("alice", "alice@example.com", "app-pass-one");
    // Still pending: another address is a second mailbox, not a reconnect.
    expect(await connect("alice", "alice.two@example.com", "app-pass-two")).toEqual({ ok: false, code: "already_connected" });
    await mailAdmin.mailbox.updateMany({ where: { ownerUserId: users.alice }, data: { status: "ACTIVE" } });
    expect(await connect("alice", "alice.two@example.com", "app-pass-two")).toEqual({ ok: false, code: "already_connected" });
    expect(await connect("alice", "alice@example.com", "app-pass-two")).toEqual({ ok: false, code: "already_connected" });
    expect(vault.sealed).toEqual(["app-pass-one"]);
    expect(await mailAdmin.mailbox.count({ where: { workspaceId } })).toBe(1);
  });

  it("an address held by another member is refused", async () => {
    await connect("alice", "alice@example.com", "app-pass-one");
    expect(await connect("bob", "ALICE@example.com", "app-pass-two")).toEqual({ ok: false, code: "address_unavailable" });
    expect(vault.sealed).toEqual(["app-pass-one"]);
    expect(await mailboxOf("bob")).toBeNull();
  });

  it("a failed insert records the sealed credential as an orphan and never destroys it", async () => {
    // The web process never destroys a credential, so the sealed reference is recorded as an orphan for the worker
    // instead. The insert fails for real: a concurrent connect takes the address while sealing.
    vault.beforeSealReturns = () => mailAdmin.$executeRaw`INSERT INTO Mailbox
      (id, workspaceId, kind, address, ownerUserId, status, credentialRef, consentVersion, consentAt, consentByUserId, updatedAt)
      VALUES ('mbx-racer', ${workspaceId}, 'PERSONAL', 'alice@example.com', ${users.bob}, 'PENDING_VERIFY', 'racer-ref',
       ${MAIL_CONSENT_VERSION}, NOW(3), ${users.bob}, NOW(3))`;
    expect(await connect("alice", "alice@example.com", "app-pass-one")).toEqual({ ok: false, code: "address_unavailable" });

    expect(await mailboxOf("alice")).toBeNull();
    expect(await mailAdmin.mailboxAccess.count()).toBe(0);
    const rows = await auditRows();
    expect(rows.map((row) => row.actionType)).toEqual(["mail_credential_orphaned"]);
    expect(JSON.parse(rows[0].payload!)).toEqual({ ref: "fake-ref-1" });
    expect(rows[0]).toMatchObject({ targetType: "Mailbox", userId: users.alice });
  });

  it("the orphan record a failed connect writes is the one the worker's cleanup destroys and closes", async () => {
    vault.beforeSealReturns = () => mailAdmin.$executeRaw`INSERT INTO Mailbox
      (id, workspaceId, kind, address, ownerUserId, status, credentialRef, consentVersion, consentAt, consentByUserId, updatedAt)
      VALUES ('mbx-racer', ${workspaceId}, 'PERSONAL', 'alice@example.com', ${users.bob}, 'PENDING_VERIFY', 'racer-ref',
       ${MAIL_CONSENT_VERSION}, NOW(3), ${users.bob}, NOW(3))`;
    expect(await connect("alice", "alice@example.com", "app-pass-one")).toEqual({ ok: false, code: "address_unavailable" });
    const [orphan] = await auditRows();
    expect(orphan).toMatchObject({ actionType: "mail_credential_orphaned" });

    // The worker's side, through the worker identity and a vault that may delete. No fixture rewrites the record in
    // between: whatever shape lib/mail/connect writes is what the cleanup has to read.
    const destroyed: string[] = [];
    const workerVault: MailCredentialVault = {
      seal: async () => {
        throw new Error("the worker never seals");
      },
      open: async () => {
        throw new Error("the cleanup never opens");
      },
      destroy: async (ref) => {
        destroyed.push(ref);
      },
      destroyRequired: true,
    };
    const cleanup = () => destroyOrphanedCredentials({ db: worker, vault: workerVault, now: () => T1, workerId: "worker-a" });

    await cleanup();
    expect(destroyed).toContain("fake-ref-1");
    // The racing connect's reference is a mailbox's, never an orphan.
    expect(destroyed).not.toContain("racer-ref");
    const closing = (await auditRows()).filter((row) => row.actionType === "mail_credential_orphan_destroyed");
    expect(closing).toHaveLength(1);
    expect(closing[0]).toMatchObject({ targetType: "AuditLog", targetId: orphan!.id, actorType: "SYSTEM", userId: null });
    expect(JSON.parse(closing[0]!.payload!)).toEqual({ ref: "fake-ref-1" });

    destroyed.length = 0;
    await cleanup();
    expect(destroyed).not.toContain("fake-ref-1");
  });

  it("reconnecting after an authentication failure retires the old reference", async () => {
    const first = await connect("alice", "alice@example.com", "app-pass-one");
    const mailboxId = (first as { mailboxId: string }).mailboxId;
    await mailAdmin.mailbox.update({
      where: { id: mailboxId },
      data: { status: "AUTH_FAILED", authFailureCount: 1, lastSyncErrorCode: "auth_failed", lastSyncAttemptAt: T0 },
    });

    expect(await connect("alice", "Alice@example.com", " app-pass-two ", { now: T1 })).toEqual({ ok: true, mailboxId });
    expect(await mailAdmin.mailbox.findUniqueOrThrow({ where: { id: mailboxId } })).toMatchObject({
      status: "PENDING_VERIFY",
      credentialRef: "fake-ref-2",
      retiredCredentialRef: "fake-ref-1",
      authFailureCount: 0,
      lastSyncErrorCode: null,
      lastSyncAttemptAt: null,
      consentAt: T1,
      updatedAt: T1,
    });
    expect(vault.sealed).toEqual(["app-pass-one", "app-pass-two"]);
    expect(await mailAdmin.mailboxAccess.count({ where: { mailboxId } })).toBe(1);
    expect(await auditActions()).toEqual(["MAILBOX_CONNECT_REQUESTED", "MAILBOX_RECONNECT_REQUESTED"]);
  });

  it("a second reconnect before the old reference is destroyed is refused", async () => {
    const first = await connect("alice", "alice@example.com", "app-pass-one");
    const mailboxId = (first as { mailboxId: string }).mailboxId;
    await connect("alice", "alice@example.com", "app-pass-two");
    expect(await connect("alice", "alice@example.com", "app-pass-three")).toEqual({ ok: false, code: "reconnect_pending" });
    expect(vault.sealed).toEqual(["app-pass-one", "app-pass-two"]);

    // The same refusal when the old reference is retired between the check and the update: the fresh reference is
    // then recorded as an orphan, never destroyed here.
    await mailAdmin.mailbox.update({ where: { id: mailboxId }, data: { retiredCredentialRef: null, status: "AUTH_FAILED" } });
    vault.beforeSealReturns = () => mailAdmin.mailbox.update({ where: { id: mailboxId }, data: { retiredCredentialRef: "raced-ref" } });
    expect(await connect("alice", "alice@example.com", "app-pass-three")).toEqual({ ok: false, code: "reconnect_pending" });
    expect(await mailAdmin.mailbox.findUniqueOrThrow({ where: { id: mailboxId } })).toMatchObject({
      credentialRef: "fake-ref-2",
      retiredCredentialRef: "raced-ref",
      status: "AUTH_FAILED",
    });
    const orphan = (await auditRows()).find((row) => row.actionType === "mail_credential_orphaned");
    expect(orphan).toMatchObject({ targetType: "Mailbox", targetId: mailboxId });
    expect(JSON.parse(orphan!.payload!)).toEqual({ ref: "fake-ref-3" });
  });

  it("a reconnect whose transaction fails records the fresh reference as an orphan and rethrows", async () => {
    const first = await connect("alice", "alice@example.com", "app-pass-one");
    const mailboxId = (first as { mailboxId: string }).mailboxId;
    await mailAdmin.mailbox.update({ where: { id: mailboxId }, data: { status: "AUTH_FAILED", authFailureCount: 1 } });

    audit.failAction = "MAILBOX_RECONNECT_REQUESTED";
    await expect(connect("alice", "alice@example.com", "app-pass-two", { now: T1 })).rejects.toThrow("injected audit failure");
    // The update rolled back with the audit write; the fresh reference is the worker's to destroy.
    expect(await mailAdmin.mailbox.findUniqueOrThrow({ where: { id: mailboxId } })).toMatchObject({
      status: "AUTH_FAILED",
      credentialRef: "fake-ref-1",
      retiredCredentialRef: null,
      authFailureCount: 1,
    });
    const rows = await auditRows();
    expect(rows.map((row) => row.actionType).sort()).toEqual(["MAILBOX_CONNECT_REQUESTED", "mail_credential_orphaned"]);
    const orphan = rows.find((row) => row.actionType === "mail_credential_orphaned")!;
    expect(orphan).toMatchObject({ targetType: "Mailbox", targetId: mailboxId, userId: users.alice });
    expect(JSON.parse(orphan.payload!)).toEqual({ ref: "fake-ref-2" });
  });

  it("a vault whose reference is the ciphertext itself gets no orphan record", async () => {
    vault.destroyRequired = false;
    // A failed insert.
    vault.beforeSealReturns = () => mailAdmin.$executeRaw`INSERT INTO Mailbox
      (id, workspaceId, kind, address, ownerUserId, status, credentialRef, consentVersion, consentAt, consentByUserId, updatedAt)
      VALUES ('mbx-racer', ${workspaceId}, 'PERSONAL', 'alice@example.com', ${users.bob}, 'PENDING_VERIFY', 'racer-ref',
       ${MAIL_CONSENT_VERSION}, NOW(3), ${users.bob}, NOW(3))`;
    expect(await connect("alice", "alice@example.com", "app-pass-one")).toEqual({ ok: false, code: "address_unavailable" });
    await mailAdmin.mailbox.delete({ where: { id: "mbx-racer" } });
    vault.beforeSealReturns = null;

    // A reconnect that loses the race, and one whose transaction throws.
    const first = await connect("alice", "alice@example.com", "app-pass-two");
    const mailboxId = (first as { mailboxId: string }).mailboxId;
    await mailAdmin.mailbox.update({ where: { id: mailboxId }, data: { status: "AUTH_FAILED" } });
    vault.beforeSealReturns = () => mailAdmin.mailbox.update({ where: { id: mailboxId }, data: { retiredCredentialRef: "raced-ref" } });
    expect(await connect("alice", "alice@example.com", "app-pass-three")).toEqual({ ok: false, code: "reconnect_pending" });
    await mailAdmin.mailbox.update({ where: { id: mailboxId }, data: { retiredCredentialRef: null } });
    vault.beforeSealReturns = null;
    audit.failAction = "MAILBOX_RECONNECT_REQUESTED";
    await expect(connect("alice", "alice@example.com", "app-pass-four")).rejects.toThrow("injected audit failure");

    expect(vault.sealed).toHaveLength(4);
    expect(await auditActions()).toEqual(["MAILBOX_CONNECT_REQUESTED"]);
  });

  it("the settings entry stays for a member who still has a mailbox after the switch is turned off", async () => {
    await connect("alice", "alice@example.com", "app-pass-one");
    process.env.HELM_MEMBER_MAIL_ENABLED = "false";
    expect(await hasMailboxSettingsEntry(web, viewer("alice"))).toBe(true);
    await requestMailboxDisconnect(web, { viewer: viewer("alice"), actorName: "alice", mailboxId: (await mailboxOf("alice"))!.id, now: T1 });
    expect(await hasMailboxSettingsEntry(web, viewer("alice"))).toBe(true);
  });

  it("the settings entry is hidden with the switch off for a member without a mailbox", async () => {
    await connect("alice", "alice@example.com", "app-pass-one");
    expect(await hasMailboxSettingsEntry(web, viewer("bob"))).toBe(true);
    expect(await hasMailboxSettingsEntry(web, viewer("carol"))).toBe(false);
    process.env.HELM_MEMBER_MAIL_ENABLED = "false";
    expect(await hasMailboxSettingsEntry(web, viewer("bob"))).toBe(false);
  });

  it("with the switch off, a mail database the web identity cannot reach hides the entry instead of failing the page", async () => {
    await connect("alice", "alice@example.com", "app-pass-one");
    process.env.HELM_MEMBER_MAIL_ENABLED = "false";
    const configured = process.env.HELM_MEMBER_MAIL_DATABASE;
    // A database that does not exist: MySQL answers 1142, as for one the identity holds no grant on.
    process.env.HELM_MEMBER_MAIL_DATABASE = `${configured}_absent`;
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      expect(await hasMailboxSettingsEntry(web, viewer("alice"))).toBe(false);
      expect(info.mock.calls).toEqual([[JSON.stringify({ event: "mail_settings_entry", code: "mail_table_denied" })]]);
    } finally {
      info.mockRestore();
      process.env.HELM_MEMBER_MAIL_DATABASE = configured;
    }
    expect(await hasMailboxSettingsEntry(web, viewer("alice"))).toBe(true);
  });

  it("disconnect makes the mailbox unreadable at once and is idempotent", async () => {
    const first = await connect("alice", "alice@example.com", "app-pass-one");
    const mailboxId = (first as { mailboxId: string }).mailboxId;
    await mailAdmin.mailbox.update({ where: { id: mailboxId }, data: { status: "ACTIVE" } });
    expect(await listReadableMailboxes(web, viewer("alice"))).toHaveLength(1);

    expect(await requestMailboxDisconnect(web, { viewer: viewer("alice"), actorName: "alice", mailboxId, now: T1 })).toEqual({ ok: true });
    expect(await listReadableMailboxes(web, viewer("alice"))).toEqual([]);
    const disconnecting = { status: "DISCONNECTING", disconnectRequestedAt: T1, updatedAt: T1 };
    expect(await mailAdmin.mailbox.findUniqueOrThrow({ where: { id: mailboxId } })).toMatchObject(disconnecting);
    expect(await getMyMailboxConnection(web, viewer("alice"))).toMatchObject({ id: mailboxId, status: "DISCONNECTING", disconnectRequestedAt: T1 });

    const later = new Date(T1.getTime() + 60_000);
    expect(await requestMailboxDisconnect(web, { viewer: viewer("alice"), actorName: "alice", mailboxId, now: later })).toEqual({ ok: true });
    expect(await mailAdmin.mailbox.findUniqueOrThrow({ where: { id: mailboxId } })).toMatchObject(disconnecting);
    expect(await auditActions()).toEqual(["MAILBOX_CONNECT_REQUESTED", "MAILBOX_DISCONNECT_REQUESTED"]);

    // Credentials and rows are the worker's to remove; until then a new connect is refused.
    expect(await connect("alice", "alice@example.com", "app-pass-two")).toEqual({ ok: false, code: "disconnect_in_progress" });
  });

  it("disconnect still works with the feature switched off", async () => {
    const first = await connect("alice", "alice@example.com", "app-pass-one");
    const mailboxId = (first as { mailboxId: string }).mailboxId;
    process.env.HELM_MEMBER_MAIL_ENABLED = "false";
    expect(await getMyMailboxConnection(web, viewer("alice"))).toMatchObject({ id: mailboxId });
    expect(await requestMailboxDisconnect(web, { viewer: viewer("alice"), actorName: "alice", mailboxId, now: T1 })).toEqual({ ok: true });
    expect(await mailAdmin.mailbox.findUniqueOrThrow({ where: { id: mailboxId } })).toMatchObject({ status: "DISCONNECTING" });
  });

  it("disconnecting someone else's mailbox reports not found", async () => {
    const first = await connect("alice", "alice@example.com", "app-pass-one");
    const mailboxId = (first as { mailboxId: string }).mailboxId;
    for (const who of ["bob", "owner"] as const) {
      expect(await requestMailboxDisconnect(web, { viewer: viewer(who), actorName: who, mailboxId, now: T1 }), who).toEqual({ ok: false, code: "not_found" });
    }
    expect(await requestMailboxDisconnect(web, { viewer: viewer("alice"), actorName: "alice", mailboxId: "no-such-mailbox", now: T1 })).toEqual({ ok: false, code: "not_found" });
    expect(await mailAdmin.mailbox.findUniqueOrThrow({ where: { id: mailboxId } })).toMatchObject({ status: "PENDING_VERIFY", disconnectRequestedAt: null });
    expect(await auditActions()).toEqual(["MAILBOX_CONNECT_REQUESTED"]);
  });

  it("no audit row carries the address or the password", async () => {
    const first = await connect("alice", "Alice.Secret@Example.com", "app-pass-one");
    const mailboxId = (first as { mailboxId: string }).mailboxId;
    await mailAdmin.mailbox.update({ where: { id: mailboxId }, data: { consentVersion: OLD_CONSENT } });
    await reconfirmMailConsent(web, { viewer: viewer("alice"), actorName: "alice", consentVersion: MAIL_CONSENT_VERSION, now: T1 });
    await mailAdmin.mailbox.update({ where: { id: mailboxId }, data: { status: "AUTH_FAILED" } });
    await connect("alice", "alice.secret@example.com", "app-pass-two");
    await requestMailboxDisconnect(web, { viewer: viewer("alice"), actorName: "alice", mailboxId, now: T1 });
    vault.beforeSealReturns = () => mailAdmin.$executeRaw`INSERT INTO Mailbox
      (id, workspaceId, kind, address, ownerUserId, status, credentialRef, consentVersion, consentAt, consentByUserId, updatedAt)
      VALUES ('mbx-racer', ${workspaceId}, 'PERSONAL', 'bob.secret@example.com', ${users.owner}, 'ACTIVE', 'racer-ref',
       ${MAIL_CONSENT_VERSION}, NOW(3), ${users.owner}, NOW(3))`;
    await connect("bob", "Bob.Secret@example.com", "app-pass-three");

    const rows = await auditRows();
    expect(rows.map((row) => row.actionType).sort()).toEqual([
      "MAILBOX_CONNECT_REQUESTED",
      "MAILBOX_CONSENT_RECONFIRMED",
      "MAILBOX_DISCONNECT_REQUESTED",
      "MAILBOX_RECONNECT_REQUESTED",
      "mail_credential_orphaned",
    ]);
    const text = JSON.stringify(rows).toLowerCase();
    for (const needle of ["alice.secret", "bob.secret", "example.com", "app-pass"]) {
      expect(text, needle).not.toContain(needle);
    }
  });

  it("a changed consent version can be reconfirmed and is recorded", async () => {
    const first = await connect("alice", "alice@example.com", "app-pass-one");
    const mailboxId = (first as { mailboxId: string }).mailboxId;
    // The deployment's consent text changed after this member connected.
    await mailAdmin.mailbox.update({ where: { id: mailboxId }, data: { consentVersion: OLD_CONSENT } });
    expect(await getMyMailboxConnection(web, viewer("alice"))).toMatchObject({ consentVersion: OLD_CONSENT });

    // Only the current version can be confirmed, and only by the owner.
    expect(await reconfirmMailConsent(web, { viewer: viewer("alice"), actorName: "alice", consentVersion: "2099-01-v9", now: T1 })).toEqual({ ok: false });
    expect(await reconfirmMailConsent(web, { viewer: viewer("bob"), actorName: "bob", consentVersion: MAIL_CONSENT_VERSION, now: T1 })).toEqual({ ok: false });

    expect(await reconfirmMailConsent(web, { viewer: viewer("alice"), actorName: "alice", consentVersion: MAIL_CONSENT_VERSION, now: T1 })).toEqual({ ok: true });
    expect(await mailAdmin.mailbox.findUniqueOrThrow({ where: { id: mailboxId } })).toMatchObject({
      consentVersion: MAIL_CONSENT_VERSION,
      consentAt: T1,
      consentByUserId: users.alice,
      updatedAt: T1,
    });
    const reconfirmed = (await auditRows()).filter((row) => row.actionType === "MAILBOX_CONSENT_RECONFIRMED");
    expect(reconfirmed).toHaveLength(1);
    expect(reconfirmed[0]).toMatchObject({ targetType: "Mailbox", targetId: mailboxId });
    expect(JSON.parse(reconfirmed[0].payload!)).toEqual({ consentVersion: MAIL_CONSENT_VERSION, kind: "PERSONAL" });

    // Confirming again is a no-op success; a mailbox being disconnected cannot be confirmed.
    expect(await reconfirmMailConsent(web, { viewer: viewer("alice"), actorName: "alice", consentVersion: MAIL_CONSENT_VERSION })).toEqual({ ok: true });
    expect((await auditRows()).filter((row) => row.actionType === "MAILBOX_CONSENT_RECONFIRMED")).toHaveLength(1);
    await requestMailboxDisconnect(web, { viewer: viewer("alice"), actorName: "alice", mailboxId, now: T1 });
    await mailAdmin.mailbox.update({ where: { id: mailboxId }, data: { consentVersion: OLD_CONSENT } });
    expect(await reconfirmMailConsent(web, { viewer: viewer("alice"), actorName: "alice", consentVersion: MAIL_CONSENT_VERSION })).toEqual({ ok: false });
  });
});
