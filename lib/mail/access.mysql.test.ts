import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getMailMessageBody, getMailThread, listMailThreads, listReadableMailboxes } from "./access";
import { closeMailTestClients, mailMysqlConfigured, mailTestClients, type MailTestClients } from "./testing/mysql-fixture";
import type { MailViewer } from "./types";

/**
 * The access module's authorisation matrix on a disposable MySQL (see lib/mail/testing/mysql-fixture.ts). Every
 * function under test runs through the web identity with exactly its least-privilege grants; the admin client only
 * seeds rows. Root applies the grants first:
 *
 *   scripts/member-mail-mysql-local.sh -- bash -c 'set -euo pipefail
 *     npx tsx prisma/setup-db.ts prepare
 *     npx tsx scripts/mail-grant-fixture.ts "$MAIL_MYSQL_MAIN_DATABASE" "$HELM_MEMBER_MAIL_DATABASE" 127.0.0.1 |
 *       mysql --defaults-extra-file="$MAIL_MYSQL_ROOT_DEFAULTS_FILE" --batch
 *     npm run test:mail:mysql'
 */
const describeMysql = mailMysqlConfigured() ? describe.sequential : describe.skip;

const MAIL_TABLES = ["MailAttachment", "MailMessageBody", "MailMessage", "MailboxFolderState", "MailboxAccess", "Mailbox"];
const BASE_TIME = Date.parse("2026-11-01T00:00:00.000Z");

/** A 64-character thread key, as the sync writes them. */
const key = (n: number) => n.toString(16).padStart(64, "0");
const minutesBefore = (minutes: number) => new Date(BASE_TIME - minutes * 60_000);

describeMysql("member mail access module on MySQL", () => {
  let clients: MailTestClients | undefined;
  let admin: PrismaClient;
  let mailAdmin: PrismaClient;
  let tables: MailTestClients["tables"];
  let web: PrismaClient;
  let workspaceId: string;
  let otherWorkspaceId: string;
  const users: Record<"alice" | "bob" | "owner" | "admin", string> = { alice: "", bob: "", owner: "", admin: "" };
  const viewer = (user: keyof typeof users, workspace = workspaceId): MailViewer => ({ workspaceId: workspace, userId: users[user] });

  beforeAll(async () => {
    ({ admin, web, mailAdmin, tables } = clients = mailTestClients());
    const suffix = Date.now().toString(36);
    ({ id: workspaceId } = await admin.workspace.create({ data: { name: "Mail access fixture", slug: `mail-access-${suffix}` } }));
    ({ id: otherWorkspaceId } = await admin.workspace.create({ data: { name: "Mail access other", slug: `mail-access-other-${suffix}` } }));
    for (const name of Object.keys(users) as Array<keyof typeof users>) {
      ({ id: users[name] } = await admin.user.create({ data: { email: `${name}-${suffix}@example.com`, name } }));
    }
    const roles = { alice: "MEMBER", bob: "MEMBER", owner: "OWNER", admin: "ADMIN" } as const;
    for (const name of Object.keys(users) as Array<keyof typeof users>) {
      await admin.membership.create({ data: { workspaceId, userId: users[name], role: roles[name] } });
    }
  });

  beforeEach(async () => {
    for (const table of MAIL_TABLES) await mailAdmin.$executeRawUnsafe(`DELETE FROM \`${table}\``);
  });

  afterAll(async () => {
    if (admin) {
      for (const table of MAIL_TABLES) await mailAdmin.$executeRawUnsafe(`DELETE FROM \`${table}\``);
      const ids = Object.values(users).filter(Boolean);
      await admin.membership.deleteMany({ where: { userId: { in: ids } } });
      await admin.user.deleteMany({ where: { id: { in: ids } } });
      await admin.workspace.deleteMany({ where: { id: { in: [workspaceId, otherWorkspaceId].filter(Boolean) } } });
    }
    await closeMailTestClients(clients ?? {});
  });

  function insertMailbox(id: string, options: { owner?: string; kind?: "PERSONAL" | "SHARED"; workspace?: string; status?: string }) {
    const kind = options.kind ?? "PERSONAL";
    const owner = kind === "PERSONAL" ? options.owner! : null;
    return mailAdmin.$executeRaw`INSERT INTO Mailbox
      (id, workspaceId, kind, address, ownerUserId, status, credentialRef, consentVersion, consentAt, consentByUserId,
       lastSyncAt, updatedAt)
      VALUES (${id}, ${options.workspace ?? workspaceId}, ${kind}, ${`${id}@example.com`}, ${owner},
       ${options.status ?? "ACTIVE"}, 'fixture-ref', 'v1', NOW(3), ${owner ?? users.owner}, ${new Date(BASE_TIME)}, NOW(3))`;
  }
  const grant = (mailboxId: string, user: keyof typeof users, canRead = true) => mailAdmin.$executeRaw`
    INSERT INTO MailboxAccess (id, mailboxId, userId, canRead, grantedByUserId)
    VALUES (${`acc-${mailboxId}-${user}`}, ${mailboxId}, ${users[user]}, ${canRead}, ${users[user]})`;

  type MessageSeed = {
    id: string; mailboxId: string; threadKey: string; receivedAt: Date; subject?: string; folderRole?: "INBOX" | "SENT";
    rfcMessageIdHash?: string | null; hasAttachments?: boolean; bodyState?: string; workspace?: string;
  };
  let nextUid = 1;
  function insertMessage(seed: MessageSeed) {
    const outbound = seed.folderRole === "SENT";
    return mailAdmin.$executeRaw`INSERT INTO MailMessage
      (id, workspaceId, mailboxId, folderRole, uidValidity, uid, rfcMessageIdHash, threadKey, subject, fromName,
       fromAddress, toJson, ccJson, sentAt, receivedAt, direction, hasAttachments, sizeBytes, bodyState)
      VALUES (${seed.id}, ${seed.workspace ?? workspaceId}, ${seed.mailboxId}, ${seed.folderRole ?? "INBOX"}, 1, ${nextUid++},
       ${seed.rfcMessageIdHash ?? null}, ${seed.threadKey}, ${seed.subject ?? `subject ${seed.id}`}, ${`sender ${seed.id}`},
       ${`${seed.id}@example.com`}, ${JSON.stringify([{ name: null, address: "to@example.com" }])},
       ${JSON.stringify([{ name: "Copy", address: "cc@example.com" }])}, ${seed.receivedAt}, ${seed.receivedAt},
       ${outbound ? "OUTBOUND" : "INBOUND"}, ${seed.hasAttachments ?? false}, 100, ${seed.bodyState ?? "STORED"})`;
  }
  const insertBody = (messageId: string, text: string, truncated = false) => mailAdmin.$executeRaw`
    INSERT INTO MailMessageBody (messageId, textBody, truncated, bytes) VALUES (${messageId}, ${text}, ${truncated}, ${text.length})`;
  const insertAttachment = (id: string, messageId: string, filename = "a.pdf") => mailAdmin.$executeRaw`
    INSERT INTO MailAttachment (id, messageId, filename, contentType, sizeBytes) VALUES (${id}, ${messageId}, ${filename}, 'application/pdf', 7)`;

  /** A personal mailbox for `user` with one thread of one message, its body and one attachment. */
  async function seedPersonal(mailboxId: string, user: keyof typeof users, threadKey: string) {
    await insertMailbox(mailboxId, { owner: users[user] });
    await grant(mailboxId, user);
    await insertMessage({ id: `${mailboxId}-msg`, mailboxId, threadKey, receivedAt: minutesBefore(1), hasAttachments: true });
    await insertBody(`${mailboxId}-msg`, `body of ${mailboxId}`);
    await insertAttachment(`${mailboxId}-att`, `${mailboxId}-msg`);
  }

  /** Everything one viewer gets for one mailbox, thread and message through the four entry points. */
  async function readAll(who: MailViewer, mailboxId: string, threadKey: string, messageId: string) {
    return {
      mailboxes: (await listReadableMailboxes(web, who)).map((mailbox) => mailbox.id),
      threads: await listMailThreads(web, who, { mailboxId }),
      thread: await getMailThread(web, who, { mailboxId, threadKey }),
      body: await getMailMessageBody(web, who, { messageId }),
    };
  }
  const NOTHING = { mailboxes: [], threads: null, thread: null, body: null };

  it("a member cannot read another member's mailbox by any entry point", async () => {
    await seedPersonal("mbx-alice", "alice", key(1));
    await seedPersonal("mbx-bob", "bob", key(2));

    // Positive control: Bob reads his own mailbox through every entry point.
    const own = await readAll(viewer("bob"), "mbx-bob", key(2), "mbx-bob-msg");
    expect(own.mailboxes).toEqual(["mbx-bob"]);
    expect(own.threads?.threads.map((thread) => thread.threadKey)).toEqual([key(2)]);
    expect(own.thread?.messages.map((message) => message.id)).toEqual(["mbx-bob-msg"]);
    expect(own.body).toEqual({ bodyState: "STORED", text: "body of mbx-bob", truncated: false });

    const alice = await readAll(viewer("alice"), "mbx-bob", key(2), "mbx-bob-msg");
    expect(alice.mailboxes).toEqual(["mbx-alice"]);
    expect({ ...alice, mailboxes: [] }).toEqual(NOTHING);
  });

  it("owner and admin roles get no access to another member's personal mailbox", async () => {
    await seedPersonal("mbx-alice", "alice", key(1));
    for (const role of ["owner", "admin"] as const) {
      expect(await readAll(viewer(role), "mbx-alice", key(1), "mbx-alice-msg"), role).toEqual(NOTHING);
    }
    expect((await readAll(viewer("alice"), "mbx-alice", key(1), "mbx-alice-msg")).body?.text).toBe("body of mbx-alice");
  });

  it("a shared mailbox is readable on the roster and not off it", async () => {
    await insertMailbox("mbx-shared", { kind: "SHARED" });
    await grant("mbx-shared", "alice");
    await grant("mbx-shared", "owner", false);
    await insertMessage({ id: "shared-msg", mailboxId: "mbx-shared", threadKey: key(3), receivedAt: minutesBefore(1) });
    await insertBody("shared-msg", "shared body");

    const onRoster = await readAll(viewer("alice"), "mbx-shared", key(3), "shared-msg");
    expect(onRoster.mailboxes).toEqual(["mbx-shared"]);
    expect((await listReadableMailboxes(web, viewer("alice")))[0]).toMatchObject({ kind: "SHARED", isOwner: false });
    expect(onRoster.thread?.messages.map((message) => message.id)).toEqual(["shared-msg"]);
    expect(onRoster.body?.text).toBe("shared body");

    // Bob has no roster row; the owner's row has canRead off.
    for (const who of ["bob", "owner"] as const) {
      expect(await readAll(viewer(who), "mbx-shared", key(3), "shared-msg"), who).toEqual(NOTHING);
    }
  });

  it("removing a member from the roster stops access at once", async () => {
    await insertMailbox("mbx-shared", { kind: "SHARED" });
    await grant("mbx-shared", "alice");
    await insertMessage({ id: "shared-msg", mailboxId: "mbx-shared", threadKey: key(3), receivedAt: minutesBefore(1) });
    await insertBody("shared-msg", "shared body");
    expect((await readAll(viewer("alice"), "mbx-shared", key(3), "shared-msg")).body?.text).toBe("shared body");

    await mailAdmin.$executeRaw`UPDATE MailboxAccess SET canRead = FALSE WHERE mailboxId = 'mbx-shared'`;
    expect(await readAll(viewer("alice"), "mbx-shared", key(3), "shared-msg")).toEqual(NOTHING);

    await mailAdmin.$executeRaw`UPDATE MailboxAccess SET canRead = TRUE WHERE mailboxId = 'mbx-shared'`;
    expect((await readAll(viewer("alice"), "mbx-shared", key(3), "shared-msg")).body?.text).toBe("shared body");
    await mailAdmin.$executeRaw`DELETE FROM MailboxAccess WHERE mailboxId = 'mbx-shared'`;
    expect(await readAll(viewer("alice"), "mbx-shared", key(3), "shared-msg")).toEqual(NOTHING);
  });

  it("a roster row for someone other than the owner opens no personal mailbox", async () => {
    await seedPersonal("mbx-alice", "alice", key(1));
    // A stray roster row with canRead on Alice's personal mailbox, for Bob and for the workspace owner.
    await grant("mbx-alice", "bob");
    await grant("mbx-alice", "owner");
    for (const who of ["bob", "owner"] as const) {
      expect(await readAll(viewer(who), "mbx-alice", key(1), "mbx-alice-msg"), who).toEqual(NOTHING);
    }
    expect((await readAll(viewer("alice"), "mbx-alice", key(1), "mbx-alice-msg")).body?.text).toBe("body of mbx-alice");
  });

  it("a broken recipient list fails without echoing the stored value", async () => {
    await insertMailbox("mbx-alice", { owner: users.alice });
    await grant("mbx-alice", "alice");
    await insertMessage({ id: "m-broken", mailboxId: "mbx-alice", threadKey: key(1), receivedAt: minutesBefore(1) });
    for (const stored of ["broken leak@example.com", JSON.stringify({ leak: "leak@example.com" })]) {
      await mailAdmin.$executeRaw`UPDATE MailMessage SET toJson = ${stored} WHERE id = 'm-broken'`;
      const error = await getMailThread(web, viewer("alice"), { mailboxId: "mbx-alice", threadKey: key(1) }).then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(error, stored).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message, stored).toBe("mail message toJson is not an address list");
      expect(message, stored).not.toMatch(/leak|broken|example/);
      expect((error as Error).cause, stored).toBeUndefined();
    }
  });

  it("an id alone finds nothing", async () => {
    await seedPersonal("mbx-alice", "alice", key(1));
    await seedPersonal("mbx-bob", "bob", key(2));
    expect(await getMailMessageBody(web, viewer("alice"), { messageId: "mbx-bob-msg" })).toBeNull();
    // Alice's own mailbox id does not open Bob's thread key either.
    expect(await getMailThread(web, viewer("alice"), { mailboxId: "mbx-alice", threadKey: key(2) })).toBeNull();
    expect(await getMailMessageBody(web, viewer("alice"), { messageId: "no-such-message" })).toBeNull();
    expect(await listMailThreads(web, viewer("alice"), { mailboxId: "no-such-mailbox" })).toBeNull();
  });

  it("the same message delivered to two members is one row per mailbox and each sees only their own", async () => {
    const hash = "f".repeat(64);
    for (const [mailboxId, user] of [["mbx-alice", "alice"], ["mbx-bob", "bob"]] as const) {
      await insertMailbox(mailboxId, { owner: users[user] });
      await grant(mailboxId, user);
      await insertMessage({ id: `${mailboxId}-msg`, mailboxId, threadKey: key(7), receivedAt: minutesBefore(1), rfcMessageIdHash: hash });
      await insertBody(`${mailboxId}-msg`, `copy in ${mailboxId}`);
    }
    expect(await mailAdmin.$queryRaw`SELECT COUNT(*) AS n FROM MailMessage WHERE rfcMessageIdHash = ${hash}`).toEqual([{ n: 2n }]);

    for (const [mailboxId, user, other] of [["mbx-alice", "alice", "mbx-bob"], ["mbx-bob", "bob", "mbx-alice"]] as const) {
      const thread = await getMailThread(web, viewer(user), { mailboxId, threadKey: key(7) });
      expect(thread?.messages.map((message) => message.id), user).toEqual([`${mailboxId}-msg`]);
      expect((await listMailThreads(web, viewer(user), { mailboxId }))?.threads).toHaveLength(1);
      expect(await getMailThread(web, viewer(user), { mailboxId: other, threadKey: key(7) }), user).toBeNull();
      expect(await getMailMessageBody(web, viewer(user), { messageId: `${other}-msg` }), user).toBeNull();
      expect((await getMailMessageBody(web, viewer(user), { messageId: `${mailboxId}-msg` }))?.text).toBe(`copy in ${mailboxId}`);
    }
  });

  it("a mailbox being disconnected is unreadable even to its owner", async () => {
    await seedPersonal("mbx-alice", "alice", key(1));
    expect((await readAll(viewer("alice"), "mbx-alice", key(1), "mbx-alice-msg")).body?.text).toBe("body of mbx-alice");
    // The web identity itself marks the mailbox, as the disconnect request does.
    expect(await web.$executeRaw`UPDATE ${tables.Mailbox} SET status = 'DISCONNECTING', disconnectRequestedAt = NOW(3), updatedAt = NOW(3)
      WHERE id = 'mbx-alice'`).toBe(1);
    expect(await readAll(viewer("alice"), "mbx-alice", key(1), "mbx-alice-msg")).toEqual(NOTHING);
  });

  it("a viewer from another workspace finds nothing", async () => {
    await seedPersonal("mbx-alice", "alice", key(1));
    expect(await readAll(viewer("alice", otherWorkspaceId), "mbx-alice", key(1), "mbx-alice-msg")).toEqual(NOTHING);
    // A mailbox of the other workspace stays out of this workspace's view, roster row or not.
    await insertMailbox("mbx-elsewhere", { owner: users.alice, workspace: otherWorkspaceId });
    await grant("mbx-elsewhere", "alice");
    await insertMessage({ id: "elsewhere-msg", mailboxId: "mbx-elsewhere", threadKey: key(9), receivedAt: minutesBefore(1), workspace: otherWorkspaceId });
    const here = await readAll(viewer("alice"), "mbx-elsewhere", key(9), "elsewhere-msg");
    expect(here.mailboxes).toEqual(["mbx-alice"]);
    expect({ ...here, mailboxes: [] }).toEqual(NOTHING);
  });

  it("lists readable mailboxes with their sync state and never their credential", async () => {
    await seedPersonal("mbx-alice", "alice", key(1));
    await insertMailbox("mbx-shared", { kind: "SHARED", status: "AUTH_FAILED" });
    await grant("mbx-shared", "alice");
    await mailAdmin.$executeRaw`UPDATE Mailbox SET lastSyncErrorCode = 'auth_failed', lastSyncAt = NULL WHERE id = 'mbx-shared'`;
    expect(await listReadableMailboxes(web, viewer("alice"))).toEqual([
      { id: "mbx-alice", kind: "PERSONAL", address: "mbx-alice@example.com", status: "ACTIVE", lastSyncAt: new Date(BASE_TIME), lastSyncErrorCode: null, isOwner: true },
      { id: "mbx-shared", kind: "SHARED", address: "mbx-shared@example.com", status: "AUTH_FAILED", lastSyncAt: null, lastSyncErrorCode: "auth_failed", isOwner: false },
    ]);
  });

  it("a thread shows its messages oldest first with headers and attachments, summarised by its newest message", async () => {
    await insertMailbox("mbx-alice", { owner: users.alice });
    await grant("mbx-alice", "alice");
    await insertMessage({ id: "m-old", mailboxId: "mbx-alice", threadKey: key(1), receivedAt: minutesBefore(30), subject: "first", hasAttachments: true });
    await insertAttachment("att-old", "m-old");
    await insertMessage({ id: "m-new", mailboxId: "mbx-alice", threadKey: key(1), receivedAt: minutesBefore(5), subject: "Re: first", folderRole: "SENT" });
    await insertMessage({ id: "m-other", mailboxId: "mbx-alice", threadKey: key(2), receivedAt: minutesBefore(10), subject: "other" });

    const page = await listMailThreads(web, viewer("alice"), { mailboxId: "mbx-alice" });
    expect(page).toEqual({
      nextCursor: null,
      threads: [
        { threadKey: key(1), subject: "Re: first", fromName: "sender m-new", fromAddress: "m-new@example.com", direction: "OUTBOUND", lastReceivedAt: minutesBefore(5), messageCount: 2, hasAttachments: true },
        { threadKey: key(2), subject: "other", fromName: "sender m-other", fromAddress: "m-other@example.com", direction: "INBOUND", lastReceivedAt: minutesBefore(10), messageCount: 1, hasAttachments: false },
      ],
    });

    const thread = await getMailThread(web, viewer("alice"), { mailboxId: "mbx-alice", threadKey: key(1) });
    expect(thread).toEqual({
      mailboxId: "mbx-alice",
      threadKey: key(1),
      subject: "Re: first",
      messages: [
        {
          id: "m-old", folderRole: "INBOX", direction: "INBOUND", subject: "first", fromName: "sender m-old", fromAddress: "m-old@example.com",
          to: [{ name: null, address: "to@example.com" }], cc: [{ name: "Copy", address: "cc@example.com" }],
          sentAt: minutesBefore(30), receivedAt: minutesBefore(30), bodyState: "STORED",
          attachments: [{ id: "att-old", filename: "a.pdf", contentType: "application/pdf", sizeBytes: 7 }],
        },
        expect.objectContaining({ id: "m-new", folderRole: "SENT", direction: "OUTBOUND", attachments: [] }),
      ],
    });
  });

  it("a message's attachments come in the order of their names, ties broken by id, whatever ids they were given", async () => {
    await insertMailbox("mbx-alice", { owner: users.alice });
    await grant("mbx-alice", "alice");
    await insertMessage({ id: "m-1", mailboxId: "mbx-alice", threadKey: key(1), receivedAt: minutesBefore(1), hasAttachments: true });
    // Ids are random UUIDs: their order says nothing about the message.
    await insertAttachment("att-a", "m-1", "notes.txt");
    await insertAttachment("att-z", "m-1", "agenda.pdf");
    await insertAttachment("att-m", "m-1", "agenda.pdf");
    await insertAttachment("att-b", "m-1", "budget.xlsx");

    const thread = await getMailThread(web, viewer("alice"), { mailboxId: "mbx-alice", threadKey: key(1) });
    expect(thread!.messages[0].attachments.map(({ id, filename }) => [filename, id])).toEqual([
      ["agenda.pdf", "att-m"],
      ["agenda.pdf", "att-z"],
      ["budget.xlsx", "att-b"],
      ["notes.txt", "att-a"],
    ]);
  });

  it("a body reports purged and unparseable states without text", async () => {
    await insertMailbox("mbx-alice", { owner: users.alice });
    await grant("mbx-alice", "alice");
    await insertMessage({ id: "m-cut", mailboxId: "mbx-alice", threadKey: key(1), receivedAt: minutesBefore(1) });
    await insertBody("m-cut", "partial", true);
    await insertMessage({ id: "m-purged", mailboxId: "mbx-alice", threadKey: key(1), receivedAt: minutesBefore(2), bodyState: "PURGED" });
    await insertMessage({ id: "m-bad", mailboxId: "mbx-alice", threadKey: key(1), receivedAt: minutesBefore(3), bodyState: "PARSE_FAILED" });
    // Retention deletes the body row before it marks the header PURGED; in between the body is already gone.
    await insertMessage({ id: "m-retiring", mailboxId: "mbx-alice", threadKey: key(1), receivedAt: minutesBefore(4) });

    const read = (messageId: string) => getMailMessageBody(web, viewer("alice"), { messageId });
    expect(await read("m-cut")).toEqual({ bodyState: "STORED", text: "partial", truncated: true });
    expect(await read("m-purged")).toEqual({ bodyState: "PURGED", text: null, truncated: false });
    expect(await read("m-bad")).toEqual({ bodyState: "PARSE_FAILED", text: null, truncated: false });
    expect(await read("m-retiring")).toEqual({ bodyState: "PURGED", text: null, truncated: false });
  });

  it("threads page by 30 with a stable cursor", async () => {
    await insertMailbox("mbx-alice", { owner: users.alice });
    await grant("mbx-alice", "alice");
    // 105 threads; every three share a receivedAt so the cursor has to break ties on the thread key.
    for (let n = 1; n <= 105; n++) {
      await insertMessage({ id: `t${n}`, mailboxId: "mbx-alice", threadKey: key(n), receivedAt: minutesBefore(Math.floor(n / 3)) });
    }
    const expected = Array.from({ length: 105 }, (_, i) => i + 1)
      .sort((a, b) => Math.floor(a / 3) - Math.floor(b / 3) || b - a)
      .map(key);

    const seen: string[] = [];
    const sizes: number[] = [];
    let cursor: string | null = null;
    do {
      const page = await listMailThreads(web, viewer("alice"), { mailboxId: "mbx-alice", cursor });
      if (!page) throw new Error("mailbox unexpectedly unreadable");
      sizes.push(page.threads.length);
      seen.push(...page.threads.map((thread) => thread.threadKey));
      cursor = page.nextCursor;
    } while (cursor);
    expect(sizes).toEqual([30, 30, 30, 15]);
    expect(seen).toEqual(expected);

    // A thread arriving between pages lands on the first page; the next page neither repeats nor skips.
    const first = await listMailThreads(web, viewer("alice"), { mailboxId: "mbx-alice" });
    await insertMessage({ id: "t-late", mailboxId: "mbx-alice", threadKey: key(500), receivedAt: minutesBefore(-1) });
    const second = await listMailThreads(web, viewer("alice"), { mailboxId: "mbx-alice", cursor: first!.nextCursor });
    expect(second!.threads.map((thread) => thread.threadKey)).toEqual(expected.slice(30, 60));

    expect((await listMailThreads(web, viewer("alice"), { mailboxId: "mbx-alice", limit: 500 }))!.threads).toHaveLength(100);
    expect((await listMailThreads(web, viewer("alice"), { mailboxId: "mbx-alice", limit: 7 }))!.threads).toHaveLength(7);
    // A cursor that was not issued here finds nothing, like an unreadable mailbox.
    expect(await listMailThreads(web, viewer("alice"), { mailboxId: "mbx-alice", cursor: "not-a-cursor" })).toBeNull();
    const farFuture = Buffer.from(`999999999999999:${key(1)}`, "utf8").toString("base64url");
    expect(await listMailThreads(web, viewer("alice"), { mailboxId: "mbx-alice", cursor: farFuture })).toBeNull();
    await expect(listMailThreads(web, viewer("alice"), { mailboxId: "mbx-alice", limit: 0 })).rejects.toThrow(RangeError);
  });

  it("an empty readable mailbox lists no threads instead of nothing", async () => {
    await insertMailbox("mbx-alice", { owner: users.alice, status: "PENDING_VERIFY" });
    await grant("mbx-alice", "alice");
    expect(await listMailThreads(web, viewer("alice"), { mailboxId: "mbx-alice" })).toEqual({ threads: [], nextCursor: null });
  });
});
