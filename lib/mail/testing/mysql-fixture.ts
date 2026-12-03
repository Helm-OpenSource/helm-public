import { PrismaClient } from "@prisma/client";

/**
 * Shared fixture for the member mail tests that run against a disposable MySQL database.
 *
 *   DATABASE_URL = MAIL_DATABASE_URL = <migration identity on a helm_member_mail_* database>
 *   MAIL_WEB_DATABASE_URL            = <user mail_web on the same database>
 *   MAIL_WORKER_DATABASE_URL         = <user mail_worker on the same database>
 *
 * scripts/member-mail-mysql-local.sh starts such a database locally and exports all four. Without them the
 * mail MySQL tests skip, so `npm run test` stays green on machines without MySQL; `npm run test:mail:mysql`
 * sets MAIL_MYSQL_REQUIRED=1 so a missing URL fails instead of skipping.
 */
const DATABASE_PREFIX = "helm_member_mail_";
const FIXTURE_USERS = { web: "mail_web", worker: "mail_worker" } as const;

function mailUrls() {
  return {
    admin: process.env.MAIL_DATABASE_URL,
    web: process.env.MAIL_WEB_DATABASE_URL,
    worker: process.env.MAIL_WORKER_DATABASE_URL,
  };
}

/** True when all three URLs are set; throws when MAIL_MYSQL_REQUIRED=1 and one is missing. */
export function mailMysqlConfigured(): boolean {
  const configured = Object.values(mailUrls()).every(Boolean);
  if (process.env.MAIL_MYSQL_REQUIRED === "1" && !configured) {
    throw new Error("MAIL_MYSQL_REQUIRED=1 but MAIL_DATABASE_URL, MAIL_WEB_DATABASE_URL or MAIL_WORKER_DATABASE_URL is missing.");
  }
  return configured;
}

/** Refuses anything but a disposable helm_member_mail_* database shared by all three identities. */
export function assertDisposableMailDatabase(): void {
  mailMysqlConfigured();
  const urls = mailUrls();
  if (!urls.admin || !urls.web || !urls.worker) {
    throw new Error("MAIL_DATABASE_URL, MAIL_WEB_DATABASE_URL and MAIL_WORKER_DATABASE_URL must all be set.");
  }
  const admin = new URL(urls.admin);
  if (process.env.DATABASE_URL !== urls.admin || !admin.pathname.slice(1).startsWith(DATABASE_PREFIX)) {
    throw new Error(`DATABASE_URL must equal MAIL_DATABASE_URL and name a disposable ${DATABASE_PREFIX}* database.`);
  }
  for (const [key, value] of [["web", urls.web], ["worker", urls.worker]] as const) {
    const url = new URL(value);
    if (url.host !== admin.host || url.pathname !== admin.pathname || url.username !== FIXTURE_USERS[key]) {
      throw new Error(`The ${key} URL must use user ${FIXTURE_USERS[key]} on the same database as MAIL_DATABASE_URL.`);
    }
  }
}

/**
 * One client per identity. Prisma connects lazily, so a client whose identity holds no grant yet only fails
 * when a query is sent through it.
 */
export function mailTestClients(): { admin: PrismaClient; web: PrismaClient; worker: PrismaClient } {
  assertDisposableMailDatabase();
  const urls = mailUrls();
  const client = (url: string | undefined) => new PrismaClient({ datasources: { db: { url: url! } } });
  return { admin: client(urls.admin), web: client(urls.web), worker: client(urls.worker) };
}
