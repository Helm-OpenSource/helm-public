import net from "node:net";

import { Prisma, type PrismaClient } from "@prisma/client";
import { ImapFlow } from "imapflow";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { MailConfig } from "./config";
import { requestMailboxDisconnect } from "./connect";
import type { MailCredentialVault } from "./credential-vault";
import {
  MailImapError,
  MailImapMessageUnreadable,
  createImapflowConnector,
  type MailImapConnector,
  type MailImapErrorCode,
  type MailImapSession,
  type MailImapTextParts,
} from "./imap";
import { hashRfcMessageId } from "./normalize";
import {
  MAIL_MAX_ATTACHMENTS_PER_MESSAGE,
  MAIL_NORMALIZE_SOURCE_MAX_BYTES,
  MAIL_SYNC_LEASE_SECONDS,
  MAIL_SYNC_MAX_MESSAGES_PER_PASS,
  MAIL_SYNC_MAX_UNREADABLE_PER_PASS,
  MAIL_SYNC_PASS_DEADLINE_SECONDS,
  claimMailboxLease,
  disconnectMailboxesOfDepartedOwners,
  syncMailboxOnce,
  type MailSyncDeps,
} from "./sync";
import { closeMailTestClients, mailMysqlConfigured, mailTestClients, type MailTestClients } from "./testing/mysql-fixture";
import { createMailWorkerDatabase } from "./worker";

/**
 * The IMAP sync on a disposable MySQL (see lib/mail/testing/mysql-fixture.ts). The sync runs through the worker
 * identity with exactly its least-privilege grants; the admin client seeds and inspects rows, the web client stands in
 * for a member disconnecting. IMAP and the credential vault are in-memory fakes.
 */
const describeMysql = mailMysqlConfigured() ? describe.sequential : describe.skip;

const MAIL_TABLES = ["MailAttachment", "MailMessageBody", "MailMessage", "MailboxFolderState", "MailboxAccess", "Mailbox"];
const T0 = new Date("2026-12-03T08:00:00.000Z");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const DAY_MS = 86_400_000;
const ADDRESS = "alice@example.com";
const SECRET = "app-secret-alice";
const PORT_METHODS = new Set([
  "listFolders",
  "openReadOnly",
  "searchUidsSince",
  "fetchHeaders",
  "fetchMessageIds",
  "fetchSource",
  "fetchTextParts",
  "abort",
  "close",
]);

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

type FakeMessage = {
  uid: number;
  internalDate: Date;
  messageId: string | null;
  source: Buffer;
  sizeBytes: number;
  textParts?: MailImapTextParts;
};
type FakeFolder = { specialUse: string | null; uidValidity: bigint; messages: FakeMessage[] };

/** Raw message bytes with the usual headers; `messageId: null` leaves Message-ID out. */
function rawMail(input: { messageId: string | null; from: string; to: string; subject: string; body: string; date: Date }): Buffer {
  const headers = [
    ...(input.messageId === null ? [] : [`Message-ID: ${input.messageId}`]),
    `From: ${input.from}`,
    `To: ${input.to}`,
    `Subject: ${input.subject}`,
    `Date: ${input.date.toUTCString()}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
  ];
  return Buffer.from(`${headers.join("\r\n")}\r\n\r\n${input.body}\r\n`);
}

function mail(
  uid: number,
  daysAgo: number,
  input: Partial<{ messageId: string | null; from: string; to: string; subject: string; body: string; source: Buffer; sizeBytes: number; textParts: MailImapTextParts }> = {},
): FakeMessage {
  const internalDate = new Date(T0.getTime() - daysAgo * DAY_MS);
  const messageId = input.messageId === undefined ? `<m${uid}.${Math.round(daysAgo * 1000)}@example.com>` : input.messageId;
  const source =
    input.source ??
    rawMail({
      messageId,
      from: input.from ?? "Sender <sender@example.com>",
      to: input.to ?? ADDRESS,
      subject: input.subject ?? `message ${uid}`,
      body: input.body ?? `body of message ${uid}`,
      date: internalDate,
    });
  return { uid, internalDate, messageId, source, sizeBytes: input.sizeBytes ?? source.length, textParts: input.textParts };
}

/**
 * An in-memory IMAP account. Like a real server, `n:*` returns the last message when nothing is newer, and SEARCH SINCE
 * compares whole days, so a message earlier on the cutoff day is still returned.
 */
class FakeImap {
  folders = new Map<string, FakeFolder>();
  calls: string[] = [];
  passwords: string[] = [];
  strayAccess: string[] = [];
  connectResults: Array<MailImapErrorCode | null> = [];
  signals: Array<AbortSignal | undefined> = [];
  onConnect: (() => Promise<void>) | null = null;
  onOpen: ((path: string) => Promise<void>) | null = null;
  beforeFetch: ((uid: number) => Promise<void>) | null = null;
  fetchFailure: ((uid: number) => Error | null) | null = null;

  folder(path: string, specialUse: string | null = null, uidValidity = 1n): FakeMessage[] {
    const folder = { specialUse, uidValidity, messages: [] as FakeMessage[] };
    this.folders.set(path, folder);
    return folder.messages;
  }

  fetched(): number[] {
    return this.calls.filter((call) => call.startsWith("fetch")).map((call) => Number(call.split(":")[1]));
  }

  connector: MailImapConnector = async ({ password, signal }) => {
    this.calls.push("connect");
    this.passwords.push(password);
    this.signals.push(signal);
    await this.onConnect?.();
    const failure = this.connectResults.shift();
    if (failure) throw new MailImapError(failure);

    let open: FakeFolder | null = null;
    const opened = () => {
      if (!open) throw new Error("no folder open");
      return open;
    };
    const find = (uid: number) => {
      const message = opened().messages.find((candidate) => candidate.uid === uid);
      if (!message) throw new MailImapError("protocol_error");
      return message;
    };
    // Like imapflow's close(): an aborted session rejects the command in flight and every later one.
    let aborted = false;
    let rejectInFlight!: (error: Error) => void;
    const abortedSignal = new Promise<never>((_resolve, reject) => (rejectInFlight = reject));
    abortedSignal.catch(() => {});
    const live = () => {
      if (aborted) throw new MailImapError("unreachable");
    };
    const select = (range: { fromUid: number } | { uids: readonly number[] }) => {
      live();
      const messages = [...opened().messages].sort((a, b) => a.uid - b.uid);
      if (!("fromUid" in range)) return messages.filter((m) => range.uids.includes(m.uid));
      const selected = messages.filter((m) => m.uid >= range.fromUid);
      return selected.length === 0 && messages.length > 0 ? [messages[messages.length - 1]!] : selected;
    };
    const fetchStep = async (uid: number) => {
      live();
      await Promise.race([this.beforeFetch?.(uid), abortedSignal]);
      const failure = this.fetchFailure?.(uid);
      if (failure) throw failure;
    };
    const session: MailImapSession = {
      listFolders: async () => {
        this.calls.push("listFolders");
        live();
        return [...this.folders].map(([path, folder]) => ({ path, specialUse: folder.specialUse }));
      },
      openReadOnly: async (path) => {
        this.calls.push(`openReadOnly:${path}`);
        live();
        await this.onOpen?.(path);
        const folder = this.folders.get(path);
        if (!folder) throw new MailImapError("protocol_error");
        open = folder;
        return { uidValidity: folder.uidValidity, uidNext: Math.max(0, ...folder.messages.map((m) => m.uid)) + 1 };
      },
      searchUidsSince: async (since) => {
        this.calls.push("searchUidsSince");
        live();
        const day = Date.UTC(since.getUTCFullYear(), since.getUTCMonth(), since.getUTCDate());
        return opened().messages.filter((m) => m.internalDate.getTime() >= day).map((m) => m.uid).sort((a, b) => a - b);
      },
      fetchHeaders: (range) => {
        this.calls.push(`headers:${"fromUid" in range ? `${range.fromUid}:*` : range.uids.length}`);
        const selected = select(range);
        return (async function* () {
          for (const m of selected) yield { uid: m.uid, sizeBytes: m.sizeBytes, internalDate: m.internalDate };
        })();
      },
      // The Message-ID as the server reads it from the header, which a test can set apart from the source's.
      fetchMessageIds: (range) => {
        this.calls.push(`messageIds:${"fromUid" in range ? `${range.fromUid}:*` : range.uids.join(",")}`);
        const selected = select(range);
        return (async function* () {
          for (const m of selected) yield { uid: m.uid, rfcMessageId: m.messageId };
        })();
      },
      fetchSource: async (uid, maxBytes) => {
        this.calls.push(`fetchSource:${uid}:${maxBytes}`);
        await fetchStep(uid);
        const message = find(uid);
        return { source: message.source.subarray(0, maxBytes), truncated: message.source.length > maxBytes };
      },
      fetchTextParts: async (uid, maxBytes) => {
        this.calls.push(`fetchTextParts:${uid}:${maxBytes}`);
        await fetchStep(uid);
        const message = find(uid);
        if (!message.textParts) throw new Error("test message has no text parts");
        return message.textParts;
      },
      abort: () => {
        this.calls.push("abort");
        aborted = true;
        rejectInFlight(new MailImapError("unreachable"));
      },
      close: async () => {
        this.calls.push("close");
      },
    };
    // Any member beyond the read-only port (a flag, move or delete call) is recorded and fails the read-only test.
    return new Proxy(session, {
      get: (target, property, receiver) => {
        if (typeof property === "string" && property !== "then" && !PORT_METHODS.has(property)) this.strayAccess.push(property);
        return Reflect.get(target, property, receiver);
      },
    });
  };
}

/**
 * A loopback IMAP server for imapflow's real client, holding one inbox the test can add to and an empty sent folder.
 * UID FETCH answers exactly the items asked for, partial fetches included, so a request for an item carrying the
 * sender's text gets that text in full. `bodyStructure: null` leaves the structure out of the answer; `partAnswer` is
 * sent as is for a body part, in place of its bytes.
 */
type LoopbackMessage = { uid: number; source: string; internalDate: string; bodyStructure?: string | null; partAnswer?: string };

async function startLoopbackMailbox(inbox: LoopbackMessage[]): Promise<{ port: number; commands: string[]; close: () => Promise<void> }> {
  const commands: string[] = [];
  const sockets = new Set<net.Socket>();
  const literal = (text: string) => `{${text.length}}\r\n${text}`;
  const headerOf = (source: string) => source.slice(0, source.indexOf("\r\n\r\n") + 4);
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    const send = (text: string) => socket.write(`${text}\r\n`, "latin1");
    send("* OK [CAPABILITY IMAP4rev1] ready");
    let open: LoopbackMessage[] = [];
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("latin1");
      for (let end = buffer.indexOf("\r\n"); end >= 0; end = buffer.indexOf("\r\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const [tag, ...rest] = line.split(" ");
        const command = rest.join(" ");
        commands.push(command.startsWith("LOGIN") ? "LOGIN" : command);
        if (command.startsWith("CAPABILITY")) send("* CAPABILITY IMAP4rev1");
        else if (command === 'LIST "" ""') send('* LIST (\\Noselect) "/" ""');
        else if (command.startsWith("LIST")) {
          send('* LIST (\\HasNoChildren) "/" INBOX');
          send('* LIST (\\HasNoChildren \\Sent) "/" Sent');
        } else if (command.startsWith("EXAMINE")) {
          open = command.includes("INBOX") ? inbox : [];
          send(`* ${open.length} EXISTS`);
          send("* OK [UIDVALIDITY 5] ok");
          send(`* OK [UIDNEXT ${Math.max(0, ...open.map((m) => m.uid)) + 1}] ok`);
        } else if (command.startsWith("UID SEARCH")) send(`* SEARCH ${open.map((m) => m.uid).join(" ")}`.trimEnd());
        else if (command.startsWith("UID FETCH")) {
          const [, , set = "", ...asked] = command.split(" ");
          const items = asked.join(" ");
          const from = set.endsWith(":*") ? Number(set.slice(0, -2)) : null;
          let selected = from === null ? open.filter((m) => set.split(",").includes(String(m.uid))) : open.filter((m) => m.uid >= from);
          if (from !== null && selected.length === 0 && open.length > 0) selected = [open[open.length - 1]!];
          for (const m of selected) {
            const answer = [`UID ${m.uid}`];
            if (items.includes("RFC822.SIZE")) answer.push(`RFC822.SIZE ${m.source.length}`);
            if (items.includes("INTERNALDATE")) answer.push(`INTERNALDATE "${m.internalDate}"`);
            if (items.includes("ENVELOPE")) {
              const subject = /^Subject: (.*)$/mu.exec(headerOf(m.source))?.[1] ?? "";
              answer.push(`ENVELOPE ("${m.internalDate}" ${literal(subject)} NIL NIL NIL NIL NIL NIL NIL NIL)`);
            }
            if (items.includes("BODYSTRUCTURE") && m.bodyStructure !== null) {
              answer.push(`BODYSTRUCTURE ${m.bodyStructure ?? '("TEXT" "PLAIN" ("CHARSET" "utf-8") NIL NIL "7BIT" 1 1)'}`);
            }
            for (const [, section = "", max = "0"] of items.matchAll(/BODY\.PEEK\[([^\]]*)\]<0\.(\d+)>/gu)) {
              const header = headerOf(m.source);
              const part = section !== "" && section !== "HEADER";
              const data = section === "" ? m.source : section === "HEADER" ? header : m.source.slice(header.length);
              answer.push(`BODY[${section}]<0> ${part && m.partAnswer !== undefined ? m.partAnswer : literal(data.slice(0, Number(max)))}`);
            }
            send(`* ${open.indexOf(m) + 1} FETCH (${answer.join(" ")})`);
          }
        } else if (command.startsWith("LOGOUT")) {
          send("* BYE bye");
          send(`${tag} OK done`);
          socket.end();
          continue;
        }
        send(`${tag} OK done`);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    commands,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

const vaultState = {
  secrets: new Map<string, string>(),
  mode: "ok" as "ok" | "missing" | "throws",
  /** Runs before open answers; a promise that never settles is a vault that never answers. */
  beforeOpen: null as (() => Promise<void>) | null,
  destroyed: [] as string[],
  destroyFails: false,
  destroyRequired: true,
};
const fakeVault: MailCredentialVault = {
  async seal() {
    throw new Error("the worker never seals");
  },
  async open(ref) {
    await vaultState.beforeOpen?.();
    // A plain Error: an implementation outside Core need not use Core's error class.
    if (vaultState.mode === "throws") throw new Error("secret store endpoint unreachable");
    if (vaultState.mode === "missing") return null;
    return vaultState.secrets.get(ref) ?? null;
  },
  async destroy(ref) {
    vaultState.destroyed.push(ref);
    if (vaultState.destroyFails) throw new Error("secret store refused the delete");
  },
  get destroyRequired() {
    return vaultState.destroyRequired;
  },
};

describeMysql("member mail IMAP sync on MySQL", () => {
  let clients: MailTestClients | undefined;
  let admin: PrismaClient;
  let mailAdmin: PrismaClient;
  let tables: MailTestClients["tables"];
  let web: PrismaClient;
  let worker: PrismaClient;
  let workspaceId: string;
  const users = { alice: "", bob: "" };
  let imap: FakeImap;
  let clock: Date;

  const deps = (overrides: Partial<MailSyncDeps> = {}): MailSyncDeps => ({
    db: worker,
    now: () => new Date(clock.getTime()),
    connectImap: imap.connector,
    vault: fakeVault,
    config: CONFIG,
    workerId: "worker-a",
    ...overrides,
  });

  async function seedMailbox(data: Partial<{ status: string; credentialRef: string | null; retiredCredentialRef: string | null; authFailureCount: number }> = {}) {
    const { id } = await mailAdmin.mailbox.create({
      data: {
        workspaceId,
        kind: "PERSONAL",
        address: ADDRESS,
        ownerUserId: users.alice,
        status: "ACTIVE",
        credentialRef: "ref-alice",
        consentVersion: "v1",
        consentAt: T0,
        consentByUserId: users.alice,
        ...data,
      },
      select: { id: true },
    });
    return id;
  }

  const mailboxRow = (id: string) => mailAdmin.mailbox.findUniqueOrThrow({ where: { id } });
  const messages = (mailboxId: string, folderRole?: string) =>
    mailAdmin.mailMessage.findMany({ where: { mailboxId, ...(folderRole ? { folderRole } : {}) }, orderBy: [{ folderRole: "asc" }, { uid: "asc" }] });
  const folderState = (mailboxId: string, folderRole: "INBOX" | "SENT") =>
    mailAdmin.mailboxFolderState.findUnique({ where: { mailboxId_folderRole: { mailboxId, folderRole } } });
  const autoDisconnectAudits = async () =>
    (
      await admin.auditLog.findMany({
        where: { workspaceId, actionType: "MAILBOX_AUTO_DISCONNECTED" },
        select: { userId: true, actorType: true, targetType: true, targetId: true, summary: true, payload: true },
        orderBy: { createdAt: "asc" },
      })
    ).map(({ payload, ...row }) => ({ ...row, payload: JSON.parse(payload ?? "null") as unknown }));
  // The entire summary and payload are closed. The mailbox key is opaque
  // and can contain the same characters as a person's name.
  const autoDisconnectAudit = (mailboxId: string) => ({
    userId: null,
    actorType: "SYSTEM",
    targetType: "Mailbox",
    targetId: mailboxId,
    summary: "A personal mailbox was disconnected because its owner is no longer an active member.",
    payload: { mailboxId, reason: "owner_departed" },
  });

  beforeAll(async () => {
    ({ admin, web, worker, mailAdmin, tables } = clients = mailTestClients());
    const suffix = Date.now().toString(36);
    ({ id: workspaceId } = await admin.workspace.create({ data: { name: "Mail sync fixture", slug: `mail-sync-${suffix}` } }));
    for (const name of Object.keys(users) as Array<keyof typeof users>) {
      ({ id: users[name] } = await admin.user.create({ data: { email: `${name}-${suffix}@example.com`, name } }));
      await admin.membership.create({ data: { workspaceId, userId: users[name], role: "MEMBER" } });
    }
  });

  beforeEach(async () => {
    imap = new FakeImap();
    clock = T0;
    vaultState.secrets = new Map([["ref-alice", SECRET]]);
    vaultState.mode = "ok";
    vaultState.beforeOpen = null;
    vaultState.destroyed = [];
    vaultState.destroyFails = false;
    vaultState.destroyRequired = true;
    for (const table of MAIL_TABLES) await mailAdmin.$executeRawUnsafe(`DELETE FROM \`${table}\``);
    await admin.membership.updateMany({ where: { workspaceId }, data: { status: "ACTIVE" } });
    await admin.auditLog.deleteMany({ where: { workspaceId } });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    // No pass may reach past the read-only port.
    expect(imap.strayAccess).toEqual([]);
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

  it("new messages advance the watermark and a pass with nothing new inserts nothing", async () => {
    const mailboxId = await seedMailbox();
    const inbox = imap.folder("INBOX");
    inbox.push(mail(1, 3), mail(2, 2), mail(3, 1));
    imap.folder("Sent Messages", "\\Sent").push(mail(1, 2, { from: ADDRESS, to: "bob@example.com" }));

    expect(await syncMailboxOnce(deps(), mailboxId)).toEqual({ outcome: "synced", inserted: 4, placeholders: 0, duplicates: 0 });
    // The connector got the vault's secret and the deployment's host, never anything the member typed.
    expect(imap.passwords).toEqual([SECRET]);

    inbox.push(mail(4, 0.5), mail(5, 0.25));
    expect(await syncMailboxOnce(deps(), mailboxId)).toMatchObject({ outcome: "synced", inserted: 2 });
    expect(await folderState(mailboxId, "INBOX")).toMatchObject({ uidValidity: 1n, lastUid: 5n });

    imap.calls = [];
    // The server answers 6:* with message 5; it is below the watermark and is dropped without a fetch.
    expect(await syncMailboxOnce(deps(), mailboxId)).toEqual({ outcome: "synced", inserted: 0, placeholders: 0, duplicates: 0 });
    expect(imap.calls).toContain("headers:6:*");
    expect(imap.fetched()).toEqual([]);
    expect((await messages(mailboxId, "INBOX")).map((row) => row.uid)).toEqual([1n, 2n, 3n, 4n, 5n]);
    // Releasing the lease is stamped with the pass's clock like every other write.
    expect(await mailboxRow(mailboxId)).toMatchObject({ lastSyncAt: T0, lastSyncErrorCode: null, leaseOwner: null, leaseToken: null, leaseExpiresAt: null, updatedAt: T0 });
  });

  it("a crash in the middle of a batch leaves no gap and no duplicate on the next pass", async () => {
    const mailboxId = await seedMailbox();
    imap.folder("INBOX").push(...[1, 2, 3, 4, 5].map((uid) => mail(uid, 10 - uid)));
    imap.folder("Sent", "\\Sent");
    // Back-fill runs newest first: 5 and 4 commit, then the process dies while fetching 3.
    imap.fetchFailure = (uid) => (uid === 3 ? new Error("simulated crash") : null);

    await expect(syncMailboxOnce(deps(), mailboxId)).rejects.toThrow("simulated crash");
    expect((await messages(mailboxId)).map((row) => row.uid)).toEqual([4n, 5n]);
    expect(await folderState(mailboxId, "INBOX")).toMatchObject({ backfillCursorUid: 4n });

    // A crashed process leaves its lease behind; another worker takes over once it has expired.
    await mailAdmin.mailbox.update({ where: { id: mailboxId }, data: { leaseOwner: "worker-a", leaseExpiresAt: new Date(T0.getTime() + 1000) } });
    imap.fetchFailure = null;
    clock = new Date(T0.getTime() + MAIL_SYNC_LEASE_SECONDS * 1000 + 1000);
    expect(await syncMailboxOnce(deps({ workerId: "worker-b" }), mailboxId)).toMatchObject({ outcome: "synced", inserted: 3, duplicates: 0 });
    expect((await messages(mailboxId)).map((row) => row.uid)).toEqual([1n, 2n, 3n, 4n, 5n]);
    expect(await syncMailboxOnce(deps({ workerId: "worker-b" }), mailboxId)).toMatchObject({ inserted: 0 });
    expect(await messages(mailboxId)).toHaveLength(5);
  });

  it("after a UIDVALIDITY change, stored messages are skipped by Message-ID and only new ones are fetched", async () => {
    const mailboxId = await seedMailbox();
    const inbox = imap.folder("INBOX", null, 7n);
    inbox.push(mail(1, 3), mail(2, 2), mail(3, 1));
    imap.folder("Sent", "\\Sent");
    await syncMailboxOnce(deps(), mailboxId);
    const before = await messages(mailboxId, "INBOX");

    // The server renumbers the folder: the same three messages come back as 11–13, and 14 is new.
    const renumbered = inbox.map((message) => ({ ...message, uid: message.uid + 10 }));
    imap.folders.set("INBOX", { specialUse: null, uidValidity: 8n, messages: [...renumbered, mail(14, 0.5)] });
    imap.calls = [];

    expect(await syncMailboxOnce(deps(), mailboxId)).toMatchObject({ outcome: "synced", inserted: 1, duplicates: 3 });
    expect(imap.fetched()).toEqual([14]);
    // Message by message within the back-fill, never a read of the whole folder.
    expect(imap.calls.filter((call) => call.startsWith("messageIds:"))).toEqual(["messageIds:14", "messageIds:13", "messageIds:12", "messageIds:11"]);
    const after = await messages(mailboxId, "INBOX");
    // Stored rows stay as they were, under their old UIDs; nothing is stored twice.
    expect(after.map((row) => [row.uidValidity, row.uid])).toEqual([[7n, 1n], [7n, 2n], [7n, 3n], [8n, 14n]]);
    expect(after.slice(0, 3).map((row) => row.id)).toEqual(before.map((row) => row.id));
    expect(await folderState(mailboxId, "INBOX")).toMatchObject({ uidValidity: 8n, lastUid: 14n, backfillDone: true });
  });

  it("the back-fill after a UIDVALIDITY change keeps its progress across a pass cut off at the deadline", { timeout: 15_000 }, async () => {
    const mailboxId = await seedMailbox();
    const inbox = imap.folder("INBOX", null, 7n);
    inbox.push(mail(1, 3), mail(2, 2), mail(3, 1));
    imap.folder("Sent", "\\Sent");
    await syncMailboxOnce(deps(), mailboxId);

    // Renumbered as 12–14, with an older message 11 not stored yet. Back-fill skips 14, 13 and 12, then hangs on 11.
    const renumbered = inbox.map((message) => ({ ...message, uid: message.uid + 11 }));
    imap.folders.set("INBOX", { specialUse: null, uidValidity: 8n, messages: [mail(11, 4), ...renumbered] });
    imap.beforeFetch = async (uid) => {
      if (uid !== 11) return;
      clock = new Date(T0.getTime() + MAIL_SYNC_PASS_DEADLINE_SECONDS * 1000);
      await new Promise<never>(() => {});
    };
    expect(await syncMailboxOnce(deps(), mailboxId)).toMatchObject({ outcome: "timeout", inserted: 0, duplicates: 3 });
    expect(await folderState(mailboxId, "INBOX")).toMatchObject({ uidValidity: 8n, backfillCursorUid: 12n, backfillDone: false });

    imap.beforeFetch = null;
    imap.calls = [];
    clock = new Date(T0.getTime() + MAIL_SYNC_LEASE_SECONDS * 1000);
    expect(await syncMailboxOnce(deps(), mailboxId)).toEqual({ outcome: "synced", inserted: 1, placeholders: 0, duplicates: 0 });
    // Picked up below the cursor: the messages skipped before are not looked at again.
    expect(imap.calls.filter((call) => call.startsWith("messageIds:"))).toEqual(["messageIds:11"]);
    expect((await messages(mailboxId, "INBOX")).map((row) => [row.uidValidity, row.uid])).toEqual([[7n, 1n], [7n, 2n], [7n, 3n], [8n, 11n]]);
  });

  it("an unparseable message becomes a placeholder and does not block the next one", async () => {
    const mailboxId = await seedMailbox();
    imap.folder("INBOX").push(mail(1, 2), mail(2, 1, { source: Buffer.from("not a mail message at all") }), mail(3, 0.5));
    imap.folder("Sent", "\\Sent");

    expect(await syncMailboxOnce(deps(), mailboxId)).toEqual({ outcome: "synced", inserted: 2, placeholders: 1, duplicates: 0 });
    const rows = await messages(mailboxId, "INBOX");
    expect(rows.map((row) => [row.uid, row.bodyState])).toEqual([[1n, "STORED"], [2n, "PARSE_FAILED"], [3n, "STORED"]]);
    const placeholder = rows[1]!;
    expect(placeholder).toMatchObject({ subject: "", fromAddress: null, toJson: "[]", ccJson: "[]", direction: "INBOUND" });
    expect(placeholder.rfcMessageIdHash).toBe(hashRfcMessageId(imap.folders.get("INBOX")!.messages[1]!.messageId!));
    expect(await mailAdmin.mailMessageBody.findUnique({ where: { messageId: placeholder.id } })).toBeNull();
    expect(await folderState(mailboxId, "INBOX")).toMatchObject({ backfillCursorUid: 1n });
  });

  it("messages a sender can shape against the parser or the database are stored, and the folder moves past them", async () => {
    const mailboxId = await seedMailbox();
    const inbox = imap.folder("INBOX");
    imap.folder("Sent", "\\Sent");
    await syncMailboxOnce(deps(), mailboxId);
    const raw = (uid: number, headers: string[]) =>
      Buffer.from([`Message-ID: <shaped.${uid}@example.com>`, "From: sender@example.com", `To: ${ADDRESS}`, ...headers, "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=utf-8", "", `body ${uid}`, ""].join("\r\n"));
    const shaped = (uid: number, headers: string[]) => mail(uid, 0.5, { messageId: `<shaped.${uid}@example.com>`, source: raw(uid, headers) });
    inbox.push(
      // A Date header in the year 10000.
      shaped(1, ["Subject: far future", "Date: Fri, 01 Jan 10000 00:00:00 +0000"]),
      // About 1.1 MiB of To addresses: over the parser's header limit, under the whole-message fetch limit.
      shaped(2, ["Subject: many recipients", `Cc: ${Array.from({ length: 56_000 }, (_unused, n) => `r${n}@example.com`).join(",\r\n ")}`]),
      // A UTF-16 encoded word holding a lone surrogate.
      shaped(3, ["Subject: =?UTF-16BE?B?2AAAQQ==?="]),
      mail(4, 0.25),
    );

    expect(await syncMailboxOnce(deps(), mailboxId)).toEqual({ outcome: "synced", inserted: 3, placeholders: 1, duplicates: 0 });
    const rows = await messages(mailboxId, "INBOX");
    expect(rows.map((row) => [row.uid, row.bodyState])).toEqual([[1n, "STORED"], [2n, "PARSE_FAILED"], [3n, "STORED"], [4n, "STORED"]]);
    expect(rows[0]).toMatchObject({ subject: "far future", sentAt: null });
    expect(rows[2]).toMatchObject({ subject: "\uFFFDA" });
    expect(await folderState(mailboxId, "INBOX")).toMatchObject({ lastUid: 4n });
    expect(await mailboxRow(mailboxId)).toMatchObject({ lastSyncErrorCode: null, leaseToken: null });
  });

  it("a server date the database cannot hold is a protocol error, recorded before anything is fetched", async () => {
    const mailboxId = await seedMailbox();
    const inbox = imap.folder("INBOX");
    imap.folder("Sent", "\\Sent");
    await syncMailboxOnce(deps(), mailboxId);
    inbox.push({ ...mail(1, 0.5), internalDate: new Date(Date.UTC(10000, 0, 1)) });
    imap.calls = [];

    expect(await syncMailboxOnce(deps(), mailboxId)).toMatchObject({ outcome: "protocol_error", inserted: 0, placeholders: 0 });
    expect(imap.fetched()).toEqual([]);
    expect(await messages(mailboxId)).toEqual([]);
    expect(await mailboxRow(mailboxId)).toMatchObject({ lastSyncErrorCode: "protocol_error", leaseToken: null });
  });

  /** Fails the message insert inside the store transaction while `fails` says so; everything else goes to the database. */
  const failingInsert = (fails: (data: { uid: bigint; bodyState: string }) => boolean, failure: () => Error = () => new Error("lock wait timeout storing the message")) =>
    new Proxy(worker, {
      get(target, property) {
        if (property === "$transaction") {
          return (work: (tx: unknown) => Promise<unknown>) =>
            target.$transaction(async (tx) =>
              work(
                new Proxy(tx, {
                  get(inner, key) {
                    if (key === "$executeRaw") {
                      return async (strings: TemplateStringsArray, ...values: unknown[]) => {
                        const query = Prisma.sql(strings, ...values);
                        if (query.sql.includes(`INSERT INTO ${tables.MailMessage.sql}`)) {
                          // The message row as the statement writes it, column by column.
                          const columns = /\(([^)]*)\)\s*VALUES/u.exec(query.sql)![1].split(",").map((column) => column.trim());
                          const row = Object.fromEntries(columns.map((column, index) => [column, query.values[index]]));
                          if (fails({ uid: row.uid as bigint, bodyState: row.bodyState as string })) throw failure();
                        }
                        return inner.$executeRaw(strings, ...values);
                      };
                    }
                    const value = Reflect.get(inner, key, inner) as unknown;
                    return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(inner) : value;
                  },
                }),
              ),
            );
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });

  it("a message the database refuses is stored as a placeholder and the folder moves past it", async () => {
    const mailboxId = await seedMailbox();
    const inbox = imap.folder("INBOX");
    imap.folder("Sent", "\\Sent");
    await syncMailboxOnce(deps(), mailboxId);
    inbox.push(mail(1, 0.5), mail(2, 0.25));

    const db = failingInsert((data) => data.uid === 1n && data.bodyState === "STORED");
    expect(await syncMailboxOnce(deps({ db }), mailboxId)).toEqual({ outcome: "synced", inserted: 1, placeholders: 1, duplicates: 0 });
    expect((await messages(mailboxId, "INBOX")).map((row) => [row.uid, row.bodyState])).toEqual([[1n, "PARSE_FAILED"], [2n, "STORED"]]);
    expect(await folderState(mailboxId, "INBOX")).toMatchObject({ lastUid: 2n });
    expect(await mailboxRow(mailboxId)).toMatchObject({ lastSyncErrorCode: null });
  });

  it("a message whose placeholder cannot be stored either stops the pass with store_failed and is tried again", async () => {
    const lines: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(" "));
      });
    }
    const mailboxId = await seedMailbox();
    const inbox = imap.folder("INBOX");
    imap.folder("Sent", "\\Sent");
    await syncMailboxOnce(deps(), mailboxId);
    inbox.push(mail(1, 0.5), mail(2, 0.25));
    imap.calls = [];

    expect(await syncMailboxOnce(deps({ db: failingInsert((data) => data.uid === 1n) }), mailboxId)).toEqual({
      outcome: "store_failed",
      inserted: 0,
      placeholders: 0,
      duplicates: 0,
    });
    expect(await messages(mailboxId)).toEqual([]);
    expect(await folderState(mailboxId, "INBOX")).toMatchObject({ lastUid: 0n });
    expect(await mailboxRow(mailboxId)).toMatchObject({ lastSyncErrorCode: "store_failed", leaseToken: null });
    // The pass stopped at the message: the next one was not fetched, nor the sent folder opened.
    expect(imap.fetched()).toEqual([1]);
    expect(imap.calls).not.toContain("openReadOnly:Sent");
    expect(lines.join("\n")).not.toMatch(/lock wait|example\.com|message 1/u);

    clock = new Date(T0.getTime() + 600_000);
    expect(await syncMailboxOnce(deps(), mailboxId)).toMatchObject({ outcome: "synced", inserted: 2 });
    expect(await mailboxRow(mailboxId)).toMatchObject({ lastSyncErrorCode: null });
  });

  it("a database that cannot take the write just now stops the pass with store_failed, without a placeholder", async () => {
    const mailboxId = await seedMailbox();
    const inbox = imap.folder("INBOX");
    imap.folder("Sent", "\\Sent");
    await syncMailboxOnce(deps(), mailboxId);
    inbox.push(mail(1, 0.5), mail(2, 0.25));

    const clientVersion = Prisma.prismaVersion.client;
    const known = (code: string, meta?: Record<string, unknown>) => () => new Prisma.PrismaClientKnownRequestError("database error", { code, clientVersion, meta });
    const transient = [
      // A write conflict or deadlock, no pooled connection in time, a transaction that could not start or ran out of
      // time, connection errors.
      ...["P2034", "P2024", "P2028", "P1001", "P1017"].map((code) => known(code)),
      // A raw statement's lock wait timeout and deadlock, as MySQL reports them.
      known("P2010", { code: "1205" }),
      known("P2010", { code: "1213" }),
      () => new Prisma.PrismaClientInitializationError("cannot reach the database", clientVersion, "P1001"),
    ];
    for (const failure of transient) {
      // Only the message itself fails: the placeholder would go in, and must not.
      expect(await syncMailboxOnce(deps({ db: failingInsert((data) => data.uid === 1n && data.bodyState === "STORED", failure) }), mailboxId)).toEqual({
        outcome: "store_failed",
        inserted: 0,
        placeholders: 0,
        duplicates: 0,
      });
      expect(await messages(mailboxId)).toEqual([]);
      expect(await folderState(mailboxId, "INBOX")).toMatchObject({ lastUid: 0n });
      expect(await mailboxRow(mailboxId)).toMatchObject({ lastSyncErrorCode: "store_failed" });
    }

    // A grant, database or table the deployment has not set up is no fault of the message: no placeholder either.
    for (const misconfigured of ["1142", "1146", "1044"].map((code) => known("P2010", { code }))) {
      expect(await syncMailboxOnce(deps({ db: failingInsert((data) => data.uid === 1n && data.bodyState === "STORED", misconfigured) }), mailboxId)).toEqual({
        outcome: "store_failed",
        inserted: 0,
        placeholders: 0,
        duplicates: 0,
      });
      expect(await messages(mailboxId)).toEqual([]);
      expect(await folderState(mailboxId, "INBOX")).toMatchObject({ lastUid: 0n });
    }

    // Any other error, a raw statement's other MySQL errors included, still stores the placeholder.
    for (const other of [known("P2000"), known("P2010", { code: "3819" })]) {
      expect(await syncMailboxOnce(deps({ db: failingInsert((data) => data.uid === 1n && data.bodyState === "STORED", other) }), mailboxId)).toMatchObject({
        outcome: "synced",
        placeholders: 1,
      });
      await mailAdmin.mailMessage.deleteMany({ where: { mailboxId } });
      await mailAdmin.mailboxFolderState.updateMany({ where: { mailboxId, folderRole: "INBOX" }, data: { lastUid: 0n } });
    }
    // Once the database is back, the next pass stores the message.
    expect(await syncMailboxOnce(deps(), mailboxId)).toEqual({ outcome: "synced", inserted: 2, placeholders: 0, duplicates: 0 });
  });

  it("a worker that lost one table's grant stores nothing, not even a placeholder, until the grant is back", async () => {
    const mailboxId = await seedMailbox();
    const inbox = imap.folder("INBOX");
    imap.folder("Sent", "\\Sent");
    await syncMailboxOnce(deps(), mailboxId);
    inbox.push(mail(1, 0.5));
    const [{ account }] = await worker.$queryRaw<Array<{ account: string }>>`SELECT CURRENT_USER() AS account`;
    const [user, host] = account.split("@");
    const grantee = `'${user}'@'${host}'`;

    // The message's header row could go in; its body cannot. A partial grant is the deployment's to fix, not the
    // message's fault, so the message must not be stored as a placeholder for good.
    await mailAdmin.$executeRawUnsafe(`REVOKE INSERT ON ${tables.MailMessageBody.sql} FROM ${grantee}`);
    try {
      expect(await syncMailboxOnce(deps(), mailboxId)).toEqual({ outcome: "store_failed", inserted: 0, placeholders: 0, duplicates: 0 });
    } finally {
      await mailAdmin.$executeRawUnsafe(`GRANT INSERT ON ${tables.MailMessageBody.sql} TO ${grantee}`);
    }
    expect(await messages(mailboxId)).toEqual([]);
    expect(await folderState(mailboxId, "INBOX")).toMatchObject({ lastUid: 0n });
    expect(await mailboxRow(mailboxId)).toMatchObject({ lastSyncErrorCode: "store_failed" });

    clock = new Date(T0.getTime() + 600_000);
    expect(await syncMailboxOnce(deps(), mailboxId)).toEqual({ outcome: "synced", inserted: 1, placeholders: 0, duplicates: 0 });
    expect((await messages(mailboxId)).map((row) => [row.uid, row.bodyState])).toEqual([[1n, "STORED"]]);
  });

  it("a real lock wait on the folder's watermark stops the pass with store_failed; the next pass stores the message", { timeout: 20_000 }, async () => {
    const mailboxId = await seedMailbox();
    const inbox = imap.folder("INBOX");
    imap.folder("Sent", "\\Sent");
    await syncMailboxOnce(deps(), mailboxId);
    inbox.push(mail(1, 0.5));

    // One pooled connection whose lock wait gives up after a second.
    const url = new URL(process.env.MAIL_WORKER_DATABASE_URL!);
    url.searchParams.set("connection_limit", "1");
    const db = createMailWorkerDatabase(url.toString());
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    // Another connection holds the watermark row until the pass's first transaction has failed.
    const holding = mailAdmin.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM MailboxFolderState WHERE mailboxId = ${mailboxId} AND folderRole = 'INBOX' FOR UPDATE`;
        locked();
        await released;
      },
      { timeout: 15_000 },
    );
    try {
      await db.$executeRawUnsafe("SET SESSION innodb_lock_wait_timeout = 1");
      await lockTaken;
      // The row is free again before the pass sees the failure, so a second write (a placeholder, say) would go in.
      const releasingOnFailure = new Proxy(db, {
        get(target, property) {
          if (property === "$transaction") {
            return (...args: Parameters<PrismaClient["$transaction"]>) =>
              (target.$transaction as (...inner: typeof args) => Promise<unknown>)(...args).catch(async (error: unknown) => {
                release();
                await holding;
                throw error;
              });
          }
          const value = Reflect.get(target, property, target) as unknown;
          return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      });
      expect(await syncMailboxOnce(deps({ db: releasingOnFailure }), mailboxId)).toEqual({ outcome: "store_failed", inserted: 0, placeholders: 0, duplicates: 0 });
      // The pool kept its one connection, so the wait above gave up after the session's one second.
      expect(await db.$queryRawUnsafe<Array<{ timeout: bigint | number }>>("SELECT @@innodb_lock_wait_timeout AS timeout")).toEqual([{ timeout: 1n }]);
    } finally {
      release();
      await holding;
      await db.$disconnect();
    }
    expect(await messages(mailboxId)).toEqual([]);
    expect(await folderState(mailboxId, "INBOX")).toMatchObject({ lastUid: 0n });
    expect(await mailboxRow(mailboxId)).toMatchObject({ lastSyncErrorCode: "store_failed" });

    expect(await syncMailboxOnce(deps(), mailboxId)).toEqual({ outcome: "synced", inserted: 1, placeholders: 0, duplicates: 0 });
    expect((await messages(mailboxId)).map((row) => row.bodyState)).toEqual(["STORED"]);
  });

  it("a pass that finds too many messages unreadable stops as protocol_error, keeping their placeholders and the watermark", async () => {
    const mailboxId = await seedMailbox();
    const inbox = imap.folder("INBOX");
    imap.folder("Sent", "\\Sent");
    await syncMailboxOnce(deps(), mailboxId);
    const count = MAIL_SYNC_MAX_UNREADABLE_PER_PASS + 5;
    inbox.push(...Array.from({ length: count }, (_, index) => mail(index + 1, 1 - index / 100)));
    // A server that answers every fetch with OK and no data.
    imap.fetchFailure = () => new MailImapMessageUnreadable();
    imap.calls = [];

    expect(await syncMailboxOnce(deps(), mailboxId)).toEqual({
      outcome: "protocol_error",
      inserted: 0,
      placeholders: MAIL_SYNC_MAX_UNREADABLE_PER_PASS,
      duplicates: 0,
    });
    expect(Math.max(...imap.fetched())).toBe(MAIL_SYNC_MAX_UNREADABLE_PER_PASS);
    expect(await messages(mailboxId, "INBOX")).toHaveLength(MAIL_SYNC_MAX_UNREADABLE_PER_PASS);
    expect(await folderState(mailboxId, "INBOX")).toMatchObject({ lastUid: BigInt(MAIL_SYNC_MAX_UNREADABLE_PER_PASS) });
    expect(await mailboxRow(mailboxId)).toMatchObject({ lastSyncErrorCode: "protocol_error" });
    expect(imap.calls).not.toContain("openReadOnly:Sent");

    // Once the server answers again, the next pass goes on after the last placeholder.
    imap.fetchFailure = null;
    expect(await syncMailboxOnce(deps(), mailboxId)).toMatchObject({ outcome: "synced", inserted: 5 });
    expect(await mailboxRow(mailboxId)).toMatchObject({ lastSyncErrorCode: null });
  });

  it("a per-message fetch failure other than an answer over the client's bounds stores nothing and keeps the cursor", async () => {
    const mailboxId = await seedMailbox();
    imap.folder("INBOX").push(mail(1, 3), mail(2, 2), mail(3, 1));
    imap.folder("Sent", "\\Sent");
    imap.fetchFailure = (uid) => (uid === 2 ? new MailImapError("protocol_error") : null);

    expect(await syncMailboxOnce(deps(), mailboxId)).toEqual({ outcome: "protocol_error", inserted: 1, placeholders: 0, duplicates: 0 });
    expect((await messages(mailboxId)).map((row) => row.uid)).toEqual([3n]);
    expect(await folderState(mailboxId, "INBOX")).toMatchObject({ backfillCursorUid: 3n });
  });

  it("a message whose answer is over the client's bounds becomes a placeholder; the pass ends there and the next one goes on", { timeout: 30_000 }, async () => {
    // Over the client's bound for one counted block: listed with its envelope, this subject would fail every listing.
    const subject = "x".repeat(2_200_000);
    const source = (uid: number, subjectLine = `message ${uid}`) =>
      `Message-ID: <m${uid}@example.com>\r\nFrom: sender@example.com\r\nTo: ${ADDRESS}\r\nSubject: ${subjectLine}\r\n\r\nbody ${uid}\r\n`;
    const inbox: LoopbackMessage[] = [];
    const server = await startLoopbackMailbox(inbox);
    const connectImap = createImapflowConnector((options) => new ImapFlow({ ...options, host: "127.0.0.1", port: server.port, secure: false }));
    try {
      const mailboxId = await seedMailbox();
      expect(await syncMailboxOnce(deps({ connectImap }), mailboxId)).toMatchObject({ outcome: "synced", inserted: 0 });

      inbox.push(
        { uid: 1, source: source(1), internalDate: "03-Dec-2026 06:00:00 +0000" },
        {
          uid: 2,
          source: source(2, subject),
          internalDate: "03-Dec-2026 07:00:00 +0000",
          // Too large to fetch whole, and its structure names an attachment longer than the bound.
          bodyStructure: `(("TEXT" "PLAIN" ("CHARSET" "utf-8") NIL NIL "7BIT" 8 1)("APPLICATION" "PDF" ("NAME" ${`{${subject.length}}\r\n${subject}`}) NIL NIL "BASE64" 100) "MIXED")`,
        },
        { uid: 3, source: source(3), internalDate: "03-Dec-2026 07:30:00 +0000" },
      );
      expect(await syncMailboxOnce(deps({ connectImap }), mailboxId)).toEqual({ outcome: "synced", inserted: 1, placeholders: 1, duplicates: 0 });
      expect((await messages(mailboxId, "INBOX")).map((row) => [row.uid, row.bodyState])).toEqual([
        [1n, "STORED"],
        [2n, "PARSE_FAILED"],
      ]);
      // The placeholder keeps the Message-ID read from the head of its header, so a copy elsewhere is still found.
      expect((await messages(mailboxId, "INBOX"))[1]!.rfcMessageIdHash).toBe(hashRfcMessageId("<m2@example.com>"));
      expect(await folderState(mailboxId, "INBOX")).toMatchObject({ lastUid: 2n });
      // Cut short, so due again at once rather than after a sync interval.
      expect(await mailboxRow(mailboxId)).toMatchObject({ lastSyncErrorCode: null, lastSyncAttemptAt: null });

      expect(await syncMailboxOnce(deps({ connectImap }), mailboxId)).toEqual({ outcome: "synced", inserted: 1, placeholders: 0, duplicates: 0 });
      expect(await mailboxRow(mailboxId)).toMatchObject({ lastSyncErrorCode: null, lastSyncAttemptAt: T0 });
      expect((await messages(mailboxId, "INBOX")).map((row) => [row.uid, row.bodyState])).toEqual([
        [1n, "STORED"],
        [2n, "PARSE_FAILED"],
        [3n, "STORED"],
      ]);
      expect(await folderState(mailboxId, "INBOX")).toMatchObject({ lastUid: 3n });
      expect(server.commands.some((command) => command.includes("ENVELOPE"))).toBe(false);
    } finally {
      await server.close();
    }
  });

  describe("a large message fetched by parts from a loopback server", () => {
    const loopbackSource = (uid: number, body: string) =>
      `Message-ID: <m${uid}@example.com>\r\nFrom: sender@example.com\r\nTo: ${ADDRESS}\r\nSubject: message ${uid}\r\n\r\n${body}\r\n`;
    // Over the parser limit, so it is fetched by parts.
    const large = (uid: number, fields: Pick<LoopbackMessage, "bodyStructure" | "partAnswer">): LoopbackMessage => ({
      uid,
      source: loopbackSource(uid, "a".repeat(2_200_000)),
      internalDate: `03-Dec-2026 0${uid}:00:00 +0000`,
      ...fields,
    });
    const small = (uid: number): LoopbackMessage => ({ uid, source: loopbackSource(uid, `body ${uid}`), internalDate: `03-Dec-2026 0${uid}:00:00 +0000` });

    /** Syncs once with an empty inbox, so that what the test adds afterwards is new mail, then hands over. */
    async function onLoopback(run: (input: { mailboxId: string; inbox: LoopbackMessage[]; pass: () => ReturnType<typeof syncMailboxOnce> }) => Promise<void>) {
      const inbox: LoopbackMessage[] = [];
      const server = await startLoopbackMailbox(inbox);
      const connectImap = createImapflowConnector((options) => new ImapFlow({ ...options, host: "127.0.0.1", port: server.port, secure: false }));
      try {
        const mailboxId = await seedMailbox();
        const pass = () => syncMailboxOnce(deps({ connectImap }), mailboxId);
        expect(await pass()).toMatchObject({ outcome: "synced", inserted: 0 });
        await run({ mailboxId, inbox, pass });
      } finally {
        await server.close();
      }
    }

    it("an empty body part, in each of the three forms a server may send it, is stored as an empty body", { timeout: 30_000 }, async () => {
      const structure = '(("TEXT" "PLAIN" ("CHARSET" "utf-8") NIL NIL "7BIT" 0 0)("APPLICATION" "PDF" ("NAME" "a.pdf") NIL NIL "BASE64" 4000) "MIXED")';
      await onLoopback(async ({ mailboxId, inbox, pass }) => {
        inbox.push(
          large(1, { bodyStructure: structure, partAnswer: '""' }),
          large(2, { bodyStructure: structure, partAnswer: "{0}\r\n" }),
          large(3, { bodyStructure: structure, partAnswer: "NIL" }),
          small(4),
        );
        expect(await pass()).toEqual({ outcome: "synced", inserted: 4, placeholders: 0, duplicates: 0 });
        const rows = await messages(mailboxId, "INBOX");
        expect(rows.map((row) => [row.uid, row.bodyState, row.hasAttachments])).toEqual([
          [1n, "STORED", true],
          [2n, "STORED", true],
          [3n, "STORED", true],
          [4n, "STORED", false],
        ]);
        const bodies = await mailAdmin.mailMessageBody.findMany({ where: { messageId: { in: rows.slice(0, 3).map((row) => row.id) } } });
        expect(bodies.map((body) => [body.textBody, body.bytes, body.truncated])).toEqual([
          ["", 0, false],
          ["", 0, false],
          ["", 0, false],
        ]);
        expect(await folderState(mailboxId, "INBOX")).toMatchObject({ lastUid: 4n });
      });
    });

    // imapflow drops a whole FETCH answer nested deeper than its parser allows, as if the server had sent nothing.
    const nested = Array.from({ length: 30 }).reduce<string>((inner) => `(${inner} "MIXED")`, '("TEXT" "PLAIN" ("CHARSET" "utf-8") NIL NIL "7BIT" 4 1)');
    for (const [name, fields] of [
      ["a structure nested deeper than the client reads", { bodyStructure: nested }],
      ["an answer without the structure", { bodyStructure: null }],
    ] as const) {
      it(`${name} makes a placeholder; the folder moves past it and the pass goes on`, { timeout: 30_000 }, async () => {
        await onLoopback(async ({ mailboxId, inbox, pass }) => {
          inbox.push(large(1, fields), small(2));
          expect(await pass()).toEqual({ outcome: "synced", inserted: 1, placeholders: 1, duplicates: 0 });
          const rows = await messages(mailboxId, "INBOX");
          expect(rows.map((row) => [row.uid, row.bodyState])).toEqual([
            [1n, "PARSE_FAILED"],
            [2n, "STORED"],
          ]);
          expect(rows[0]!.rfcMessageIdHash).toBe(hashRfcMessageId("<m1@example.com>"));
          expect(await folderState(mailboxId, "INBOX")).toMatchObject({ lastUid: 2n });
          expect(await mailboxRow(mailboxId)).toMatchObject({ lastSyncErrorCode: null });
        });
      });
    }

    it("a message listing more attachments than one message may store keeps the first ones, is marked truncated and the folder moves past it", { timeout: 30_000 }, async () => {
      // A flat structure a sender can make as long as the server lets them; each part is listed as an attachment.
      const count = MAIL_MAX_ATTACHMENTS_PER_MESSAGE + 100;
      const parts = Array.from({ length: count }, (_, index) => `("APPLICATION" "OCTET-STREAM" ("NAME" "a${index + 1}.bin") NIL NIL "BASE64" 4)`);
      const structure = `(("TEXT" "PLAIN" ("CHARSET" "utf-8") NIL NIL "7BIT" 6 1)${parts.join("")} "MIXED")`;
      await onLoopback(async ({ mailboxId, inbox, pass }) => {
        inbox.push(large(1, { bodyStructure: structure, partAnswer: "{6}\r\nbody 1" }), small(2));
        expect(await pass()).toEqual({ outcome: "synced", inserted: 2, placeholders: 0, duplicates: 0 });
        const [row] = await messages(mailboxId, "INBOX");
        expect(row).toMatchObject({ uid: 1n, bodyState: "STORED", hasAttachments: true });
        expect(await mailAdmin.mailMessageBody.findUniqueOrThrow({ where: { messageId: row!.id } })).toMatchObject({ textBody: "body 1", truncated: true });
        const stored = await mailAdmin.mailAttachment.findMany({ where: { messageId: row!.id }, select: { filename: true } });
        expect(stored.map((attachment) => attachment.filename).sort()).toEqual(
          Array.from({ length: MAIL_MAX_ATTACHMENTS_PER_MESSAGE }, (_, index) => `a${index + 1}.bin`).sort(),
        );
        expect(await folderState(mailboxId, "INBOX")).toMatchObject({ lastUid: 2n });
        expect(await mailboxRow(mailboxId)).toMatchObject({ lastSyncErrorCode: null });
      });
    });
  });

  it("an oversized message stores only its text part, takes attachment metadata from the structure and is marked truncated", async () => {
    const mailboxId = await seedMailbox();
    const textOnly = (text: string) =>
      Buffer.from(
        `Message-ID: <big@example.com>\r\nFrom: sender@example.com\r\nTo: ${ADDRESS}\r\nSubject: big\r\nMIME-Version: 1.0\r\n` +
          `Content-Type: text/plain; charset="utf-8"\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${text}\r\n`,
      );
    imap.folder("INBOX").push(
      // Over the deployment's fetch limit.
      mail(1, 2, {
        messageId: "<big@example.com>",
        sizeBytes: 141_970_149,
        textParts: { source: textOnly("see the archive"), truncated: false, attachments: [{ filename: "archive.zip", contentType: "application/zip", sizeBytes: 141_000_000 }] },
      }),
      // Under the fetch limit but over what one message may feed the parser.
      mail(2, 1, {
        messageId: "<mid@example.com>",
        sizeBytes: MAIL_NORMALIZE_SOURCE_MAX_BYTES + 1,
        textParts: { source: textOnly("slides attached"), truncated: false, attachments: [{ filename: "slides.pdf", contentType: "application/pdf", sizeBytes: 2_200_000 }] },
      }),
      mail(3, 0.5),
    );
    imap.folder("Sent", "\\Sent");

    expect(await syncMailboxOnce(deps(), mailboxId)).toMatchObject({ outcome: "synced", inserted: 3 });
    expect(imap.calls.filter((call) => call.startsWith("fetchTextParts"))).toEqual([
      `fetchTextParts:2:${MAIL_NORMALIZE_SOURCE_MAX_BYTES}`,
      `fetchTextParts:1:${MAIL_NORMALIZE_SOURCE_MAX_BYTES}`,
    ]);
    expect(imap.calls.filter((call) => call.startsWith("fetchSource"))).toEqual([`fetchSource:3:${MAIL_NORMALIZE_SOURCE_MAX_BYTES}`]);

    const [big, mid] = await messages(mailboxId, "INBOX");
    expect(big).toMatchObject({ sizeBytes: 141_970_149, hasAttachments: true, bodyState: "STORED" });
    expect(await mailAdmin.mailMessageBody.findUniqueOrThrow({ where: { messageId: big!.id } })).toMatchObject({ textBody: "see the archive\n", truncated: true });
    expect(await mailAdmin.mailAttachment.findMany({ where: { messageId: big!.id }, select: { filename: true, contentType: true, sizeBytes: true } })).toEqual([
      { filename: "archive.zip", contentType: "application/zip", sizeBytes: 141_000_000 },
    ]);
    // Within the fetch limit and with its whole text part, nothing was cut.
    expect(await mailAdmin.mailMessageBody.findUniqueOrThrow({ where: { messageId: mid!.id } })).toMatchObject({ truncated: false });
    expect(await mailAdmin.mailAttachment.count({ where: { messageId: mid!.id } })).toBe(1);
  });

  it("a text part cut at the fetch limit is marked truncated without a broken character at the end", async () => {
    const mailboxId = await seedMailbox();
    // The fetch stopped inside the three bytes of the last "文".
    const cut = Buffer.concat([
      Buffer.from(`Message-ID: <cut@example.com>\r\nFrom: sender@example.com\r\nSubject: cut\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n`),
      Buffer.from("中文中文", "utf8").subarray(0, 10),
    ]);
    imap.folder("INBOX").push(mail(1, 1, { messageId: "<cut@example.com>", sizeBytes: 90_000_000, textParts: { source: cut, truncated: true, attachments: [] } }));
    imap.folder("Sent", "\\Sent");

    await syncMailboxOnce(deps(), mailboxId);
    const [row] = await messages(mailboxId);
    expect(await mailAdmin.mailMessageBody.findUniqueOrThrow({ where: { messageId: row!.id } })).toMatchObject({ textBody: "中文中", truncated: true, bytes: 9 });
  });

  it("a self-addressed message appears once in inbox and once in sent with one thread key; the folder decides its direction", async () => {
    const mailboxId = await seedMailbox();
    const self = { messageId: "<note-to-self@example.com>", from: `Alice <${ADDRESS}>`, to: ADDRESS, subject: "reminder" };
    imap.folder("INBOX").push(mail(1, 1, self));
    imap.folder("已发送", "\\Sent").push(mail(1, 1, self));

    expect(await syncMailboxOnce(deps(), mailboxId)).toMatchObject({ inserted: 2 });
    const rows = await messages(mailboxId);
    // The From header is the sender's to write, so a message in the inbox claiming the member's own address is inbound.
    expect(rows.map((row) => [row.folderRole, row.direction])).toEqual([["INBOX", "INBOUND"], ["SENT", "OUTBOUND"]]);
    expect(rows[0]!.threadKey).toBe(rows[1]!.threadKey);
    expect(await folderState(mailboxId, "SENT")).toMatchObject({ folderPath: "已发送" });
  });

  it("three consecutive authentication failures stop polling; a success in between resets the count", async () => {
    const mailboxId = await seedMailbox();
    imap.folder("INBOX");
    imap.folder("Sent", "\\Sent");
    imap.connectResults = ["auth_failed", "auth_failed", null, "auth_failed", "auth_failed", "auth_failed"];

    const outcomes: string[] = [];
    const states: Array<[string, number]> = [];
    for (let pass = 0; pass < 6; pass += 1) {
      outcomes.push((await syncMailboxOnce(deps(), mailboxId)).outcome);
      const row = await mailboxRow(mailboxId);
      states.push([row.status, row.authFailureCount]);
    }
    expect(outcomes).toEqual(["auth_failed", "auth_failed", "synced", "auth_failed", "auth_failed", "auth_failed"]);
    expect(states).toEqual([["ACTIVE", 1], ["ACTIVE", 2], ["ACTIVE", 0], ["ACTIVE", 1], ["ACTIVE", 2], ["AUTH_FAILED", 3]]);
    expect(await mailboxRow(mailboxId)).toMatchObject({ lastSyncErrorCode: "auth_failed" });

    imap.calls = [];
    expect(await syncMailboxOnce(deps(), mailboxId)).toMatchObject({ outcome: "not_active" });
    expect(imap.calls).toEqual([]);
  });

  it("a never-verified mailbox is marked failed on its first authentication failure", async () => {
    const mailboxId = await seedMailbox({ status: "PENDING_VERIFY" });
    imap.connectResults = ["auth_failed"];

    expect(await syncMailboxOnce(deps(), mailboxId)).toEqual({ outcome: "auth_failed", inserted: 0, placeholders: 0, duplicates: 0 });
    expect(await mailboxRow(mailboxId)).toMatchObject({ status: "AUTH_FAILED", authFailureCount: 1, lastSyncErrorCode: "auth_failed" });
  });

  it("a first successful connection verifies the mailbox and syncs in the same pass", async () => {
    const mailboxId = await seedMailbox({ status: "PENDING_VERIFY" });
    imap.folder("INBOX").push(mail(1, 1));
    imap.folder("Sent", "\\Sent");

    expect(await syncMailboxOnce(deps(), mailboxId)).toEqual({ outcome: "verified", inserted: 1, placeholders: 0, duplicates: 0 });
    expect(await mailboxRow(mailboxId)).toMatchObject({ status: "ACTIVE", authFailureCount: 0 });
  });

  it("unreachable and timeout errors never count as authentication failures", async () => {
    const active = await seedMailbox({ authFailureCount: 2 });
    imap.folder("INBOX").push(mail(1, 1), mail(2, 0.5));
    imap.folder("Sent", "\\Sent");
    imap.connectResults = ["unreachable", "timeout", "protocol_error"];
    for (const code of ["unreachable", "timeout", "protocol_error"]) {
      expect(await syncMailboxOnce(deps(), active)).toMatchObject({ outcome: code, inserted: 0 });
      expect(await mailboxRow(active)).toMatchObject({ status: "ACTIVE", authFailureCount: 2, lastSyncErrorCode: code, lastSyncAt: null });
    }

    // A timeout in the middle of a pass keeps what was committed and the state.
    imap.fetchFailure = (uid) => (uid === 1 ? new MailImapError("timeout") : null);
    expect(await syncMailboxOnce(deps(), active)).toMatchObject({ outcome: "timeout", inserted: 1 });
    expect(await mailboxRow(active)).toMatchObject({ status: "ACTIVE", authFailureCount: 0, lastSyncErrorCode: "timeout" });

    await mailAdmin.mailbox.delete({ where: { id: active } });
    const pending = await seedMailbox({ status: "PENDING_VERIFY" });
    imap.connectResults = ["timeout"];
    expect(await syncMailboxOnce(deps(), pending)).toMatchObject({ outcome: "timeout" });
    expect(await mailboxRow(pending)).toMatchObject({ status: "PENDING_VERIFY", authFailureCount: 0, lastSyncErrorCode: "timeout" });
  });

  it("a credential the vault does not have and a vault that fails are told apart, and neither pass connects", async () => {
    const lines: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(" "));
      });
    }
    const mailboxId = await seedMailbox();
    for (const [mode, code] of [["missing", "credential_missing"], ["throws", "vault_unavailable"]] as const) {
      vaultState.mode = mode;
      expect(await syncMailboxOnce(deps(), mailboxId)).toEqual({ outcome: code, inserted: 0, placeholders: 0, duplicates: 0 });
      expect(await mailboxRow(mailboxId)).toMatchObject({ status: "ACTIVE", authFailureCount: 0, lastSyncErrorCode: code, leaseOwner: null });
    }
    expect(imap.calls).toEqual([]);
    // Each is a closed code: neither the vault's error text nor the reference is logged.
    expect(lines.join("\n")).not.toMatch(/unreachable|ref-alice/u);
  });

  it("two concurrent passes on one mailbox: one runs, one reports lease_busy", async () => {
    const mailboxId = await seedMailbox();
    imap.folder("INBOX").push(mail(1, 1));
    imap.folder("Sent", "\\Sent");
    let entered!: () => void;
    const connecting = new Promise<void>((resolve) => (entered = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    imap.onConnect = async () => {
      entered();
      await gate;
    };

    const first = syncMailboxOnce(deps({ workerId: "worker-a" }), mailboxId);
    await connecting;
    expect(await syncMailboxOnce(deps({ workerId: "worker-b" }), mailboxId)).toEqual({ outcome: "lease_busy", inserted: 0, placeholders: 0, duplicates: 0 });
    release();
    expect(await first).toMatchObject({ outcome: "synced", inserted: 1 });
    expect(imap.calls.filter((call) => call === "connect")).toHaveLength(1);
  });

  it("an expired lease can be taken over", async () => {
    const mailboxId = await seedMailbox();
    await mailAdmin.mailbox.update({ where: { id: mailboxId }, data: { leaseOwner: "worker-x", leaseToken: "token-x", leaseExpiresAt: new Date(T0.getTime() + 1) } });
    expect(await claimMailboxLease(worker, { mailboxId, workerId: "worker-a", now: T0 })).toBeNull();

    const later = new Date(T0.getTime() + 1);
    const token = await claimMailboxLease(worker, { mailboxId, workerId: "worker-a", now: later });
    expect(token).toMatch(/^[0-9a-f-]{36}$/u);
    expect(await mailboxRow(mailboxId)).toMatchObject({
      leaseOwner: "worker-a",
      leaseToken: token,
      leaseExpiresAt: new Date(later.getTime() + MAIL_SYNC_LEASE_SECONDS * 1000),
      lastSyncAttemptAt: later,
    });
    // Each claim is a new token, even for the same worker.
    const again = new Date(later.getTime() + MAIL_SYNC_LEASE_SECONDS * 1000);
    const next = await claimMailboxLease(worker, { mailboxId, workerId: "worker-a", now: again });
    expect(next).not.toBeNull();
    expect(next).not.toBe(token);
  });

  it("a pass whose lease was taken over by the same worker writes nothing more", async () => {
    const mailboxId = await seedMailbox();
    const inbox = imap.folder("INBOX");
    inbox.push(mail(1, 2));
    imap.folder("Sent", "\\Sent");
    await syncMailboxOnce(deps(), mailboxId);
    inbox.push(mail(2, 0.5), mail(3, 0.25));
    const auditBefore = await admin.auditLog.count({ where: { workspaceId } });

    let takenOver!: () => void;
    const secondInFetch = new Promise<void>((resolve) => (takenOver = resolve));
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => (releaseSecond = resolve));
    let second: Promise<unknown> | null = null;
    let secondEntered = false;
    imap.beforeFetch = async () => {
      if (second === null) {
        // The first pass stalls on message 2 until its lease has run out, and a second pass of the same worker takes over.
        await mailAdmin.mailbox.update({ where: { id: mailboxId }, data: { leaseExpiresAt: new Date(T0.getTime() - 1) } });
        second = syncMailboxOnce(deps(), mailboxId);
        await secondInFetch;
        return;
      }
      if (secondEntered) return;
      secondEntered = true;
      takenOver();
      await secondGate;
    };

    expect(await syncMailboxOnce(deps(), mailboxId)).toMatchObject({ outcome: "not_active", inserted: 0 });
    // Nothing from the stalled pass: no row, no watermark step, no error code, and the new holder keeps its lease.
    expect((await messages(mailboxId)).map((row) => row.uid)).toEqual([1n]);
    expect(await folderState(mailboxId, "INBOX")).toMatchObject({ lastUid: 1n });
    const held = await mailboxRow(mailboxId);
    expect(held).toMatchObject({ leaseOwner: "worker-a", lastSyncErrorCode: null });
    expect(held.leaseToken).not.toBeNull();
    expect(await admin.auditLog.count({ where: { workspaceId } })).toBe(auditBefore);

    releaseSecond();
    expect(await second).toMatchObject({ outcome: "synced", inserted: 2 });
    expect((await messages(mailboxId)).map((row) => row.uid)).toEqual([1n, 2n, 3n]);
    expect(await mailboxRow(mailboxId)).toMatchObject({ leaseOwner: null, leaseToken: null });
  });

  it("a pass taken over after its last row does not record a finished sync", async () => {
    const mailboxId = await seedMailbox();
    imap.folder("INBOX").push(mail(1, 1));
    imap.folder("Sent", "\\Sent");
    expect(await syncMailboxOnce(deps(), mailboxId)).toMatchObject({ outcome: "synced", inserted: 1 });

    // Nothing new: the second pass writes nothing until its finish, and loses its lease just before it.
    clock = new Date(T0.getTime() + 1000);
    let holder: string | null = null;
    imap.onOpen = async (path) => {
      if (path !== "Sent") return;
      await mailAdmin.mailbox.update({ where: { id: mailboxId }, data: { leaseExpiresAt: new Date(T0.getTime()) } });
      holder = await claimMailboxLease(worker, { mailboxId, workerId: "worker-a", now: clock });
    };

    expect(await syncMailboxOnce(deps(), mailboxId)).toMatchObject({ outcome: "not_active" });
    expect(holder).not.toBeNull();
    expect(await mailboxRow(mailboxId)).toMatchObject({ lastSyncAt: T0, leaseOwner: "worker-a", leaseToken: holder });
  });

  it("a fetch still running at the pass deadline is cut off and the pass ends as timed out", { timeout: 15_000 }, async () => {
    const mailboxId = await seedMailbox();
    imap.folder("INBOX").push(mail(1, 3), mail(2, 2), mail(3, 1));
    imap.folder("Sent", "\\Sent");
    // Back-fill takes 3, then hangs on 2 past the deadline, as a download that keeps trickling would.
    imap.beforeFetch = async (uid) => {
      if (uid !== 2) return;
      clock = new Date(T0.getTime() + MAIL_SYNC_PASS_DEADLINE_SECONDS * 1000);
      await new Promise<never>(() => {});
    };

    const started = Date.now();
    expect(await syncMailboxOnce(deps(), mailboxId)).toMatchObject({ outcome: "timeout", inserted: 1 });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(imap.calls).toContain("abort");
    expect((await messages(mailboxId)).map((row) => row.uid)).toEqual([3n]);
    expect(await folderState(mailboxId, "INBOX")).toMatchObject({ backfillCursorUid: 3n });
    expect(await mailboxRow(mailboxId)).toMatchObject({ lastSyncErrorCode: "timeout", lastSyncAt: null, leaseToken: null });

    // The next pass picks up where this one was cut off.
    imap.beforeFetch = null;
    clock = new Date(T0.getTime() + MAIL_SYNC_LEASE_SECONDS * 1000);
    expect(await syncMailboxOnce(deps(), mailboxId)).toMatchObject({ outcome: "synced", inserted: 2 });
  });

  it("a vault that never answers ends the pass at its deadline as vault_timeout, without connecting", { timeout: 15_000 }, async () => {
    const mailboxId = await seedMailbox();
    vaultState.beforeOpen = async () => {
      clock = new Date(T0.getTime() + MAIL_SYNC_PASS_DEADLINE_SECONDS * 1000);
      await new Promise<never>(() => {});
    };

    const started = Date.now();
    expect(await syncMailboxOnce(deps(), mailboxId)).toEqual({ outcome: "vault_timeout", inserted: 0, placeholders: 0, duplicates: 0 });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(imap.calls).toEqual([]);
    expect(await mailboxRow(mailboxId)).toMatchObject({ status: "ACTIVE", lastSyncErrorCode: "vault_timeout", authFailureCount: 0, leaseToken: null });
  });

  it("a connection not made by the deadline is given up as timeout, and closed when it arrives later", { timeout: 15_000 }, async () => {
    const mailboxId = await seedMailbox();
    imap.folder("INBOX").push(mail(1, 1));
    imap.folder("Sent", "\\Sent");
    let arrive!: () => void;
    imap.onConnect = async () => {
      clock = new Date(T0.getTime() + MAIL_SYNC_PASS_DEADLINE_SECONDS * 1000);
      await new Promise<void>((resolve) => (arrive = resolve));
    };

    const started = Date.now();
    expect(await syncMailboxOnce(deps(), mailboxId)).toEqual({ outcome: "timeout", inserted: 0, placeholders: 0, duplicates: 0 });
    expect(Date.now() - started).toBeLessThan(10_000);
    // The connector was told to give up.
    expect(imap.signals[0]?.aborted).toBe(true);
    expect(await mailboxRow(mailboxId)).toMatchObject({ status: "ACTIVE", lastSyncErrorCode: "timeout", authFailureCount: 0, leaseToken: null });

    // The connection comes through after all: it is closed, and nothing is read through it.
    arrive();
    await vi.waitFor(() => expect(imap.calls).toEqual(["connect", "close"]));
    expect(await messages(mailboxId)).toEqual([]);
  });

  it("first sync fetches newest first, at most 200 per pass, and nothing older than 180 days", { timeout: 180_000 }, async () => {
    const mailboxId = await seedMailbox();
    const inbox = imap.folder("INBOX");
    // 40 old messages first (190–229 days), one on the cutoff day but an hour too old, then 1000 inside the window.
    for (let uid = 1; uid <= 40; uid += 1) inbox.push(mail(uid, 230 - uid));
    inbox.push(mail(41, 180 + 1 / 24));
    for (let uid = 42; uid <= 1041; uid += 1) inbox.push(mail(uid, 179 - ((uid - 42) * 178) / 1000));
    imap.folder("Sent", "\\Sent");

    const inserted: number[] = [];
    for (let pass = 0; pass < 5; pass += 1) {
      imap.calls = [];
      const result = await syncMailboxOnce(deps(), mailboxId);
      inserted.push(result.inserted);
      const fetched = imap.fetched();
      expect(fetched).toEqual([...fetched].sort((a, b) => b - a));
      if (pass === 0) expect(fetched[0]).toBe(1041);
    }
    expect(inserted).toEqual([200, 200, 200, 200, 200]);
    expect(MAIL_SYNC_MAX_MESSAGES_PER_PASS).toBe(200);
    const rows = await mailAdmin.mailMessage.findMany({ where: { mailboxId }, select: { uid: true, receivedAt: true } });
    expect(rows).toHaveLength(1000);
    expect(Math.min(...rows.map((row) => Number(row.uid)))).toBe(42);
    const cutoff = T0.getTime() - 180 * DAY_MS;
    expect(rows.every((row) => row.receivedAt.getTime() >= cutoff)).toBe(true);

    expect(await syncMailboxOnce(deps(), mailboxId)).toMatchObject({ inserted: 0 });
    expect(await folderState(mailboxId, "INBOX")).toMatchObject({ backfillDone: true });
    expect(await mailAdmin.mailMessage.count({ where: { mailboxId } })).toBe(1000);
  });

  it("new mail in both folders is taken before back-fill uses the rest of the pass", async () => {
    const mailboxId = await seedMailbox();
    const inbox = imap.folder("INBOX");
    for (let uid = 1; uid <= 250; uid += 1) inbox.push(mail(uid, 100 - uid / 10));
    const sent = imap.folder("Sent", "\\Sent");
    await syncMailboxOnce(deps(), mailboxId);

    inbox.push(mail(251, 0.1));
    sent.push(mail(1, 0.1, { from: ADDRESS }));
    imap.calls = [];
    expect(await syncMailboxOnce(deps(), mailboxId)).toMatchObject({ inserted: 52 });
    expect(imap.fetched().slice(0, 2)).toEqual([251, 1]);
    expect(await mailAdmin.mailMessage.count({ where: { mailboxId, folderRole: "SENT" } })).toBe(1);
  });

  it("a missing sent folder syncs the inbox and records sent_folder_not_found", async () => {
    const mailboxId = await seedMailbox();
    imap.folder("INBOX").push(mail(1, 1));
    imap.folder("Drafts", "\\Drafts");

    expect(await syncMailboxOnce(deps(), mailboxId)).toMatchObject({ outcome: "synced", inserted: 1 });
    expect(await mailboxRow(mailboxId)).toMatchObject({ lastSyncAt: T0, lastSyncErrorCode: "sent_folder_not_found" });
    expect(await folderState(mailboxId, "SENT")).toBeNull();

    // Found by name when the server marks nothing as \Sent.
    imap.folder("Sent Messages");
    clock = new Date(T0.getTime() + 1000);
    expect(await syncMailboxOnce(deps(), mailboxId)).toMatchObject({ outcome: "synced" });
    expect(await mailboxRow(mailboxId)).toMatchObject({ lastSyncErrorCode: null });
    expect(await folderState(mailboxId, "SENT")).toMatchObject({ folderPath: "Sent Messages" });
  });

  it("a disconnect requested mid-pass stops further rows from being committed", async () => {
    const mailboxId = await seedMailbox();
    imap.folder("INBOX").push(...[1, 2, 3, 4, 5].map((uid) => mail(uid, 10 - uid)));
    imap.folder("Sent", "\\Sent").push(mail(1, 1, { from: ADDRESS }));
    imap.beforeFetch = async (uid) => {
      if (uid !== 3) return;
      expect(await requestMailboxDisconnect(web, { viewer: { workspaceId, userId: users.alice }, actorName: "alice", mailboxId, now: T0 })).toEqual({ ok: true });
    };

    expect(await syncMailboxOnce(deps(), mailboxId)).toMatchObject({ outcome: "not_active", inserted: 2 });
    expect((await messages(mailboxId)).map((row) => row.uid)).toEqual([4n, 5n]);
    expect(imap.fetched()).toEqual([5, 4, 3]);
    expect(await mailboxRow(mailboxId)).toMatchObject({ status: "DISCONNECTING", leaseOwner: null, lastSyncAt: null });
    expect(imap.calls.at(-1)).toBe("close");
  });

  it("a sync pass does not run the departed-owner check: the worker runs it once per pass, before the purge", async () => {
    // The check belongs to the worker's pass, not to each mailbox's sync. lib/mail/worker.mysql.test.ts shows such a
    // mailbox disconnected and erased before any sync.
    const mailboxId = await seedMailbox();
    imap.folder("INBOX").push(mail(1, 1));
    imap.folder("Sent", "\\Sent");
    await admin.membership.update({ where: { workspaceId_userId: { workspaceId, userId: users.alice } }, data: { status: "INACTIVE" } });

    expect(await syncMailboxOnce(deps(), mailboxId)).toMatchObject({ outcome: "synced", inserted: 1 });
    expect(await mailboxRow(mailboxId)).toMatchObject({ status: "ACTIVE", disconnectRequestedAt: null, leaseOwner: null });
    expect(await autoDisconnectAudits()).toEqual([]);
  });

  it("the departed-owner check disconnects only personal mailboxes whose owner is not active", async () => {
    const alice = await seedMailbox();
    const { id: bob } = await mailAdmin.mailbox.create({
      data: { id: "fixture-mailbox-bob", workspaceId, kind: "PERSONAL", address: "bob@example.com", ownerUserId: users.bob, status: "AUTH_FAILED", credentialRef: "ref-bob", consentVersion: "v1", consentAt: T0, consentByUserId: users.bob },
      select: { id: true },
    });
    const { id: shared } = await mailAdmin.mailbox.create({
      data: { workspaceId, kind: "SHARED", address: "team@example.com", status: "ACTIVE", credentialRef: "ref-team", consentVersion: "v1", consentAt: T0, consentByUserId: users.alice },
      select: { id: true },
    });
    await admin.membership.update({ where: { workspaceId_userId: { workspaceId, userId: users.bob } }, data: { status: "INACTIVE" } });

    expect(await disconnectMailboxesOfDepartedOwners(worker, { now: T0 })).toBe(1);
    expect((await mailboxRow(bob)).status).toBe("DISCONNECTING");
    expect((await mailboxRow(alice)).status).toBe("ACTIVE");
    expect((await mailboxRow(shared)).status).toBe("ACTIVE");
    expect(await autoDisconnectAudits()).toEqual([autoDisconnectAudit(bob)]);
    // A mailbox already being disconnected is not disconnected, nor audited, again.
    expect(await disconnectMailboxesOfDepartedOwners(worker, { now: T0 })).toBe(0);
    expect(await autoDisconnectAudits()).toHaveLength(1);
  });

  it("a mailbox that stops being a departed owner's between the check and its update is neither changed nor audited", async () => {
    const alice = await seedMailbox();
    const { id: bob } = await mailAdmin.mailbox.create({
      data: { workspaceId, kind: "PERSONAL", address: "bob@example.com", ownerUserId: users.bob, status: "ACTIVE", credentialRef: "ref-bob", consentVersion: "v1", consentAt: T0, consentByUserId: users.bob },
      select: { id: true },
    });
    await admin.membership.updateMany({ where: { workspaceId }, data: { status: "INACTIVE" } });
    const elsewhere = new Date(T0.getTime() - 60_000);
    // Both are candidates when the list is read. Before either update: Alice is an active member again, and Bob's
    // mailbox has been put into disconnect by someone else (the web process removing him, say).
    const racing = new Proxy(worker, {
      get(target, property) {
        if (property === "$queryRaw") {
          return async (strings: TemplateStringsArray, ...values: unknown[]) => {
            const rows = await target.$queryRaw(strings, ...values);
            if (strings.join("?").includes("SELECT m.id, m.workspaceId FROM ? m")) {
              expect((rows as Array<{ id: string }>).map((row) => row.id).sort()).toEqual([alice, bob].sort());
              await admin.membership.update({ where: { workspaceId_userId: { workspaceId, userId: users.alice } }, data: { status: "ACTIVE" } });
              await mailAdmin.mailbox.update({ where: { id: bob }, data: { status: "DISCONNECTING", disconnectRequestedAt: elsewhere } });
            }
            return rows;
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });

    expect(await disconnectMailboxesOfDepartedOwners(racing, { now: T0 })).toBe(0);

    expect(await mailboxRow(alice)).toMatchObject({ status: "ACTIVE", disconnectRequestedAt: null });
    expect(await mailboxRow(bob)).toMatchObject({ status: "DISCONNECTING", disconnectRequestedAt: elsewhere });
    expect(await autoDisconnectAudits()).toEqual([]);
  });

  it("a failure on one departed owner's mailbox does not stop the others", async () => {
    const lines: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(" "));
      });
    }
    const alice = await seedMailbox();
    const { id: bob } = await mailAdmin.mailbox.create({
      data: { workspaceId, kind: "PERSONAL", address: "bob@example.com", ownerUserId: users.bob, status: "ACTIVE", credentialRef: "ref-bob", consentVersion: "v1", consentAt: T0, consentByUserId: users.bob },
      select: { id: true },
    });
    await admin.membership.updateMany({ where: { workspaceId }, data: { status: "INACTIVE" } });
    // Alice's disconnect fails inside its transaction, with a message that must not reach the log.
    const flaky = new Proxy(worker, {
      get(target, property) {
        if (property === "$transaction") {
          return (work: (tx: unknown) => Promise<unknown>) =>
            target.$transaction(async (tx) =>
              work(
                new Proxy(tx, {
                  get(inner, key) {
                    if (key === "$executeRaw") {
                      return async (strings: TemplateStringsArray, ...values: unknown[]) => {
                        if (values.includes(alice)) throw new Error("deadlock while disconnecting alice@example.com");
                        return inner.$executeRaw(strings, ...values);
                      };
                    }
                    const value = Reflect.get(inner, key, inner) as unknown;
                    return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(inner) : value;
                  },
                }),
              ),
            );
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });

    expect(await disconnectMailboxesOfDepartedOwners(flaky, { now: T0 })).toBe(1);

    expect((await mailboxRow(bob)).status).toBe("DISCONNECTING");
    expect((await mailboxRow(alice)).status).toBe("ACTIVE");
    expect(await autoDisconnectAudits()).toEqual([autoDisconnectAudit(bob)]);
    expect(lines.filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as unknown))
      .toContainEqual({ event: "mail_departed_disconnect", mailboxId: alice, code: "disconnect_failed" });
    expect(lines.join("\n")).not.toMatch(/deadlock|@example\.com|alice/u);

    // The next run, with the database back, disconnects the one left.
    expect(await disconnectMailboxesOfDepartedOwners(worker, { now: T0 })).toBe(1);
    expect((await mailboxRow(alice)).status).toBe("DISCONNECTING");
  });

  it("folders are opened read-only", async () => {
    const mailboxId = await seedMailbox();
    imap.folder("INBOX").push(mail(1, 1));
    imap.folder("Sent", "\\Sent").push(mail(1, 1, { from: ADDRESS }));

    await syncMailboxOnce(deps(), mailboxId);
    expect(imap.calls.filter((call) => call.startsWith("openReadOnly"))).toEqual(["openReadOnly:INBOX", "openReadOnly:Sent", "openReadOnly:INBOX", "openReadOnly:Sent"]);
    // afterEach asserts that nothing outside the read-only port was touched.
  });

  it("a member replacing the password during a pass is not judged by the old credential", async () => {
    vaultState.secrets.set("ref-new", "app-secret-new");
    const mailboxId = await seedMailbox();
    imap.folder("INBOX").push(mail(1, 1));
    imap.folder("Sent", "\\Sent");
    const reconnect = async () => {
      await mailAdmin.$executeRaw`
        UPDATE Mailbox SET retiredCredentialRef = credentialRef, credentialRef = 'ref-new', status = 'PENDING_VERIFY',
          authFailureCount = 0, lastSyncErrorCode = NULL, lastSyncAttemptAt = NULL, updatedAt = ${T0}
        WHERE id = ${mailboxId}`;
    };

    // The old password fails while the new one is being saved: the new one is not marked failed.
    imap.onConnect = reconnect;
    imap.connectResults = ["auth_failed"];
    expect(await syncMailboxOnce(deps(), mailboxId)).toMatchObject({ outcome: "not_active" });
    expect(await mailboxRow(mailboxId)).toMatchObject({ status: "PENDING_VERIFY", authFailureCount: 0, credentialRef: "ref-new", retiredCredentialRef: "ref-alice" });

    // The old password still works while the new one is being saved: the new one stays unverified and the old one is not destroyed.
    await mailAdmin.mailbox.update({ where: { id: mailboxId }, data: { status: "ACTIVE", credentialRef: "ref-alice", retiredCredentialRef: null } });
    expect(await syncMailboxOnce(deps(), mailboxId)).toMatchObject({ outcome: "not_active", inserted: 0 });
    expect(await mailboxRow(mailboxId)).toMatchObject({ status: "PENDING_VERIFY", credentialRef: "ref-new", retiredCredentialRef: "ref-alice" });
    expect(vaultState.destroyed).toEqual([]);
    expect(await messages(mailboxId)).toEqual([]);
  });

  it("a disconnect while connecting is not overwritten by an authentication failure", async () => {
    const mailboxId = await seedMailbox({ status: "PENDING_VERIFY" });
    imap.onConnect = async () => {
      await requestMailboxDisconnect(web, { viewer: { workspaceId, userId: users.alice }, actorName: "alice", mailboxId, now: T0 });
    };
    imap.connectResults = ["auth_failed"];

    expect(await syncMailboxOnce(deps(), mailboxId)).toMatchObject({ outcome: "not_active" });
    expect(await mailboxRow(mailboxId)).toMatchObject({ status: "DISCONNECTING", authFailureCount: 0, lastSyncErrorCode: null });
  });

  it("a stored message, its body and its attachments get random UUIDs, and the header the pass's clock as UTC", async () => {
    const mailboxId = await seedMailbox();
    // Over the parser limit, so its attachments come from the structure: two rows in one INSERT.
    imap.folder("INBOX").push(mail(1, 1, {
      sizeBytes: 3_000_000,
      textParts: {
        source: Buffer.from(`Message-ID: <two@example.com>\r\nFrom: sender@example.com\r\nTo: ${ADDRESS}\r\nSubject: two\r\n\r\ntwo attachments\r\n`),
        truncated: false,
        attachments: [{ filename: "a.pdf", contentType: "application/pdf", sizeBytes: 10 }, { filename: "b.txt", contentType: "text/plain", sizeBytes: 20 }],
      },
    }));
    imap.folder("Sent", "\\Sent");

    expect(await syncMailboxOnce(deps(), mailboxId)).toMatchObject({ outcome: "synced", inserted: 1 });
    const [message] = await mailAdmin.$queryRaw<Array<{ id: string; createdAt: string }>>`
      SELECT id, DATE_FORMAT(createdAt, '%Y-%m-%d %H:%i:%s.%f') AS createdAt FROM MailMessage WHERE mailboxId = ${mailboxId}`;
    // DATE_FORMAT reads the stored value as it is, with no time zone applied on the way out.
    expect(message).toEqual({ id: expect.stringMatching(UUID), createdAt: T0.toISOString().replace("T", " ").replace("Z", "000") });
    expect(await mailAdmin.mailMessageBody.findMany({ where: { messageId: message.id }, select: { messageId: true } })).toEqual([{ messageId: message.id }]);
    const attachments = await mailAdmin.mailAttachment.findMany({ where: { messageId: message.id }, orderBy: { filename: "asc" } });
    expect(attachments.map(({ filename, contentType }) => [filename, contentType])).toEqual([["a.pdf", "application/pdf"], ["b.txt", "text/plain"]]);
    expect(attachments.every((attachment) => UUID.test(attachment.id))).toBe(true);
    expect(new Set([message.id, ...attachments.map((attachment) => attachment.id)]).size).toBe(3);
  });

  it("a second copy of a message under another UID is stored once", async () => {
    const mailboxId = await seedMailbox();
    const original = mail(2, 1, { messageId: "<copy@example.com>" });
    // Back-fill takes 2 first. The older copy's header as the server reads it has no Message-ID, so only the insert finds
    // it already stored.
    imap.folder("INBOX").push({ ...original, uid: 1, messageId: null }, original);
    imap.folder("Sent", "\\Sent");

    expect(await syncMailboxOnce(deps(), mailboxId)).toEqual({ outcome: "synced", inserted: 1, placeholders: 0, duplicates: 1 });
    expect((await messages(mailboxId)).map((row) => row.uid)).toEqual([2n]);
    expect(await folderState(mailboxId, "INBOX")).toMatchObject({ backfillCursorUid: 1n });
  });

  it("a retired credential is destroyed once the new one is verified, and kept when the vault cannot delete it", async () => {
    vaultState.secrets.set("ref-new", "app-secret-new");
    imap.folder("INBOX");
    imap.folder("Sent", "\\Sent");

    const failing = await seedMailbox({ status: "PENDING_VERIFY", credentialRef: "ref-new", retiredCredentialRef: "ref-alice" });
    vaultState.destroyFails = true;
    expect(await syncMailboxOnce(deps(), failing)).toMatchObject({ outcome: "verified" });
    expect(vaultState.destroyed).toEqual(["ref-alice"]);
    expect(await mailboxRow(failing)).toMatchObject({ status: "ACTIVE", retiredCredentialRef: "ref-alice" });

    // Retried on the next pass.
    vaultState.destroyFails = false;
    expect(await syncMailboxOnce(deps(), failing)).toMatchObject({ outcome: "synced" });
    expect(vaultState.destroyed).toEqual(["ref-alice", "ref-alice"]);
    expect(await mailboxRow(failing)).toMatchObject({ retiredCredentialRef: null, credentialRef: "ref-new" });
    expect(imap.passwords).toEqual(["app-secret-new", "app-secret-new"]);

    // A vault whose reference is the ciphertext itself has nothing to delete: the column is just cleared.
    await mailAdmin.mailbox.update({ where: { id: failing }, data: { status: "PENDING_VERIFY", retiredCredentialRef: "ref-alice" } });
    vaultState.destroyRequired = false;
    vaultState.destroyed = [];
    await syncMailboxOnce(deps(), failing);
    expect(vaultState.destroyed).toEqual([]);
    expect(await mailboxRow(failing)).toMatchObject({ retiredCredentialRef: null });
  });

  it("a retired reference still held by another mailbox is not destroyed", async () => {
    vaultState.secrets.set("ref-new", "app-secret-new");
    imap.folder("INBOX");
    imap.folder("Sent", "\\Sent");
    const mailboxId = await seedMailbox({ status: "PENDING_VERIFY", credentialRef: "ref-new", retiredCredentialRef: "ref-shared" });
    await mailAdmin.mailbox.create({
      data: { workspaceId, kind: "PERSONAL", address: "bob@example.com", ownerUserId: users.bob, status: "ACTIVE", credentialRef: "ref-shared", consentVersion: "v1", consentAt: T0, consentByUserId: users.bob },
    });

    await syncMailboxOnce(deps(), mailboxId);
    expect(vaultState.destroyed).toEqual([]);
    expect(await mailboxRow(mailboxId)).toMatchObject({ retiredCredentialRef: null });
  });

  it("a pass stops taking new messages once its time budget is spent and resumes on the next", async () => {
    const mailboxId = await seedMailbox();
    imap.folder("INBOX").push(...[1, 2, 3, 4].map((uid) => mail(uid, 10 - uid)));
    imap.folder("Sent", "\\Sent");
    // Each fetch takes four minutes of wall time.
    imap.beforeFetch = async () => {
      clock = new Date(clock.getTime() + 240_000);
    };

    expect(await syncMailboxOnce(deps(), mailboxId)).toMatchObject({ outcome: "synced", inserted: 2 });
    expect((await messages(mailboxId)).map((row) => row.uid)).toEqual([3n, 4n]);
    imap.beforeFetch = null;
    expect(await syncMailboxOnce(deps(), mailboxId)).toMatchObject({ outcome: "synced", inserted: 2 });
    expect(await messages(mailboxId)).toHaveLength(4);
  });

  it("the worker's database client prints nothing when the database refuses a message or finds it stored already", async () => {
    // A database that refuses one marked message.
    await mailAdmin.$executeRawUnsafe("ALTER TABLE MailMessage ADD CONSTRAINT mail_test_refuse_marked CHECK (subject NOT LIKE '%refuse-me%')");
    const db = createMailWorkerDatabase(process.env.MAIL_WORKER_DATABASE_URL);
    const output: string[] = [];
    const capture = (chunk: unknown) => output.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
    for (const stream of [process.stdout, process.stderr]) {
      vi.spyOn(stream, "write").mockImplementation(((chunk: unknown) => (capture(chunk), true)) as typeof stream.write);
    }
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => capture(args.map(String).join(" ")));
    }
    try {
      const mailboxId = await seedMailbox();
      const copy = mail(3, 1, { messageId: "<copy-secret@example.com>", subject: "Board minutes copy", from: "Erin Board <erin.board@example.com>" });
      imap.folder("INBOX").push(
        mail(1, 2, { subject: "Salary refuse-me review", from: "Frank Salary <frank.salary@example.com>", body: "figure 4242" }),
        // This copy's header as the server reads it has no Message-ID, so only the insert finds it stored already.
        { ...copy, uid: 2, messageId: null },
        copy,
      );
      imap.folder("Sent", "\\Sent");

      expect(await syncMailboxOnce(deps({ db }), mailboxId)).toEqual({ outcome: "synced", inserted: 1, placeholders: 1, duplicates: 1 });
      const printed = output.join("\n");
      expect(printed).toContain("stored_as_placeholder");
      // Nothing from Prisma at all: its error text can quote what it was given.
      expect(printed).not.toMatch(/prisma|invocation|constraint/iu);
      for (const forbidden of ["Salary", "refuse-me", "frank", "4242", "Board", "erin", "copy-secret", "@example.com", "Message-ID"]) {
        expect(printed).not.toContain(forbidden);
      }
    } finally {
      vi.restoreAllMocks();
      await db.$disconnect();
      await mailAdmin.$executeRawUnsafe("ALTER TABLE MailMessage DROP CHECK mail_test_refuse_marked");
    }
  });

  it("no log line carries a subject, an address or body text", async () => {
    const lines: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg, (_key, value) => (typeof value === "bigint" ? value.toString() : value)))).join(" "));
      });
    }
    const mailboxId = await seedMailbox();
    const secretBits = { subject: "Quarterly payroll adjustments", from: "Carol Payroll <carol.payroll@example.com>", body: "The confidential figure is 98765." };
    imap.folder("INBOX").push(mail(1, 1, secretBits), mail(2, 0.5, { source: Buffer.from("garbage without headers") }));
    imap.folder("Sent", "\\Sent").push(mail(1, 1, { from: ADDRESS, to: "dave.outside@example.com", subject: secretBits.subject }));

    await syncMailboxOnce(deps(), mailboxId);
    imap.connectResults = ["auth_failed"];
    await syncMailboxOnce(deps(), mailboxId);
    vaultState.destroyFails = true;
    await mailAdmin.mailbox.update({ where: { id: mailboxId }, data: { status: "PENDING_VERIFY", retiredCredentialRef: "ref-old" } });
    await syncMailboxOnce(deps(), mailboxId);

    expect(lines.length).toBeGreaterThan(0);
    const output = lines.join("\n");
    for (const forbidden of ["Quarterly", "payroll", "98765", "@example.com", "alice", "dave", SECRET, "ref-old", "ref-alice"]) {
      expect(output).not.toContain(forbidden);
    }
    expect(output).toContain(mailboxId);
  });
});
