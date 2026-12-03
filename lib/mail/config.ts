/**
 * Member mail deployment configuration.
 *
 * Read from the environment at the call site (never at module load), so a
 * deployment with the feature off and these keys empty keeps working. An
 * empty or whitespace-only value counts as unset. Errors name the offending
 * key but never echo its value.
 */

export type MailConfig = {
  imapHost: string;
  imapPort: number;
  allowedDomains: readonly string[];
  backfillDays: number;
  bodyRetentionDays: number;
  headerRetentionDays: number;
  syncIntervalSeconds: number;
  syncConcurrency: number;
  fetchMaxBytes: number;
  bodyMaxBytes: number;
  noticeUrl: string | null;
};

export class MailConfigError extends Error {
  readonly code = "mail_config_invalid";

  constructor(message: string) {
    super(message);
    this.name = "MailConfigError";
  }
}

/** Consecutive authentication failures before a mailbox is put in error and polling stops. */
export const MAIL_AUTH_FAILURE_LIMIT = 3;
/** A disconnected mailbox's credential and stored mail are erased within this many hours. */
export const MAIL_DISCONNECT_PURGE_DEADLINE_HOURS = 24;

const KEY_PREFIX = "HELM_MEMBER_MAIL_";

// Host name only: dot-separated labels, no scheme, port, path or whitespace.
const HOST_NAME = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/u;
const WHOLE_NUMBER = /^[0-9]+$/u;

type Env = Readonly<Record<string, string | undefined>>;

function readValue(env: Env, name: string): string | null {
  const value = env[KEY_PREFIX + name]?.trim();
  return value ? value : null;
}

function readPositiveInteger(env: Env, name: string, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  const raw = readValue(env, name);
  if (raw === null) return fallback;
  const value = WHOLE_NUMBER.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new MailConfigError(`${KEY_PREFIX}${name} must be a whole number from 1 to ${max}`);
  }
  return value;
}

function readImapHost(env: Env): string {
  const raw = readValue(env, "IMAP_HOST");
  if (raw === null) throw new MailConfigError(`${KEY_PREFIX}IMAP_HOST is required`);
  if (!HOST_NAME.test(raw)) {
    throw new MailConfigError(`${KEY_PREFIX}IMAP_HOST must be a bare host name without scheme, port or path`);
  }
  return raw.toLowerCase();
}

function readAllowedDomains(env: Env): readonly string[] {
  const raw = readValue(env, "ALLOWED_DOMAINS");
  if (raw === null) return Object.freeze([]);
  const domains = raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
  if (!domains.every((domain) => HOST_NAME.test(domain))) {
    throw new MailConfigError(`${KEY_PREFIX}ALLOWED_DOMAINS must be a comma-separated list of bare domain names`);
  }
  return Object.freeze(domains);
}

function readNoticeUrl(env: Env): string | null {
  const raw = readValue(env, "NOTICE_URL");
  if (raw === null) return null;
  // Rendered as a link on the consent page, so only web URLs are accepted.
  let protocol: string;
  try {
    protocol = new URL(raw).protocol;
  } catch {
    protocol = "";
  }
  if (protocol !== "https:" && protocol !== "http:") {
    throw new MailConfigError(`${KEY_PREFIX}NOTICE_URL must be an http(s) URL`);
  }
  return raw;
}

// A plain lower-case MySQL identifier: it is spliced into SQL as a quoted name (lib/mail/tables), so nothing else may
// pass. Lower case only: on a server that folds database names to lower case, a case variant of the main database's
// name would be the main database itself while every comparison here took it for another one.
const DATABASE_NAME = /^[a-z0-9_]{1,64}$/u;

/**
 * HELM_MEMBER_MAIL_DATABASE: the MySQL database holding the mail tables, on the same server as DATABASE_URL. It may name
 * the main database itself. null when unset; there is no fallback to the main database, so every caller decides what a
 * missing key means. Read on its own rather than in readMailConfig, because paths that run with the feature off need it
 * without the IMAP settings.
 */
export function readMailDatabaseName(env: Env = process.env): string | null {
  const raw = readValue(env, "DATABASE");
  if (raw === null) return null;
  if (!DATABASE_NAME.test(raw)) {
    throw new MailConfigError(`${KEY_PREFIX}DATABASE must be 1 to 64 lower-case letters, digits or underscores`);
  }
  return raw;
}

export function readMailConfig(env: Env = process.env): MailConfig {
  const bodyRetentionDays = readPositiveInteger(env, "BODY_RETENTION_DAYS", 365);
  const headerRetentionDays = readPositiveInteger(env, "HEADER_RETENTION_DAYS", 1095);
  if (headerRetentionDays < bodyRetentionDays) {
    throw new MailConfigError(
      `${KEY_PREFIX}HEADER_RETENTION_DAYS must not be shorter than ${KEY_PREFIX}BODY_RETENTION_DAYS`,
    );
  }
  // Back-filled mail older than body retention would be purged on the next
  // clean-up, so the look-back window may not exceed it.
  const backfillDays = readPositiveInteger(env, "BACKFILL_DAYS", 180);
  if (backfillDays > bodyRetentionDays) {
    throw new MailConfigError(
      `${KEY_PREFIX}BACKFILL_DAYS must not be longer than ${KEY_PREFIX}BODY_RETENTION_DAYS`,
    );
  }
  // A body limit above the fetch limit could never be reached.
  const fetchMaxBytes = readPositiveInteger(env, "FETCH_MAX_BYTES", 26214400);
  const bodyMaxBytes = readPositiveInteger(env, "BODY_MAX_BYTES", 1048576);
  if (bodyMaxBytes > fetchMaxBytes) {
    throw new MailConfigError(
      `${KEY_PREFIX}BODY_MAX_BYTES must not be larger than ${KEY_PREFIX}FETCH_MAX_BYTES`,
    );
  }
  return {
    imapHost: readImapHost(env),
    imapPort: readPositiveInteger(env, "IMAP_PORT", 993, 65535),
    allowedDomains: readAllowedDomains(env),
    backfillDays,
    bodyRetentionDays,
    headerRetentionDays,
    syncIntervalSeconds: readPositiveInteger(env, "SYNC_INTERVAL_SECONDS", 300),
    syncConcurrency: readPositiveInteger(env, "SYNC_CONCURRENCY", 2),
    fetchMaxBytes,
    bodyMaxBytes,
    noticeUrl: readNoticeUrl(env),
  };
}
