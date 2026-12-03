import { Prisma, type PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { closeMailTestClients, mailMysqlConfigured, mailTestClients, type MailTestClients } from "./testing/mysql-fixture";

/**
 * Member mail tables on a disposable MySQL database (see lib/mail/testing/mysql-fixture.ts). test:mail:mysql also
 * runs the suites that act as the fixture identities, so root applies the least-privilege grants first:
 *
 *   scripts/member-mail-mysql-local.sh -- bash -c 'set -euo pipefail
 *     npx tsx prisma/setup-db.ts prepare
 *     npx tsx scripts/mail-grant-fixture.ts "$MAIL_MYSQL_MAIN_DATABASE" "$HELM_MEMBER_MAIL_DATABASE" 127.0.0.1 |
 *       mysql --defaults-extra-file="$MAIL_MYSQL_ROOT_DEFAULTS_FILE" --batch
 *     npm run test:mail:mysql'
 */
const describeMysql = mailMysqlConfigured() ? describe.sequential : describe.skip;

const MAIL_TABLES = ["MailAttachment", "MailMessageBody", "MailMessage", "MailboxFolderState", "MailboxAccess", "Mailbox"];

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

const CHECK_VIOLATION = "3819";
const DUPLICATE_KEY = "1062";

describeMysql("member mail tables on MySQL", () => {
  let clients: MailTestClients | undefined;
  let mailAdmin: PrismaClient;

  beforeAll(() => {
    ({ mailAdmin } = clients = mailTestClients());
  });

  beforeEach(async () => {
    for (const table of MAIL_TABLES) await mailAdmin.$executeRawUnsafe(`DELETE FROM \`${table}\``);
  });

  afterAll(async () => {
    await closeMailTestClients(clients ?? {});
  });

  type MailboxRow = { id: string; kind: string; address: string; ownerUserId: string | null; status: string };
  const personal = (over: Partial<MailboxRow> = {}): MailboxRow => ({
    id: "mbx-1", kind: "PERSONAL", address: "member@example.com", ownerUserId: "user-1", status: "PENDING_VERIFY", ...over,
  });

  function insertMailbox(row: MailboxRow) {
    return mailAdmin.$executeRaw`INSERT INTO Mailbox
      (id, workspaceId, kind, address, ownerUserId, status, consentVersion, consentAt, consentByUserId, updatedAt)
      VALUES (${row.id}, 'ws-1', ${row.kind}, ${row.address}, ${row.ownerUserId}, ${row.status}, 'v1', NOW(3), 'user-1', NOW(3))`;
  }

  type FolderRow = { id: string; folderRole: string };
  function insertFolderState(row: FolderRow) {
    return mailAdmin.$executeRaw`INSERT INTO MailboxFolderState (id, mailboxId, folderRole, folderPath, uidValidity, updatedAt)
      VALUES (${row.id}, 'mbx-1', ${row.folderRole}, 'INBOX', 1, NOW(3))`;
  }

  type MessageRow = { id: string; uid: number; folderRole: string; direction: string; bodyState: string };
  const message = (over: Partial<MessageRow> = {}): MessageRow => ({
    id: "msg-1", uid: 1, folderRole: "INBOX", direction: "INBOUND", bodyState: "STORED", ...over,
  });
  function insertMessage(row: MessageRow) {
    return mailAdmin.$executeRaw`INSERT INTO MailMessage
      (id, workspaceId, mailboxId, folderRole, uidValidity, uid, threadKey, subject, toJson, ccJson, receivedAt,
       direction, sizeBytes, bodyState)
      VALUES (${row.id}, 'ws-1', 'mbx-1', ${row.folderRole}, 1, ${row.uid}, ${"0".repeat(64)}, 'subject', '[]', '[]', NOW(3),
       ${row.direction}, 10, ${row.bodyState})`;
  }

  it("stores bodies and recipient lists in long text columns", async () => {
    const rows = await mailAdmin.$queryRaw<Array<{ tableName: string; columnName: string; dataType: string }>>`
      SELECT TABLE_NAME AS tableName, COLUMN_NAME AS columnName, DATA_TYPE AS dataType
      FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND (TABLE_NAME, COLUMN_NAME) IN (('MailMessageBody', 'textBody'), ('MailMessage', 'toJson'),
          ('MailMessage', 'ccJson'), ('MailMessage', 'subject'), ('Mailbox', 'credentialRef'))`;
    const types = Object.fromEntries(rows.map((row) => [`${row.tableName}.${row.columnName}`, row.dataType.toLowerCase()]));
    expect(types).toEqual({
      "MailMessageBody.textBody": "longtext",
      "MailMessage.toJson": "longtext",
      "MailMessage.ccJson": "longtext",
      "MailMessage.subject": "text",
      "Mailbox.credentialRef": "text",
    });
  });

  it("rejects a status outside the closed set", async () => {
    expect(await errnoOf(insertMailbox(personal()))).toBeNull();
    expect(await errnoOf(insertMailbox(personal({ id: "mbx-2", address: "b@example.com", ownerUserId: "user-2", status: "X" })))).toBe(CHECK_VIOLATION);
    expect(await errnoOf(insertMailbox(personal({ id: "mbx-3", address: "c@example.com", ownerUserId: "user-3", kind: "X" })))).toBe(CHECK_VIOLATION);

    expect(await errnoOf(insertFolderState({ id: "fs-1", folderRole: "INBOX" }))).toBeNull();
    expect(await errnoOf(insertFolderState({ id: "fs-2", folderRole: "X" }))).toBe(CHECK_VIOLATION);

    expect(await errnoOf(insertMessage(message()))).toBeNull();
    expect(await errnoOf(insertMessage(message({ id: "msg-2", uid: 2, folderRole: "X" })))).toBe(CHECK_VIOLATION);
    expect(await errnoOf(insertMessage(message({ id: "msg-3", uid: 3, direction: "X" })))).toBe(CHECK_VIOLATION);
    expect(await errnoOf(insertMessage(message({ id: "msg-4", uid: 4, bodyState: "X" })))).toBe(CHECK_VIOLATION);
  });

  it("a personal mailbox needs an owner and a shared one has none", async () => {
    expect(await errnoOf(insertMailbox(personal()))).toBeNull();
    expect(await errnoOf(insertMailbox(personal({ id: "mbx-2", address: "shared@example.com", kind: "SHARED", ownerUserId: null })))).toBeNull();

    const orphan = await errnoOf(insertMailbox(personal({ id: "mbx-3", address: "c@example.com", ownerUserId: null })));
    const ownedShared = await errnoOf(insertMailbox(personal({ id: "mbx-4", address: "d@example.com", kind: "SHARED", ownerUserId: "user-4" })));
    expect([orphan, ownedShared]).toEqual([CHECK_VIOLATION, CHECK_VIOLATION]);

    const [{ name }] = await mailAdmin.$queryRaw<Array<{ name: string }>>`
      SELECT CONSTRAINT_NAME AS name FROM information_schema.TABLE_CONSTRAINTS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'Mailbox' AND CONSTRAINT_NAME = 'Mailbox_owner_shape_chk'`;
    expect(name).toBe("Mailbox_owner_shape_chk");
  });

  it("one personal mailbox per member per workspace", async () => {
    expect(await errnoOf(insertMailbox(personal()))).toBeNull();
    expect(await errnoOf(insertMailbox(personal({ id: "mbx-2", address: "second@example.com" })))).toBe(DUPLICATE_KEY);

    expect(await errnoOf(insertMailbox(personal({ id: "mbx-3", address: "s1@example.com", kind: "SHARED", ownerUserId: null })))).toBeNull();
    expect(await errnoOf(insertMailbox(personal({ id: "mbx-4", address: "s2@example.com", kind: "SHARED", ownerUserId: null })))).toBeNull();
  });
});
