import type { PrismaClient } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as access from "./access";
import type { MailConfig } from "./config";
import { MailConfigError } from "./config";
import * as connect from "./connect";
import { MAIL_CONSENT_VERSION } from "./consent";
import type { MailCredentialVault } from "./credential-vault";
import * as purge from "./purge";
import * as retention from "./retention";
import * as sync from "./sync";
import * as worker from "./worker";

/**
 * Without HELM_MEMBER_MAIL_DATABASE no mail statement can be built, so every exported function that reaches the mail
 * tables refuses before it touches the client: the stand-in client below fails the test on any use at all.
 */
const viewer = { workspaceId: "workspace-1", userId: "user-1" };
const now = new Date("2026-12-03T08:00:00.000Z");
const CONFIG: MailConfig = {
  imapHost: "imap.example.com",
  imapPort: 993,
  allowedDomains: ["example.com"],
  backfillDays: 180,
  bodyRetentionDays: 365,
  headerRetentionDays: 1095,
  syncIntervalSeconds: 300,
  syncConcurrency: 2,
  fetchMaxBytes: 26214400,
  bodyMaxBytes: 1048576,
  noticeUrl: null,
};
const vault: MailCredentialVault = {
  seal: vi.fn(async () => "ref"),
  open: vi.fn(async () => "password"),
  destroy: vi.fn(async () => {}),
  destroyRequired: true,
};

let touched: string[];
const client = new Proxy({}, {
  get(_target, property) {
    touched.push(String(property));
    return () => {
      throw new Error(`the client was used: ${String(property)}`);
    };
  },
}) as PrismaClient;
const connectImap = vi.fn(async () => {
  throw new Error("must not connect");
});
const syncDeps = { db: client, now: () => now, connectImap, vault, config: CONFIG, workerId: "worker-a" };
const cleanupDeps = { db: client, vault, now: () => now, workerId: "worker-a" };

/** Every exported function of the mail modules that reaches the mail tables, called as its callers call it. */
const DATABASE_FUNCTIONS: Record<string, () => Promise<unknown>> = {
  "access.listReadableMailboxes": () => access.listReadableMailboxes(client, viewer),
  "access.listMailThreads": () => access.listMailThreads(client, viewer, { mailboxId: "mbx-1" }),
  "access.getMailThread": () => access.getMailThread(client, viewer, { mailboxId: "mbx-1", threadKey: "t" }),
  "access.getMailMessageBody": () => access.getMailMessageBody(client, viewer, { messageId: "msg-1" }),
  "connect.requestMailboxDisconnect": () => connect.requestMailboxDisconnect(client, { viewer, actorName: "m", mailboxId: "mbx-1", now }),
  "connect.reconfirmMailConsent": () => connect.reconfirmMailConsent(client, { viewer, actorName: "m", consentVersion: "v", now }),
  "connect.getMyMailboxConnection": () => connect.getMyMailboxConnection(client, viewer),
  "connect.disconnectMailboxesForDepartedMember": () =>
    connect.disconnectMailboxesForDepartedMember(client, { workspaceId: "workspace-1", userId: "user-1", now }),
  "sync.claimMailboxLease": () => sync.claimMailboxLease(client, { mailboxId: "mbx-1", workerId: "worker-a", now }),
  "sync.releaseMailboxLease": () => sync.releaseMailboxLease(client, { mailboxId: "mbx-1", leaseToken: "token", now }),
  "sync.disconnectMailboxesOfDepartedOwners": () => sync.disconnectMailboxesOfDepartedOwners(client, { now }),
  "sync.retireCredential": () => sync.retireCredential({ db: client, vault, now: () => now }, "mbx-1", "token", "ref"),
  "sync.syncMailboxOnce": () => sync.syncMailboxOnce(syncDeps, "mbx-1"),
  "purge.destroyRetiredCredentials": () => purge.destroyRetiredCredentials(cleanupDeps),
  "purge.destroyOrphanedCredentials": () => purge.destroyOrphanedCredentials(cleanupDeps),
  "purge.purgeDisconnectingMailboxes": () => purge.purgeDisconnectingMailboxes(cleanupDeps),
  "retention.deleteMessages": () => retention.deleteMessages(client, ["msg-1"]),
  "retention.applyMailRetention": () => retention.applyMailRetention({ db: client, now, config: CONFIG }),
  "worker.listDueMailboxes": () => worker.listDueMailboxes(client, { now, intervalSeconds: 300 }),
  "worker.runMailWorkerPass": () =>
    worker.runMailWorkerPass({ ...syncDeps, syncEnabled: true, state: { retentionCompletedAt: null } }),
};
/** Exported functions with their own assertions below, or that send no statement. */
const OTHER_FUNCTIONS = new Set([
  "connect.connectPersonalMailbox",
  "connect.hasMailboxSettingsEntry",
  "worker.createMailWorkerDatabase",
  "worker.runMailWorkerCli",
]);

describe("mail tables without HELM_MEMBER_MAIL_DATABASE", () => {
  beforeEach(() => {
    touched = [];
    vi.clearAllMocks();
    vi.stubEnv("HELM_MEMBER_MAIL_DATABASE", "");
    vi.stubEnv("HELM_MEMBER_MAIL_ENABLED", "true");
    vi.stubEnv("HELM_MEMBER_MAIL_ALLOWED_USER_IDS", "*");
    vi.stubEnv("HELM_MEMBER_MAIL_IMAP_HOST", "imap.example.com");
    vi.stubEnv("HELM_MEMBER_MAIL_ALLOWED_DOMAINS", "example.com");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("the list covers every exported function of the mail modules", () => {
    const exported = Object.entries({ access, connect, sync, purge, retention, worker }).flatMap(([name, module]) =>
      Object.entries(module).filter(([, value]) => typeof value === "function").map(([key]) => `${name}.${key}`));
    expect(exported.filter((name) => !(name in DATABASE_FUNCTIONS) && !OTHER_FUNCTIONS.has(name))).toEqual([]);
  });

  it.each(Object.keys(DATABASE_FUNCTIONS))("%s refuses with MailConfigError and never uses the client", async (name) => {
    await expect(DATABASE_FUNCTIONS[name]()).rejects.toBeInstanceOf(MailConfigError);
    expect(touched).toEqual([]);
    expect(connectImap).not.toHaveBeenCalled();
  });

  it("an invalid name is refused the same way", async () => {
    vi.stubEnv("HELM_MEMBER_MAIL_DATABASE", "helm-mail");
    await expect(DATABASE_FUNCTIONS["access.listReadableMailboxes"]()).rejects.toBeInstanceOf(MailConfigError);
    expect(touched).toEqual([]);
  });

  it("a connect answers config_invalid before it reads anything or seals the password", async () => {
    await expect(connect.connectPersonalMailbox(client, {
      viewer, actorName: "m", address: "member@example.com", appPassword: "secret", consentVersion: MAIL_CONSENT_VERSION, now,
    })).resolves.toEqual({ ok: false, code: "config_invalid" });
    expect(touched).toEqual([]);
  });

  it("with the switch off, the settings entry is simply absent and nothing is queried", async () => {
    vi.stubEnv("HELM_MEMBER_MAIL_ENABLED", "false");
    await expect(connect.hasMailboxSettingsEntry(client, viewer)).resolves.toBe(false);
    expect(touched).toEqual([]);
  });

  it("with the switch off and an invalid name, the settings entry fails loudly rather than hiding it", async () => {
    vi.stubEnv("HELM_MEMBER_MAIL_ENABLED", "false");
    vi.stubEnv("HELM_MEMBER_MAIL_DATABASE", "helm-mail");
    await expect(connect.hasMailboxSettingsEntry(client, viewer)).rejects.toBeInstanceOf(MailConfigError);
    expect(touched).toEqual([]);
  });
});
