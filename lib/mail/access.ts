import { Prisma, type PrismaClient } from "@prisma/client";

import { mailTables, type MailTables } from "./tables";
import type {
  MailAddress,
  MailAttachmentView,
  MailBodyState,
  MailboxKind,
  MailboxReadableStatus,
  MailboxView,
  MailDirection,
  MailFolderRole,
  MailMessageBodyView,
  MailMessageView,
  MailThreadSummary,
  MailThreadView,
  MailViewer,
} from "./types";

/**
 * The only read path into member mail. Every statement joins the mailbox through READABLE, so a row is visible only
 * when the viewer's own MailboxAccess row has canRead, the mailbox belongs to the viewer's workspace, it is not
 * being disconnected and, for a personal mailbox, the viewer is its owner (a stray roster row on someone else's
 * personal mailbox opens nothing). There is no role parameter and no other way in: a workspace OWNER or admin reads another
 * member's mailbox exactly like anyone else, which is not at all. Anything that fails the check comes back as null or
 * as a missing list entry, the same as an id that does not exist.
 *
 * The mail tables have no Prisma relations, so the reads are raw SQL; closed-set columns are guarded by CHECK
 * constraints in the migration and are typed here, not re-validated. Credential columns are never selected.
 */
const READABLE = (tables: MailTables, viewer: MailViewer) => Prisma.sql`${tables.Mailbox} m
  JOIN ${tables.MailboxAccess} acc ON acc.mailboxId = m.id AND acc.userId = ${viewer.userId} AND acc.canRead = TRUE
    AND m.workspaceId = ${viewer.workspaceId} AND m.status <> 'DISCONNECTING'
    AND (m.kind = 'SHARED' OR m.ownerUserId = acc.userId)`;

const DEFAULT_THREAD_PAGE = 30;
const MAX_THREAD_PAGE = 100;

/** MySQL hands TINYINT(1) and MAX() over it back as numbers (or bigint), never as booleans. */
const flag = (value: number | bigint | boolean) => Number(value) !== 0;

export async function listReadableMailboxes(db: PrismaClient, viewer: MailViewer): Promise<MailboxView[]> {
  const tables = mailTables();
  const rows = await db.$queryRaw<Array<{
    id: string; kind: MailboxKind; address: string; ownerUserId: string | null; status: MailboxReadableStatus;
    lastSyncAt: Date | null; lastSyncErrorCode: string | null;
  }>>`
    SELECT m.id, m.kind, m.address, m.ownerUserId, m.status, m.lastSyncAt, m.lastSyncErrorCode
    FROM ${READABLE(tables, viewer)}
    ORDER BY m.kind = 'PERSONAL' DESC, m.address, m.id`;
  return rows.map(({ ownerUserId, ...row }) => ({ ...row, isOwner: ownerUserId === viewer.userId }));
}

/**
 * The cursor encodes the last thread of the previous page as (newest receivedAt, threadKey), the order the list is
 * sorted by. A cursor that does not decode is treated like an unreadable mailbox: the list comes back null.
 */
function encodeThreadCursor(lastReceivedAt: Date, threadKey: string): string {
  return Buffer.from(`${lastReceivedAt.getTime()}:${threadKey}`, "utf8").toString("base64url");
}

function decodeThreadCursor(cursor: string): { at: Date; threadKey: string } | null {
  // At most 13 digits of milliseconds (up to the year 2286), so a forged cursor cannot carry a time MySQL rejects.
  const match = /^(\d{1,13}):([^\s:]{1,64})$/.exec(Buffer.from(cursor, "base64url").toString("utf8"));
  return match ? { at: new Date(Number(match[1])), threadKey: match[2] } : null;
}

export async function listMailThreads(
  db: PrismaClient,
  viewer: MailViewer,
  input: { mailboxId: string; cursor?: string | null; limit?: number },
): Promise<{ threads: MailThreadSummary[]; nextCursor: string | null } | null> {
  const tables = mailTables();
  const limit = input.limit ?? DEFAULT_THREAD_PAGE;
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError("listMailThreads: limit must be a positive integer");
  const pageSize = Math.min(limit, MAX_THREAD_PAGE);
  const after = input.cursor ? decodeThreadCursor(input.cursor) : null;
  if (input.cursor && !after) return null;

  // Separates "not readable" (null) from "readable and empty"; the thread query below carries the same check.
  const readable = await db.$queryRaw<Array<{ id: string }>>`
    SELECT m.id FROM ${READABLE(tables, viewer)} WHERE m.id = ${input.mailboxId}`;
  if (readable.length === 0) return null;

  const afterCursor = after
    ? Prisma.sql`HAVING lastReceivedAt < ${after.at} OR (lastReceivedAt = ${after.at} AND msg.threadKey < ${after.threadKey})`
    : Prisma.empty;
  const rows = await db.$queryRaw<Array<{
    threadKey: string; lastReceivedAt: Date; messageCount: bigint; hasAttachments: number | bigint;
    subject: string; fromName: string | null; fromAddress: string | null; direction: MailDirection;
  }>>`
    SELECT t.threadKey, t.lastReceivedAt, t.messageCount, t.hasAttachments,
           latest.subject, latest.fromName, latest.fromAddress, latest.direction
    FROM (
      SELECT msg.threadKey, MAX(msg.receivedAt) AS lastReceivedAt, COUNT(*) AS messageCount,
             MAX(msg.hasAttachments) AS hasAttachments
      FROM ${READABLE(tables, viewer)}
      JOIN ${tables.MailMessage} msg ON msg.mailboxId = m.id
      WHERE m.id = ${input.mailboxId}
      GROUP BY msg.threadKey
      ${afterCursor}
      ORDER BY lastReceivedAt DESC, msg.threadKey DESC
      LIMIT ${pageSize + 1}
    ) t
    JOIN ${tables.MailMessage} latest ON latest.id = (
      SELECT x.id FROM ${tables.MailMessage} x
      WHERE x.mailboxId = ${input.mailboxId} AND x.threadKey = t.threadKey
      ORDER BY x.receivedAt DESC, x.id DESC
      LIMIT 1)
    ORDER BY t.lastReceivedAt DESC, t.threadKey DESC`;

  const threads = rows.slice(0, pageSize).map((row) => ({
    ...row,
    messageCount: Number(row.messageCount),
    hasAttachments: flag(row.hasAttachments),
  }));
  const last = threads.at(-1);
  return { threads, nextCursor: rows.length > pageSize && last ? encodeThreadCursor(last.lastReceivedAt, last.threadKey) : null };
}

/** toJson / ccJson hold a JSON array of { name, address } written by the sync; anything else is a broken row. */
function parseAddressList(raw: string, column: string): MailAddress[] {
  // JSON.parse quotes the start of its input in the SyntaxError; addresses must not reach an error message or log.
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    value = undefined;
  }
  const isAddress = (item: unknown): item is MailAddress =>
    typeof item === "object" && item !== null &&
    typeof (item as MailAddress).address === "string" &&
    ((item as MailAddress).name === null || typeof (item as MailAddress).name === "string");
  if (!Array.isArray(value) || !value.every(isAddress)) throw new Error(`mail message ${column} is not an address list`);
  return value.map(({ name, address }) => ({ name, address }));
}

export async function getMailThread(
  db: PrismaClient,
  viewer: MailViewer,
  input: { mailboxId: string; threadKey: string },
): Promise<MailThreadView | null> {
  const tables = mailTables();
  const messages = await db.$queryRaw<Array<{
    id: string; folderRole: MailFolderRole; direction: MailDirection; subject: string; fromName: string | null;
    fromAddress: string | null; toJson: string; ccJson: string; sentAt: Date | null; receivedAt: Date; bodyState: MailBodyState;
  }>>`
    SELECT msg.id, msg.folderRole, msg.direction, msg.subject, msg.fromName, msg.fromAddress, msg.toJson, msg.ccJson,
           msg.sentAt, msg.receivedAt, msg.bodyState
    FROM ${READABLE(tables, viewer)}
    JOIN ${tables.MailMessage} msg ON msg.mailboxId = m.id
    WHERE m.id = ${input.mailboxId} AND msg.threadKey = ${input.threadKey}
    ORDER BY msg.receivedAt, msg.id`;
  if (messages.length === 0) return null;

  const attachments = await db.$queryRaw<Array<MailAttachmentView & { messageId: string }>>`
    SELECT a.id, a.messageId, a.filename, a.contentType, a.sizeBytes
    FROM ${READABLE(tables, viewer)}
    JOIN ${tables.MailMessage} msg ON msg.mailboxId = m.id
    JOIN ${tables.MailAttachment} a ON a.messageId = msg.id
    WHERE m.id = ${input.mailboxId} AND msg.threadKey = ${input.threadKey}
    ORDER BY a.filename, a.id`;

  const views: MailMessageView[] = messages.map(({ toJson, ccJson, ...message }) => ({
    ...message,
    to: parseAddressList(toJson, "toJson"),
    cc: parseAddressList(ccJson, "ccJson"),
    attachments: attachments
      .filter((attachment) => attachment.messageId === message.id)
      .map(({ id, filename, contentType, sizeBytes }) => ({ id, filename, contentType, sizeBytes })),
  }));
  return { mailboxId: input.mailboxId, threadKey: input.threadKey, subject: views[views.length - 1].subject, messages: views };
}

export async function getMailMessageBody(
  db: PrismaClient,
  viewer: MailViewer,
  input: { messageId: string },
): Promise<MailMessageBodyView | null> {
  const tables = mailTables();
  const [row] = await db.$queryRaw<Array<{ bodyState: MailBodyState; textBody: string | null; truncated: number | null }>>`
    SELECT msg.bodyState, b.textBody, b.truncated
    FROM ${READABLE(tables, viewer)}
    JOIN ${tables.MailMessage} msg ON msg.mailboxId = m.id
    LEFT JOIN ${tables.MailMessageBody} b ON b.messageId = msg.id
    WHERE msg.id = ${input.messageId}`;
  if (!row) return null;
  if (row.bodyState === "STORED" && row.textBody !== null && row.truncated !== null) {
    return { bodyState: "STORED", text: row.textBody, truncated: flag(row.truncated) };
  }
  // Retention deletes the body row first and marks the header PURGED after it, so a STORED header without a body
  // row is a body that is already gone.
  return { bodyState: row.bodyState === "STORED" ? "PURGED" : row.bodyState, text: null, truncated: false };
}
