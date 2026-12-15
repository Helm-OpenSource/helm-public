import { Prisma, type PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getMailMessageBody, getMailThread, listMailThreads, listReadableMailboxes } from "./access";
import { closeMailTestClients, mailMysqlConfigured, mailTestClients, type MailTestClients } from "./testing/mysql-fixture";

/**
 * The least-privilege matrix (least-privilege-matrix.json) enforced by a real MySQL. The fixture identities hold
 * exactly the rendered grants, applied by root after the migrations and before the tests:
 *
 *   scripts/member-mail-mysql-local.sh -- bash -c 'set -euo pipefail
 *     npx tsx prisma/setup-db.ts prepare
 *     npx tsx scripts/mail-grant-fixture.ts "$MAIL_MYSQL_MAIN_DATABASE" "$HELM_MEMBER_MAIL_DATABASE" 127.0.0.1 |
 *       mysql --defaults-extra-file="$MAIL_MYSQL_ROOT_DEFAULTS_FILE" --batch
 *     npm run test:mail:mysql'
 *
 * CI does the same in the member-mail-mysql job (users at '%'). The expected denials are written out here, not read
 * from the matrix, so widening the matrix turns these tests red.
 */
const describeMysql = mailMysqlConfigured() ? describe.sequential : describe.skip;

const MAIL_TABLES = ["MailAttachment", "MailMessageBody", "MailMessage", "MailboxFolderState", "MailboxAccess", "Mailbox"];
const TABLE_ACCESS_DENIED = "1142";

/** MySQL errno of a failed raw statement (Prisma reports it as meta.code on P2010), or null when it succeeded. */
async function errnoOf(statement: Promise<unknown>): Promise<string | null> {
  try {
    await statement;
    return null;
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      const code = (error.meta as { code?: unknown } | undefined)?.code;
      if (code !== undefined) return String(code);
    }
    return `unclassified: ${error instanceof Error ? error.message : String(error)}`;
  }
}

describeMysql("member mail least-privilege matrix on MySQL", () => {
  let clients: MailTestClients | undefined;
  let admin: PrismaClient;
  let mailAdmin: PrismaClient;
  let tables: MailTestClients["tables"];
  let web: PrismaClient;
  let worker: PrismaClient;
  let bystander: PrismaClient;
  let workspaceId: string;

  beforeAll(async () => {
    ({ admin, web, worker, bystander, mailAdmin, tables } = clients = mailTestClients());
    // AuditLog rows reference a workspace; the fixture identities never touch Workspace themselves.
    ({ id: workspaceId } = await admin.workspace.create({
      data: { name: "Mail least-privilege fixture", slug: `mail-least-privilege-${Date.now()}` },
    }));
  });

  beforeEach(async () => {
    for (const table of MAIL_TABLES) await mailAdmin.$executeRawUnsafe(`DELETE FROM \`${table}\``);
    await admin.$executeRaw`DELETE FROM AuditLog WHERE workspaceId = ${workspaceId}`;
  });

  afterAll(async () => {
    if (workspaceId) await admin.workspace.delete({ where: { id: workspaceId } });
    await closeMailTestClients(clients ?? {});
  });

  const insertMailbox = (db: PrismaClient, id: string, owner: string) => db.$executeRaw`INSERT INTO ${tables.Mailbox}
    (id, workspaceId, kind, address, ownerUserId, status, consentVersion, consentAt, consentByUserId, updatedAt)
    VALUES (${id}, ${workspaceId}, 'PERSONAL', ${`${owner}@example.com`}, ${owner}, 'PENDING_VERIFY', 'v1', NOW(3), ${owner}, NOW(3))`;
  const insertAccess = (db: PrismaClient, id: string, mailboxId: string, userId: string) => db.$executeRaw`
    INSERT INTO ${tables.MailboxAccess} (id, mailboxId, userId, grantedByUserId) VALUES (${id}, ${mailboxId}, ${userId}, ${userId})`;
  const insertFolderState = (db: PrismaClient, id: string, folderRole: string) => db.$executeRaw`
    INSERT INTO ${tables.MailboxFolderState} (id, mailboxId, folderRole, folderPath, uidValidity, updatedAt)
    VALUES (${id}, 'mbx-1', ${folderRole}, ${folderRole}, 1, NOW(3))`;
  const insertMessage = (db: PrismaClient, id: string, uid: number) => db.$executeRaw`INSERT INTO ${tables.MailMessage}
    (id, workspaceId, mailboxId, folderRole, uidValidity, uid, threadKey, subject, toJson, ccJson, receivedAt,
     direction, sizeBytes, bodyState)
    VALUES (${id}, ${workspaceId}, 'mbx-1', 'INBOX', 1, ${uid}, ${"0".repeat(64)}, 'subject', '[]', '[]', NOW(3),
     'INBOUND', 10, 'STORED')`;
  const insertBody = (db: PrismaClient, messageId: string) => db.$executeRaw`
    INSERT INTO ${tables.MailMessageBody} (messageId, textBody, bytes) VALUES (${messageId}, 'text', 4)`;
  const insertAttachment = (db: PrismaClient, id: string, messageId: string) => db.$executeRaw`
    INSERT INTO ${tables.MailAttachment} (id, messageId, filename, contentType, sizeBytes)
    VALUES (${id}, ${messageId}, 'a.pdf', 'application/pdf', 1)`;
  const insertAudit = (db: PrismaClient, id: string, actionType: string) => db.$executeRaw`
    INSERT INTO AuditLog (id, workspaceId, actor, actorType, actionType, targetType, targetId, summary, payload)
    VALUES (${id}, ${workspaceId}, 'mail', 'SYSTEM', ${actionType}, 'Mailbox', 'mbx-1', ${actionType}, '{"ref":"fixture-ref"}')`;

  /**
   * One mailbox owned by user-1 with a roster row, an INBOX state and one message with its body and attachment.
   * The admin only creates what the worker may not; everything the sync writes is written by the worker itself.
   */
  async function seedMailbox() {
    for (const statement of [
      insertMailbox(admin, "mbx-1", "user-1"),
      insertAccess(admin, "acc-1", "mbx-1", "user-1"),
      insertFolderState(worker, "fs-1", "INBOX"),
      insertMessage(worker, "msg-1", 1),
      insertBody(worker, "msg-1"),
      insertAttachment(worker, "att-1", "msg-1"),
    ]) expect(await errnoOf(statement)).toBeNull();
  }

  /** The qualified name, for statements the fixture identities send as text. */
  const qualified = (table: string) => tables[table as keyof typeof tables].sql;

  async function countRows(table: string): Promise<number> {
    const [{ n }] = await mailAdmin.$queryRawUnsafe<Array<{ n: bigint }>>(`SELECT COUNT(*) AS n FROM \`${table}\``);
    return Number(n);
  }

  it("the web identity cannot write or delete any message, body or attachment", async () => {
    await seedMailbox();
    const cases = [
      { table: "MailMessage", key: "id", seeded: "msg-1", insert: () => insertMessage(web, "msg-2", 2), update: `UPDATE ${qualified("MailMessage")} SET bodyState = 'PURGED'` },
      { table: "MailMessageBody", key: "messageId", seeded: "msg-1", insert: () => insertBody(web, "msg-2"), update: `UPDATE ${qualified("MailMessageBody")} SET truncated = 1` },
      { table: "MailAttachment", key: "id", seeded: "att-1", insert: () => insertAttachment(web, "att-2", "msg-1"), update: `UPDATE ${qualified("MailAttachment")} SET sizeBytes = 2` },
    ];
    for (const { table, key, seeded, insert, update } of cases) {
      // Positive control: the same identity reads the row it may not change.
      const rows = await web.$queryRawUnsafe<Array<Record<string, string>>>(`SELECT \`${key}\` AS k FROM ${qualified(table)}`);
      expect(rows.map((row) => row.k), table).toEqual([seeded]);
      expect(await errnoOf(insert()), `${table} INSERT`).toBe(TABLE_ACCESS_DENIED);
      expect(await errnoOf(web.$executeRawUnsafe(update)), `${table} UPDATE`).toBe(TABLE_ACCESS_DENIED);
      expect(await errnoOf(web.$executeRawUnsafe(`DELETE FROM ${qualified(table)}`)), `${table} DELETE`).toBe(TABLE_ACCESS_DENIED);
      expect(await countRows(table), table).toBe(1);
    }
  });

  it("the web identity cannot read folder state", async () => {
    await seedMailbox();
    expect(await worker.$queryRaw`SELECT id FROM ${tables.MailboxFolderState}`).toEqual([{ id: "fs-1" }]);
    expect(await errnoOf(web.$queryRaw`SELECT id FROM ${tables.MailboxFolderState}`)).toBe(TABLE_ACCESS_DENIED);
    expect(await errnoOf(insertFolderState(web, "fs-2", "SENT"))).toBe(TABLE_ACCESS_DENIED);
    expect(await errnoOf(web.$executeRaw`UPDATE ${tables.MailboxFolderState} SET lastUid = 9`)).toBe(TABLE_ACCESS_DENIED);
    expect(await errnoOf(web.$executeRaw`DELETE FROM ${tables.MailboxFolderState}`)).toBe(TABLE_ACCESS_DENIED);
    expect(await countRows("MailboxFolderState")).toBe(1);
  });

  it("the worker identity cannot create a mailbox or a roster entry", async () => {
    expect(await errnoOf(insertMailbox(worker, "mbx-1", "user-1"))).toBe(TABLE_ACCESS_DENIED);
    // Positive control: the very same rows are valid, and connecting them is the web identity's job.
    expect(await errnoOf(insertMailbox(web, "mbx-1", "user-1"))).toBeNull();
    expect(await errnoOf(insertAccess(worker, "acc-1", "mbx-1", "user-1"))).toBe(TABLE_ACCESS_DENIED);
    expect(await errnoOf(insertAccess(web, "acc-1", "mbx-1", "user-1"))).toBeNull();
    expect(await errnoOf(worker.$executeRaw`UPDATE ${tables.MailboxAccess} SET canRead = 0`)).toBe(TABLE_ACCESS_DENIED);
    expect([await countRows("Mailbox"), await countRows("MailboxAccess")]).toEqual([1, 1]);
  });

  it("the worker cannot rewrite a stored body or attachment", async () => {
    await seedMailbox();
    expect(await errnoOf(worker.$executeRaw`UPDATE ${tables.MailMessageBody} SET truncated = 1`), "MailMessageBody UPDATE").toBe(TABLE_ACCESS_DENIED);
    expect(await errnoOf(worker.$executeRaw`UPDATE ${tables.MailAttachment} SET sizeBytes = 2`), "MailAttachment UPDATE").toBe(TABLE_ACCESS_DENIED);
    // Positive control: the header row next to them is the worker's to update.
    expect(await errnoOf(worker.$executeRaw`UPDATE ${tables.MailMessage} SET hasAttachments = 1`)).toBeNull();
    expect(await mailAdmin.$queryRaw`SELECT b.truncated, a.sizeBytes FROM MailMessageBody b JOIN MailAttachment a ON a.messageId = b.messageId`)
      .toEqual([{ truncated: 0, sizeBytes: 1 }]);
  });

  it("no fixture identity can alter or drop a mail table", async () => {
    for (const [name, db] of [["web", web], ["worker", worker]] as const) {
      for (const table of MAIL_TABLES) {
        for (const statement of [
          `ALTER TABLE ${qualified(table)} ADD COLUMN fixtureProbe INT NULL`,
          `CREATE INDEX fixture_probe_idx ON ${qualified(table)} (\`${table === "MailMessageBody" ? "messageId" : "id"}\`)`,
          `TRUNCATE TABLE ${qualified(table)}`,
          `DROP TABLE ${qualified(table)}`,
        ]) {
          expect(await errnoOf(db.$executeRawUnsafe(statement)), `${name}: ${statement}`).toBe(TABLE_ACCESS_DENIED);
        }
      }
    }
    for (const table of MAIL_TABLES) expect(await countRows(table), table).toBe(0);
  });

  it("access reads run under the web identity", async () => {
    await seedMailbox();
    // A second member's mailbox with a message in the same thread key.
    for (const statement of [
      insertMailbox(admin, "mbx-2", "user-2"),
      insertAccess(admin, "acc-2", "mbx-2", "user-2"),
      worker.$executeRaw`INSERT INTO ${tables.MailMessage}
        (id, workspaceId, mailboxId, folderRole, uidValidity, uid, threadKey, subject, toJson, ccJson, receivedAt,
         direction, sizeBytes, bodyState)
        VALUES ('msg-other', ${workspaceId}, 'mbx-2', 'INBOX', 1, 1, ${"0".repeat(64)}, 'other', '[]', '[]', NOW(3),
         'INBOUND', 10, 'STORED')`,
      insertBody(worker, "msg-other"),
    ]) expect(await errnoOf(statement)).toBeNull();

    // The access module through the web client, which holds exactly the rendered grants and nothing else.
    const viewer = { workspaceId, userId: "user-1" };
    const threadKey = "0".repeat(64);
    expect((await listReadableMailboxes(web, viewer)).map((mailbox) => mailbox.id)).toEqual(["mbx-1"]);
    expect((await listMailThreads(web, viewer, { mailboxId: "mbx-1" }))?.threads.map((thread) => thread.threadKey)).toEqual([threadKey]);
    const thread = await getMailThread(web, viewer, { mailboxId: "mbx-1", threadKey });
    expect(thread?.messages.map((message) => [message.id, message.attachments.map((attachment) => attachment.id)])).toEqual([["msg-1", ["att-1"]]]);
    expect(await getMailMessageBody(web, viewer, { messageId: "msg-1" })).toEqual({ bodyState: "STORED", text: "text", truncated: false });

    // The other member's mailbox, thread and message are invisible to the same viewer.
    expect(await listMailThreads(web, viewer, { mailboxId: "mbx-2" })).toBeNull();
    expect(await getMailThread(web, viewer, { mailboxId: "mbx-2", threadKey })).toBeNull();
    expect(await getMailMessageBody(web, viewer, { messageId: "msg-other" })).toBeNull();
  });

  it("the web identity can read what the access module reads", async () => {
    await seedMailbox();
    expect(await web.$queryRaw`
      SELECT m.id AS mailboxId, msg.id AS messageId, b.textBody, a.filename
      FROM ${tables.Mailbox} m
      JOIN ${tables.MailboxAccess} acc ON acc.mailboxId = m.id AND acc.userId = 'user-1' AND acc.canRead = 1
      JOIN ${tables.MailMessage} msg ON msg.mailboxId = m.id
      JOIN ${tables.MailMessageBody} b ON b.messageId = msg.id
      JOIN ${tables.MailAttachment} a ON a.messageId = msg.id
      WHERE m.workspaceId = ${workspaceId} AND m.status <> 'DISCONNECTING'`)
      .toEqual([{ mailboxId: "mbx-1", messageId: "msg-1", textBody: "text", filename: "a.pdf" }]);
  });

  it("the web identity cannot change a roster entry", async () => {
    await seedMailbox();
    // Positive control: the web identity reads the roster row it may not change.
    expect(await web.$queryRaw`SELECT id, canRead FROM ${tables.MailboxAccess}`).toEqual([{ id: "acc-1", canRead: 1 }]);
    expect(await errnoOf(web.$executeRaw`UPDATE ${tables.MailboxAccess} SET canRead = 0 WHERE id = 'acc-1'`)).toBe(TABLE_ACCESS_DENIED);
    expect(await mailAdmin.$queryRaw`SELECT id, canRead FROM MailboxAccess`).toEqual([{ id: "acc-1", canRead: 1 }]);
  });

  it("only the worker reads membership, and it cannot write it", async () => {
    // Membership has database foreign keys to User and Workspace, so the rows the worker may not write are valid ones.
    const suffix = Date.now().toString(36);
    const [member, newcomer] = await Promise.all(["member", "newcomer"].map((name) =>
      admin.user.create({ data: { email: `mail-lp-${name}-${suffix}@example.com`, name } })));
    try {
      const { id: membershipId } = await admin.membership.create({ data: { workspaceId, userId: member.id, role: "MEMBER" } });
      expect(await worker.$queryRaw`SELECT id, role FROM Membership WHERE workspaceId = ${workspaceId}`)
        .toEqual([{ id: membershipId, role: "MEMBER" }]);
      expect(await errnoOf(web.$queryRaw`SELECT COUNT(*) FROM Membership`)).toBe(TABLE_ACCESS_DENIED);
      expect(await errnoOf(worker.$executeRaw`INSERT INTO Membership (id, workspaceId, userId, role, updatedAt)
        VALUES ('mem-2', ${workspaceId}, ${newcomer.id}, 'MEMBER', NOW(3))`), "Membership INSERT").toBe(TABLE_ACCESS_DENIED);
      expect(await errnoOf(worker.$executeRaw`UPDATE Membership SET role = 'OWNER' WHERE id = ${membershipId}`), "Membership UPDATE")
        .toBe(TABLE_ACCESS_DENIED);
      expect(await errnoOf(worker.$executeRaw`DELETE FROM Membership WHERE id = ${membershipId}`), "Membership DELETE")
        .toBe(TABLE_ACCESS_DENIED);
      expect(await admin.$queryRaw`SELECT id, role FROM Membership WHERE workspaceId = ${workspaceId}`)
        .toEqual([{ id: membershipId, role: "MEMBER" }]);
    } finally {
      await admin.membership.deleteMany({ where: { workspaceId } });
      await admin.user.deleteMany({ where: { id: { in: [member.id, newcomer.id] } } });
    }
  });

  it("the worker syncs, retires bodies and purges a disconnected mailbox completely, and the web never deletes one", async () => {
    await seedMailbox();
    // Sync: lease the mailbox, write a message with body and attachment, advance the folder watermark.
    expect(await errnoOf(worker.$executeRaw`UPDATE ${tables.Mailbox} SET leaseOwner = 'w', lastSyncAttemptAt = NOW(3), updatedAt = NOW(3)`)).toBeNull();
    for (const statement of [insertMessage(worker, "msg-2", 2), insertBody(worker, "msg-2"), insertAttachment(worker, "att-2", "msg-2"),
      worker.$executeRaw`UPDATE ${tables.MailboxFolderState} SET lastUid = 2, updatedAt = NOW(3)`]) expect(await errnoOf(statement)).toBeNull();
    // Retention: a body past its year goes, the header stays and says so.
    expect(await errnoOf(worker.$executeRaw`DELETE FROM ${tables.MailMessageBody} WHERE messageId = 'msg-1'`)).toBeNull();
    expect(await errnoOf(worker.$executeRaw`UPDATE ${tables.MailMessage} SET bodyState = 'PURGED' WHERE id = 'msg-1'`)).toBeNull();
    // Disconnect: the web marks it, only the worker removes rows.
    expect(await errnoOf(web.$executeRaw`UPDATE ${tables.Mailbox} SET status = 'DISCONNECTING', disconnectRequestedAt = NOW(3), updatedAt = NOW(3)`)).toBeNull();
    expect(await errnoOf(web.$executeRaw`DELETE FROM ${tables.Mailbox}`)).toBe(TABLE_ACCESS_DENIED);
    expect(await errnoOf(web.$executeRaw`DELETE FROM ${tables.MailboxAccess}`)).toBe(TABLE_ACCESS_DENIED);
    for (const table of MAIL_TABLES) {
      expect(await errnoOf(worker.$executeRawUnsafe(`DELETE FROM ${qualified(table)}`)), table).toBeNull();
      expect(await countRows(table), table).toBe(0);
    }
  });

  it("a transaction that changes a mailbox and writes its audit row rolls back on both sides", async () => {
    await seedMailbox();
    // One connection reaches the mail table by its qualified name and AuditLog by its own: in the separate layout these
    // are two databases, and the rollback must still take back both writes.
    await expect(web.$transaction(async (tx) => {
      expect(await tx.$executeRaw`UPDATE ${tables.Mailbox} SET status = 'DISCONNECTING', updatedAt = NOW(3) WHERE id = 'mbx-1'`).toBe(1);
      expect(await insertAudit(tx as PrismaClient, "audit-rollback", "MAILBOX_DISCONNECT_REQUESTED")).toBe(1);
      expect(await tx.$queryRaw`SELECT status FROM ${tables.Mailbox} WHERE id = 'mbx-1'`).toEqual([{ status: "DISCONNECTING" }]);
      throw new Error("abort after both writes");
    })).rejects.toThrow("abort after both writes");
    expect(await mailAdmin.$queryRaw`SELECT status FROM Mailbox WHERE id = 'mbx-1'`).toEqual([{ status: "PENDING_VERIFY" }]);
    expect(await admin.$queryRaw`SELECT COUNT(*) AS n FROM AuditLog WHERE id = 'audit-rollback'`).toEqual([{ n: 0n }]);
  });

  // Only the separate layout has a second database to keep out of reach; the fixture refuses a run whose database
  // names do not match the layout it was told, so this cannot pass by quietly running on one database.
  const separateOnly = process.env.MAIL_MYSQL_LAYOUT === "separate" ? it : it.skip;

  separateOnly("an account that may read the whole main database reads none of the mail tables", async () => {
    await seedMailbox();
    // Positive control: the account reads the main database, the mail tables' empty namesakes included.
    expect(await errnoOf(bystander.$queryRaw`SELECT COUNT(*) AS n FROM Workspace`)).toBeNull();
    for (const table of MAIL_TABLES) {
      expect(await bystander.$queryRawUnsafe(`SELECT COUNT(*) AS n FROM \`${table}\``), `main ${table}`).toEqual([{ n: 0n }]);
      expect(await errnoOf(bystander.$queryRawUnsafe(`SELECT * FROM ${qualified(table)}`)), table).toBe(TABLE_ACCESS_DENIED);
    }
    // Nor does it learn the mail tables' names from the server's catalogue.
    const mailDatabase = /^`([^`]+)`/u.exec(tables.Mailbox.sql)![1];
    expect(await bystander.$queryRaw`SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${mailDatabase}`).toEqual([]);
  });

  separateOnly("the runtime identities hold nothing on the main database's empty namesakes of the mail tables", async () => {
    for (const [name, db] of [["web", web], ["worker", worker]] as const) {
      for (const table of MAIL_TABLES) {
        for (const statement of [
          `SELECT COUNT(*) FROM \`${table}\``,
          `INSERT INTO \`${table}\` (\`${table === "MailMessageBody" ? "messageId" : "id"}\`) VALUES ('namesake')`,
          `UPDATE \`${table}\` SET \`${table === "MailMessageBody" ? "messageId" : "id"}\` = 'namesake'`,
          `DELETE FROM \`${table}\``,
        ]) {
          expect(await errnoOf(db.$executeRawUnsafe(statement)), `${name}: ${statement}`).toBe(TABLE_ACCESS_DENIED);
        }
      }
    }
  });

  it("an orphaned credential is recorded by the web identity and cleared by the worker in the audit log", async () => {
    expect(await errnoOf(insertAudit(web, "audit-1", "mail_credential_orphaned"))).toBeNull();
    expect(await worker.$queryRaw`
      SELECT id, payload FROM AuditLog WHERE workspaceId = ${workspaceId} AND actionType = 'mail_credential_orphaned'`)
      .toEqual([{ id: "audit-1", payload: '{"ref":"fixture-ref"}' }]);
    expect(await errnoOf(insertAudit(worker, "audit-2", "mail_credential_orphan_destroyed"))).toBeNull();
    expect(await web.$queryRaw`SELECT COUNT(*) AS n FROM AuditLog WHERE workspaceId = ${workspaceId}`).toEqual([{ n: 2n }]);
    // Audit rows are append-only for both identities.
    for (const db of [web, worker]) {
      expect(await errnoOf(db.$executeRaw`UPDATE AuditLog SET summary = 'x' WHERE id = 'audit-1'`)).toBe(TABLE_ACCESS_DENIED);
      expect(await errnoOf(db.$executeRaw`DELETE FROM AuditLog WHERE id = 'audit-1'`)).toBe(TABLE_ACCESS_DENIED);
    }
  });
});
