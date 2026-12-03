import { Prisma } from "@prisma/client";

import { MailConfigError, readMailDatabaseName } from "./config";

/**
 * The only source of the mail table names. Every statement on a mail table names it through here, qualified with the
 * database in HELM_MEMBER_MAIL_DATABASE, so the same SQL serves a deployment that keeps the mail tables in the main
 * database (the key names it) and one that keeps them in a database of their own on the same server. Membership,
 * AuditLog and every other table stay unqualified and resolve to the connection's own database; one connection
 * reaches both, so a transaction that writes a mailbox and its audit row stays one transaction.
 *
 * Without the key nothing is returned and no mail statement can be built: a missing key is never read as "the main
 * database".
 */
export const MAIL_TABLE_NAMES = [
  "Mailbox",
  "MailboxAccess",
  "MailboxFolderState",
  "MailMessage",
  "MailMessageBody",
  "MailAttachment",
] as const;
export type MailTableName = (typeof MAIL_TABLE_NAMES)[number];
export type MailTables = Readonly<Record<MailTableName, Prisma.Sql>>;

type Env = Readonly<Record<string, string | undefined>>;

/** Read at the call site, like the rest of the mail configuration. Throws MailConfigError when the key is missing or invalid. */
export function mailTables(env: Env = process.env): MailTables {
  const database = readMailDatabaseName(env);
  if (database === null) throw new MailConfigError("HELM_MEMBER_MAIL_DATABASE is required");
  // The name passed readMailDatabaseName's identifier check, so backtick quoting is all it needs.
  return Object.freeze(
    Object.fromEntries(MAIL_TABLE_NAMES.map((table) => [table, Prisma.raw(`\`${database}\`.\`${table}\``)])),
  ) as MailTables;
}

/** For the worker's start-up log: whether the mail tables share the main database. Never logs either name. */
export function mailDatabaseLayout(mailDatabase: string, mainDatabase: string | undefined): "same" | "separate" | "unknown" {
  if (mainDatabase === undefined) return "unknown";
  return mailDatabase === mainDatabase ? "same" : "separate";
}
