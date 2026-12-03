import { Prisma, type PrismaClient } from "@prisma/client";

import type { MailConfig } from "./config";
import { mailTables } from "./tables";

/**
 * Retention, run by the mail worker under the worker identity, whether member mail is switched on or not. Counted
 * from each message's receivedAt: a message at or past the header retention is deleted with its body and attachments; a
 * stored body at or past the body retention is deleted and its header marked PURGED. Each pass takes at most
 * MAIL_RETENTION_BATCH rows of each kind, oldest first, and the next pass continues.
 */

export const MAIL_RETENTION_BATCH = 500;

const DAY_MS = 86_400_000;

/**
 * Deletes messages with their attachments and bodies. The message row goes last: attachments and bodies are found
 * only through it, so a crash part-way leaves it in place for the next attempt.
 */
export async function deleteMessages(db: PrismaClient, messageIds: string[]): Promise<{ messages: number; bodies: number; attachments: number }> {
  const tables = mailTables();
  if (messageIds.length === 0) return { messages: 0, bodies: 0, attachments: 0 };
  const ids = Prisma.join(messageIds);
  const attachments = await db.$executeRaw`DELETE FROM ${tables.MailAttachment} WHERE messageId IN (${ids})`;
  const bodies = await db.$executeRaw`DELETE FROM ${tables.MailMessageBody} WHERE messageId IN (${ids})`;
  const messages = await db.$executeRaw`DELETE FROM ${tables.MailMessage} WHERE id IN (${ids})`;
  return { messages, bodies, attachments };
}

export async function applyMailRetention(deps: { db: PrismaClient; now: Date; config: MailConfig }): Promise<{ bodiesPurged: number; messagesDeleted: number }> {
  const tables = mailTables();
  const { db, now, config } = deps;
  const headerCutoff = new Date(now.getTime() - config.headerRetentionDays * DAY_MS);
  const bodyCutoff = new Date(now.getTime() - config.bodyRetentionDays * DAY_MS);

  // Whole messages first, so the body batch is not spent on messages about to go anyway.
  const expired = await db.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM ${tables.MailMessage} WHERE receivedAt <= ${headerCutoff} ORDER BY receivedAt LIMIT ${MAIL_RETENTION_BATCH}`;
  const { messages: messagesDeleted } = await deleteMessages(db, expired.map((row) => row.id));

  const stale = await db.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM ${tables.MailMessage} WHERE bodyState = 'STORED' AND receivedAt <= ${bodyCutoff} ORDER BY receivedAt LIMIT ${MAIL_RETENTION_BATCH}`;
  if (stale.length === 0) return { bodiesPurged: 0, messagesDeleted };
  const ids = Prisma.join(stale.map((row) => row.id));
  // Not one transaction: the body goes before its header says so, and lib/mail/access reads a STORED header whose body
  // is gone as PURGED, so a crash in between shows nothing it should not and the next pass finishes the header.
  await db.$executeRaw`DELETE FROM ${tables.MailMessageBody} WHERE messageId IN (${ids})`;
  const bodiesPurged = await db.$executeRaw`UPDATE ${tables.MailMessage} SET bodyState = 'PURGED' WHERE id IN (${ids}) AND bodyState = 'STORED'`;
  return { bodiesPurged, messagesDeleted };
}
