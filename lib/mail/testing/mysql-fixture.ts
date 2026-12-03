import { PrismaClient } from "@prisma/client";

import { readMailDatabaseName } from "../config";
import { MAIL_TABLE_NAMES, mailTables, type MailTables } from "../tables";

/**
 * Shared fixture for the member mail tests that run against disposable MySQL databases, in either layout:
 *
 *   DATABASE_URL = MAIL_DATABASE_URL = <migration identity on a helm_member_mail_* main database>
 *   HELM_MEMBER_MAIL_DATABASE        = the main database itself (same), or a second helm_member_mail_* database on
 *                                      the same server (separate)
 *   MAIL_MYSQL_LAYOUT                = same | separate, what the runner set up; checked against the two names
 *   MAIL_WEB_DATABASE_URL            = <user mail_web on the main database>
 *   MAIL_WORKER_DATABASE_URL         = <user mail_worker on the main database>
 *   MAIL_BYSTANDER_DATABASE_URL      = <user mail_bystander on the main database: SELECT on all of it, nothing else>
 *
 * The runtime identities connect to the main database, as a deployment does, and reach the mail tables by the
 * qualified names in lib/mail/tables. scripts/member-mail-mysql-local.sh starts such a server locally and exports all
 * of these. Without them the mail MySQL tests skip, so `npm run test` stays green on machines without MySQL;
 * `npm run test:mail:mysql` sets MAIL_MYSQL_REQUIRED=1 so a missing setting fails instead of skipping.
 */
const DATABASE_PREFIX = "helm_member_mail_";
const FIXTURE_USERS = { web: "mail_web", worker: "mail_worker", bystander: "mail_bystander" } as const;
export type MailMysqlLayout = "same" | "separate";

function mailUrls() {
  return {
    admin: process.env.MAIL_DATABASE_URL,
    web: process.env.MAIL_WEB_DATABASE_URL,
    worker: process.env.MAIL_WORKER_DATABASE_URL,
    bystander: process.env.MAIL_BYSTANDER_DATABASE_URL,
  };
}

/** True when the URLs and the mail database key are set; throws when MAIL_MYSQL_REQUIRED=1 and one is missing. */
export function mailMysqlConfigured(): boolean {
  const configured = Object.values(mailUrls()).every(Boolean) && Boolean(process.env.HELM_MEMBER_MAIL_DATABASE);
  if (process.env.MAIL_MYSQL_REQUIRED === "1" && !configured) {
    throw new Error(
      "MAIL_MYSQL_REQUIRED=1 but MAIL_DATABASE_URL, MAIL_WEB_DATABASE_URL, MAIL_WORKER_DATABASE_URL, " +
        "MAIL_BYSTANDER_DATABASE_URL or HELM_MEMBER_MAIL_DATABASE is missing.",
    );
  }
  return configured;
}

/**
 * Refuses anything but disposable helm_member_mail_* databases, all identities on the main one, and a mail database
 * key that matches the layout the runner says it set up: a separate run that quietly fell back to one database would
 * otherwise pass every test without testing the separation.
 */
export function assertDisposableMailDatabase(): { mainDatabase: string; mailDatabase: string; layout: MailMysqlLayout } {
  mailMysqlConfigured();
  const urls = mailUrls();
  if (!urls.admin || !urls.web || !urls.worker || !urls.bystander) {
    throw new Error("MAIL_DATABASE_URL, MAIL_WEB_DATABASE_URL, MAIL_WORKER_DATABASE_URL and MAIL_BYSTANDER_DATABASE_URL must all be set.");
  }
  const admin = new URL(urls.admin);
  const mainDatabase = admin.pathname.slice(1);
  if (process.env.DATABASE_URL !== urls.admin || !mainDatabase.startsWith(DATABASE_PREFIX)) {
    throw new Error(`DATABASE_URL must equal MAIL_DATABASE_URL and name a disposable ${DATABASE_PREFIX}* database.`);
  }
  for (const key of ["web", "worker", "bystander"] as const) {
    const url = new URL(urls[key]!);
    if (url.host !== admin.host || url.pathname !== admin.pathname || url.username !== FIXTURE_USERS[key]) {
      throw new Error(`The ${key} URL must use user ${FIXTURE_USERS[key]} on the same database as MAIL_DATABASE_URL.`);
    }
  }
  const mailDatabase = readMailDatabaseName();
  if (mailDatabase === null || !mailDatabase.startsWith(DATABASE_PREFIX)) {
    throw new Error(`HELM_MEMBER_MAIL_DATABASE must name a disposable ${DATABASE_PREFIX}* database.`);
  }
  const layout: MailMysqlLayout = mailDatabase === mainDatabase ? "same" : "separate";
  if (process.env.MAIL_MYSQL_LAYOUT !== layout) {
    throw new Error(`MAIL_MYSQL_LAYOUT must be "${layout}" for these database names.`);
  }
  return { mainDatabase, mailDatabase, layout };
}

export type MailTestClients = {
  /** The migration identity on the main database: Workspace, User, Membership, AuditLog. */
  admin: PrismaClient;
  /** The migration identity on the mail database, where the mail tables are found by their bare names. */
  mailAdmin: PrismaClient;
  web: PrismaClient;
  worker: PrismaClient;
  bystander: PrismaClient;
  /** The qualified mail table names, for statements the runtime identities send themselves. */
  tables: MailTables;
  layout: MailMysqlLayout;
};

/**
 * One client per identity, all from the one generated client. Prisma connects lazily, so a client whose identity
 * holds no grant yet only fails when a query is sent through it.
 */
export function mailTestClients(): MailTestClients {
  const { mailDatabase, layout } = assertDisposableMailDatabase();
  const urls = mailUrls();
  const client = (url: string) => new PrismaClient({ datasources: { db: { url } } });
  const mailUrl = new URL(urls.admin!);
  mailUrl.pathname = `/${mailDatabase}`;
  return {
    admin: client(urls.admin!),
    mailAdmin: client(mailUrl.toString()),
    web: client(urls.web!),
    worker: client(urls.worker!),
    bystander: client(urls.bystander!),
    tables: mailTables(),
    layout,
  };
}

/**
 * The end of every mail MySQL test file. In the separate layout the main database keeps empty tables with the mail
 * tables' names (its migrations created them); a statement that left out the database name would land there and
 * could pass unnoticed, so they must still be empty. Then every client is closed.
 */
export async function closeMailTestClients(clients: Partial<MailTestClients>): Promise<void> {
  try {
    if (clients.layout === "separate" && clients.admin) {
      for (const table of MAIL_TABLE_NAMES) {
        const [{ n }] = await clients.admin.$queryRawUnsafe<Array<{ n: bigint }>>(`SELECT COUNT(*) AS n FROM \`${table}\``);
        if (Number(n) !== 0) throw new Error(`the main database's ${table} has rows: a statement missed the mail database`);
      }
    }
  } finally {
    await Promise.all(
      [clients.admin, clients.mailAdmin, clients.web, clients.worker, clients.bystander].map((client) => client?.$disconnect()),
    );
  }
}
