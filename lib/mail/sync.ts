import { createHash, randomUUID } from "node:crypto";

import { ActorType, Prisma, type PrismaClient } from "@prisma/client";

import { writeAuditLog } from "@/lib/audit";

import { MAIL_AUTH_FAILURE_LIMIT, type MailConfig } from "./config";
import { defaultMailCredentialVault, type MailCredentialVault } from "./credential-vault";
import { MailImapAnswerTooLarge, MailImapError, MailImapMessageUnreadable, type MailImapAttachment, type MailImapConnector, type MailImapHeader, type MailImapSession } from "./imap";
import { MailParseError, hashRfcMessageId, isStorableDateTime, normalizeMailSource, type NormalizedMail } from "./normalize";
import { mailTables, type MailTables } from "./tables";
import type { MailFolderRole } from "./types";

/**
 * One sync pass over one mailbox, run by the mail worker under the worker identity: lease, credential, connection,
 * then the inbox and the sent folder, each read-only.
 *
 * A pass holds the mailbox's lease for its whole run, under a token it draws when it takes the lease. Every write that
 * adds or moves mail is a single statement whose WHERE also requires the mailbox to be PENDING_VERIFY or ACTIVE and
 * to still carry that token, so a disconnect, a reconnect or a takeover stops the pass before its next row; the worker
 * id is recorded for observation only, because a worker that takes over its own expired lease must not let its stalled
 * pass write on. Each message is one transaction: its rows and the folder watermark (or back-fill cursor) move
 * together, so a crash leaves neither a gap nor a duplicate.
 *
 * Logs carry the mailbox id, closed codes, counts and a duration only.
 */

export const MAIL_SYNC_LEASE_SECONDS = 600;
/** New mail and back-fill together, over both folders. */
export const MAIL_SYNC_MAX_MESSAGES_PER_PASS = 200;
/** Tried in order when no folder carries the \Sent special-use flag. */
export const MAIL_SENT_FOLDER_FALLBACK_NAMES: readonly string[] = Object.freeze(["Sent", "Sent Messages", "已发送"]);
/**
 * The most bytes one message hands the parser. Parsing was measured at about 0.32 s per MiB, nearly all of it MIME
 * decoding (10 MiB of base64 HTML: 4.6 s, about 0.46 s per MiB; 50 MiB: 16 s). Taking the slower rate, decoding one
 * message costs at most about 0.9 s. Turning an HTML-only body into text comes on top: it is bounded separately
 * (MAIL_HTML_TO_TEXT_MAX_BYTES in lib/mail/normalize), and the slowest markup measured near that limit took about 1.5 s
 * (250 KiB of nested inline tags). So one message costs at most about 2.4 s, and a pass of 200 such messages would take
 * about 8 minutes: the pass budget below, checked before each message, ends the pass there. A larger message is fetched
 * as its header block and one text part within this size, and its attachments are listed from the message structure.
 */
export const MAIL_NORMALIZE_SOURCE_MAX_BYTES = 2 * 1024 * 1024;
/**
 * A pass starts no new message after this long. Download time is not bounded by the parser limit; stopping here
 * leaves the rest of the lease for the message in hand and the end of the pass.
 */
export const MAIL_SYNC_PASS_BUDGET_SECONDS = MAIL_SYNC_LEASE_SECONDS - 120;
/**
 * Counted from the start of the pass. A credential the vault has not handed over by then ends the pass as
 * `vault_timeout`; a connection not yet made, or a download still running (one that keeps trickling in, which the
 * socket timeout does not catch), is cut off by dropping the connection and ends it as `timeout`, and the message in
 * hand is not stored. The minute left covers recording that and releasing the lease, so a pass never outlives its lease.
 */
export const MAIL_SYNC_PASS_DEADLINE_SECONDS = MAIL_SYNC_LEASE_SECONDS - 60;
/**
 * The most attachment rows stored for one message; a message listing more keeps the first ones and is marked truncated.
 * A message's rows go in with its watermark step in one transaction, and a transaction that runs out of time is retried
 * on the next pass rather than stored as a placeholder; without this bound, a sender could list enough parts in one
 * message's structure to make that transaction run out of time on every pass and hold the folder there.
 */
export const MAIL_MAX_ATTACHMENTS_PER_MESSAGE = 500;
/**
 * The most messages one pass stores as placeholders because the server gave no data for them. One such message is the
 * message's fault; this many in one pass, counted together whether or not they come one after another, points at the
 * server or the client, so the pass stops as `protocol_error`, which the mailbox shows, keeping what it stored.
 */
export const MAIL_SYNC_MAX_UNREADABLE_PER_PASS = 20;
/** How often a running pass compares its clock with the deadline. */
const DEADLINE_CHECK_MS = 1000;

export type MailSyncDeps = {
  db: PrismaClient;
  now: () => Date;
  connectImap: MailImapConnector;
  vault: MailCredentialVault;
  config: MailConfig;
  /** Recorded as the lease holder for observation; writes are bound to the pass's lease token, not to this. */
  workerId: string;
};
export type MailSyncOutcome =
  | "synced"
  | "verified"
  | "auth_failed"
  | "unreachable"
  | "timeout"
  | "protocol_error"
  | "credential_missing"
  | "vault_unavailable"
  | "vault_timeout"
  | "store_failed"
  | "lease_busy"
  | "not_active";
export type MailSyncResult = { outcome: MailSyncOutcome; inserted: number; placeholders: number; duplicates: number };

const DAY_MS = 86_400_000;
const MAX_INT = 2_147_483_647;

/**
 * Takes the mailbox when nobody holds it or the holder's lease has run out, and records the attempt. Returns the new
 * lease token, or null when the mailbox is held.
 */
export async function claimMailboxLease(db: PrismaClient, input: { mailboxId: string; workerId: string; now: Date }): Promise<string | null> {
  const tables = mailTables();
  const token = randomUUID();
  const expires = new Date(input.now.getTime() + MAIL_SYNC_LEASE_SECONDS * 1000);
  const rows = await db.$executeRaw`
    UPDATE ${tables.Mailbox}
    SET leaseOwner = ${input.workerId}, leaseToken = ${token}, leaseExpiresAt = ${expires}, lastSyncAttemptAt = ${input.now}, updatedAt = ${input.now}
    WHERE id = ${input.mailboxId} AND (leaseOwner IS NULL OR leaseExpiresAt IS NULL OR leaseExpiresAt <= ${input.now})`;
  return rows === 1 ? token : null;
}

export async function releaseMailboxLease(db: PrismaClient, input: { mailboxId: string; leaseToken: string; now: Date }): Promise<void> {
  const tables = mailTables();
  await db.$executeRaw`
    UPDATE ${tables.Mailbox} SET leaseOwner = NULL, leaseToken = NULL, leaseExpiresAt = NULL, updatedAt = ${input.now}
    WHERE id = ${input.mailboxId} AND leaseToken = ${input.leaseToken}`;
}

/** Audit actions the worker writes, as a system actor. */
export type MailWorkerAuditAction = "MAILBOX_AUTO_DISCONNECTED" | "MAILBOX_PURGED" | "mail_credential_orphan_destroyed";
export const MAIL_WORKER_ACTOR = "member mail sync";
/**
 * The mailbox (aliased `m`) has an owner who is an ACTIVE member of its workspace. Shared mailboxes have no owner and
 * never match; callers decide what that means for them.
 */
export const MAILBOX_OWNER_IS_ACTIVE_MEMBER: Prisma.Sql = Prisma.sql`
  EXISTS (SELECT 1 FROM Membership ms WHERE ms.workspaceId = m.workspaceId AND ms.userId = m.ownerUserId AND ms.status = 'ACTIVE')`;
const DEPARTED_OWNER: Prisma.Sql = Prisma.sql`
  m.kind = 'PERSONAL' AND m.status <> 'DISCONNECTING' AND NOT ${MAILBOX_OWNER_IS_ACTIVE_MEMBER}`;

/** The row carries the mailbox id and a closed reason only: no address, no owner. */
function writeAutoDisconnectAudit(client: Prisma.TransactionClient, mailbox: { id: string; workspaceId: string }) {
  const action: MailWorkerAuditAction = "MAILBOX_AUTO_DISCONNECTED";
  return writeAuditLog(
    {
      workspaceId: mailbox.workspaceId,
      userId: null,
      actor: MAIL_WORKER_ACTOR,
      actorType: ActorType.SYSTEM,
      actionType: action,
      targetType: "Mailbox",
      targetId: mailbox.id,
      summary: "A personal mailbox was disconnected because its owner is no longer an active member.",
      payload: { mailboxId: mailbox.id, reason: "owner_departed" },
    },
    { client },
  );
}

/**
 * Puts into disconnect every personal mailbox whose owner is no longer an ACTIVE member of its workspace, each in its
 * own transaction with a system audit row. Shared mailboxes have no owner and are left alone. Each mailbox is
 * re-checked by its own conditional update, so one disconnected meanwhile is neither changed nor audited again, and
 * one mailbox's failure is logged with a closed code and does not hold back the others. Returns the number changed.
 * The mail worker runs it once at the start of every pass, before the purge (lib/mail/worker); a sync pass does not
 * run it again, and the worker's due query leaves such mailboxes out whether or not this step succeeded.
 */
export async function disconnectMailboxesOfDepartedOwners(db: PrismaClient, input: { now: Date }): Promise<number> {
  const tables = mailTables();
  const candidates = await db.$queryRaw<Array<{ id: string; workspaceId: string }>>`
    SELECT m.id, m.workspaceId FROM ${tables.Mailbox} m WHERE ${DEPARTED_OWNER}`;
  let changed = 0;
  for (const mailbox of candidates) {
    try {
      const done = await db.$transaction(async (tx) => {
        const rows = await tx.$executeRaw`
          UPDATE ${tables.Mailbox} m SET m.status = 'DISCONNECTING', m.disconnectRequestedAt = ${input.now}, m.updatedAt = ${input.now}
          WHERE m.id = ${mailbox.id} AND ${DEPARTED_OWNER}`;
        if (rows !== 1) return false;
        await writeAutoDisconnectAudit(tx, mailbox);
        return true;
      });
      if (done) changed += 1;
    } catch {
      // Tried again on the next pass and never synced meanwhile; the error text may name the address and is not logged.
      log({ event: "mail_departed_disconnect", mailboxId: mailbox.id, code: "disconnect_failed" });
    }
  }
  return changed;
}

type MailboxRow = {
  id: string;
  workspaceId: string;
  address: string;
  ownerUserId: string | null;
  status: string;
  credentialRef: string | null;
  retiredCredentialRef: string | null;
};
type FolderState = { role: MailFolderRole; path: string; uidValidity: bigint; lastUid: number; cursor: number | null; backfillDone: boolean };
type Pass = {
  deps: MailSyncDeps;
  tables: MailTables;
  mailbox: MailboxRow;
  session: MailImapSession;
  token: string;
  started: number;
  remaining: number;
  /** The client dropped the connection over an answer too large: the pass opens and fetches nothing more. */
  sessionLost: boolean;
  /** Messages stored as placeholders because the server gave no data for them; see MAIL_SYNC_MAX_UNREADABLE_PER_PASS. */
  unreadable: number;
  counts: Omit<MailSyncResult, "outcome">;
};
type Step = { lastUid: number } | { cursor: number };

/** The mailbox stopped being this pass's to write: disconnected, reconnected, failed or taken over. */
class PassStopped extends Error {
  constructor() {
    super("mail sync pass stopped");
    this.name = "PassStopped";
  }
}

/** Neither a message nor its placeholder could be stored: the pass stops at it, and the next pass tries it again. */
class StoreFailed extends Error {
  constructor() {
    super("mail message could not be stored");
    this.name = "StoreFailed";
  }
}

function log(entry: Record<string, string | number>) {
  console.info(JSON.stringify(entry));
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
}

async function readMailbox(db: PrismaClient, tables: MailTables, mailboxId: string): Promise<MailboxRow | null> {
  const [row] = await db.$queryRaw<MailboxRow[]>`
    SELECT id, workspaceId, address, ownerUserId, status, credentialRef, retiredCredentialRef FROM ${tables.Mailbox} WHERE id = ${mailboxId}`;
  return row ?? null;
}

const PAST_DEADLINE = Symbol("past deadline");

/**
 * The promise's outcome, or PAST_DEADLINE once `expired` fires first. A value that arrives later goes to `late`, so a
 * connection made after the pass gave up on it is still closed.
 */
function beforeDeadline<T>(promise: Promise<T>, expired: AbortSignal, late: (value: T) => void = () => {}): Promise<T | typeof PAST_DEADLINE> {
  return new Promise((resolve, reject) => {
    const giveUp = () => {
      promise.then(late, () => {});
      resolve(PAST_DEADLINE);
    };
    if (expired.aborted) return giveUp();
    expired.addEventListener("abort", giveUp, { once: true });
    promise.then(
      (value) => {
        expired.removeEventListener("abort", giveUp);
        resolve(value);
      },
      (error: unknown) => {
        expired.removeEventListener("abort", giveUp);
        reject(error);
      },
    );
  });
}

/**
 * The password, or why the pass cannot have it: the vault has no such entry (`credential_missing`), the vault failed,
 * whatever it threw (`vault_unavailable`), or it had not answered by the pass deadline (`vault_timeout`). Either way
 * the pass is skipped, never retried with another credential; the code is all that is recorded, never the error text
 * or the reference.
 */
async function openCredential(
  vault: MailCredentialVault,
  ref: string,
  expired: AbortSignal,
): Promise<{ password: string } | { code: "credential_missing" | "vault_unavailable" | "vault_timeout" }> {
  let password: string | null | typeof PAST_DEADLINE;
  try {
    password = await beforeDeadline(vault.open(ref), expired);
  } catch {
    return { code: "vault_unavailable" };
  }
  if (password === PAST_DEADLINE) return { code: "vault_timeout" };
  return password === null ? { code: "credential_missing" } : { password };
}

async function recordSyncError(deps: MailSyncDeps, tables: MailTables, mailboxId: string, token: string, code: string): Promise<void> {
  await deps.db.$executeRaw`
    UPDATE ${tables.Mailbox} SET lastSyncErrorCode = ${code}, updatedAt = ${deps.now()}
    WHERE id = ${mailboxId} AND leaseToken = ${token} AND status IN ('PENDING_VERIFY', 'ACTIVE')`;
}

/**
 * A refused password counts only against the credential that was tried: a member who pasted a new one meanwhile is
 * not judged by the old one. A never-verified credential fails at once; a working one after MAIL_AUTH_FAILURE_LIMIT
 * failures in a row. MySQL assigns left to right, so `status` still sees the count from before this failure.
 */
async function recordAuthFailure(deps: MailSyncDeps, tables: MailTables, mailboxId: string, token: string, credentialRef: string): Promise<boolean> {
  const rows = await deps.db.$executeRaw`
    UPDATE ${tables.Mailbox}
    SET status = CASE WHEN status = 'PENDING_VERIFY' OR authFailureCount + 1 >= ${MAIL_AUTH_FAILURE_LIMIT} THEN 'AUTH_FAILED' ELSE status END,
        authFailureCount = authFailureCount + 1, lastSyncErrorCode = 'auth_failed', updatedAt = ${deps.now()}
    WHERE id = ${mailboxId} AND leaseToken = ${token} AND status IN ('PENDING_VERIFY', 'ACTIVE')
      AND credentialRef = ${credentialRef}`;
  return rows === 1;
}

async function markConnected(deps: MailSyncDeps, tables: MailTables, mailboxId: string, token: string, credentialRef: string): Promise<boolean> {
  const rows = await deps.db.$executeRaw`
    UPDATE ${tables.Mailbox} SET status = 'ACTIVE', authFailureCount = 0, updatedAt = ${deps.now()}
    WHERE id = ${mailboxId} AND leaseToken = ${token} AND status IN ('PENDING_VERIFY', 'ACTIVE')
      AND credentialRef = ${credentialRef}`;
  return rows === 1;
}

/**
 * The default vault's references start with this prefix (lib/mail/credential-vault, which keeps it private; the purge
 * tests seal with the real default vault to hold the two together).
 */
const DEFAULT_VAULT_REF_PREFIX = "ts:";

/**
 * The credential a reconnect replaced, once the new one has worked: destroyed when the vault keeps credentials outside
 * the row and no mailbox column still refers to it, then the column is cleared. A vault that cannot delete leaves the
 * column for the next pass. Also used by lib/mail/purge for mailboxes no pass visits, under its own lease. Returns
 * whether the column was cleared.
 *
 * The default vault has nothing to delete because its reference is the ciphertext. A reference in any other shape was
 * sealed by another vault (the web process was given one, this worker was not), so clearing the column would lose the
 * only pointer to an entry still stored elsewhere: it is kept, as for a vault that cannot delete.
 */
export async function retireCredential(
  deps: Pick<MailSyncDeps, "db" | "vault" | "now">,
  mailboxId: string,
  token: string,
  ref: string,
): Promise<boolean> {
  const tables = mailTables();
  if (deps.vault === defaultMailCredentialVault && !ref.startsWith(DEFAULT_VAULT_REF_PREFIX)) {
    log({ event: "mail_sync_retired_credential", mailboxId, code: "vault_unavailable" });
    return false;
  }
  const [{ holders }] = await deps.db.$queryRaw<Array<{ holders: bigint }>>`
    SELECT COUNT(*) AS holders FROM ${tables.Mailbox}
    WHERE credentialRef = ${ref} OR (retiredCredentialRef = ${ref} AND id <> ${mailboxId})`;
  if (Number(holders) === 0 && deps.vault.destroyRequired) {
    try {
      await deps.vault.destroy(ref);
    } catch {
      log({ event: "mail_sync_retired_credential", mailboxId, code: "vault_unavailable" });
      return false;
    }
  }
  const rows = await deps.db.$executeRaw`
    UPDATE ${tables.Mailbox} SET retiredCredentialRef = NULL, updatedAt = ${deps.now()}
    WHERE id = ${mailboxId} AND retiredCredentialRef = ${ref} AND leaseToken = ${token}`;
  return rows === 1;
}

/** Counts one message against the pass, unless the pass is full or out of time. */
function takeOne(pass: Pass): boolean {
  if (pass.remaining <= 0) return false;
  if (pass.deps.now().getTime() - pass.started >= MAIL_SYNC_PASS_BUDGET_SECONDS * 1000) return false;
  pass.remaining -= 1;
  return true;
}

function advance(db: PrismaClient | Prisma.TransactionClient, pass: Pass, folder: FolderState, step: Step) {
  const [set, forward] =
    "lastUid" in step
      ? [Prisma.sql`s.lastUid = ${step.lastUid}`, Prisma.sql`s.lastUid < ${step.lastUid}`]
      : [Prisma.sql`s.backfillCursorUid = ${step.cursor}`, Prisma.sql`(s.backfillCursorUid IS NULL OR s.backfillCursorUid > ${step.cursor})`];
  return db.$executeRaw`
    UPDATE ${pass.tables.MailboxFolderState} s JOIN ${pass.tables.Mailbox} b ON b.id = s.mailboxId
    SET ${set}, s.updatedAt = ${pass.deps.now()}
    WHERE s.mailboxId = ${pass.mailbox.id} AND s.folderRole = ${folder.role} AND s.uidValidity = ${folder.uidValidity} AND ${forward}
      AND b.status IN ('PENDING_VERIFY', 'ACTIVE') AND b.leaseToken = ${pass.token}`;
}

async function advanceOnly(pass: Pass, folder: FolderState, step: Step): Promise<void> {
  if ((await advance(pass.deps.db, pass, folder, step)) !== 1) throw new PassStopped();
}

async function messageExists(pass: Pass, folder: FolderState, uid: number, hash: string | null): Promise<boolean> {
  const rows = await pass.deps.db.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM ${pass.tables.MailMessage}
    WHERE mailboxId = ${pass.mailbox.id} AND folderRole = ${folder.role}
      AND ((uidValidity = ${folder.uidValidity} AND uid = ${uid}) ${hash === null ? Prisma.empty : Prisma.sql`OR rfcMessageIdHash = ${hash}`})
    LIMIT 1`;
  return rows.length > 0;
}

type Fetched = { mail: NormalizedMail; attachments: MailImapAttachment[] } | null;

/**
 * Up to the parser limit a message is fetched whole. Beyond it only the header block and one text part are fetched
 * (attachments come from the structure), and a message over the deployment's fetch limit is always marked truncated.
 * So is one listing more attachments than MAIL_MAX_ATTACHMENTS_PER_MESSAGE, of which only the first are kept.
 * null: the source could not be parsed.
 */
async function fetchMail(pass: Pass, header: MailImapHeader): Promise<Fetched> {
  const { config } = pass.deps;
  const wholeLimit = Math.min(config.fetchMaxBytes, MAIL_NORMALIZE_SOURCE_MAX_BYTES);
  let source: Buffer;
  let truncated: boolean;
  let attachments: MailImapAttachment[] | null = null;
  if (header.sizeBytes <= wholeLimit) {
    ({ source, truncated } = await pass.session.fetchSource(header.uid, wholeLimit));
  } else {
    const parts = await pass.session.fetchTextParts(header.uid, MAIL_NORMALIZE_SOURCE_MAX_BYTES);
    ({ source, attachments } = parts);
    truncated = parts.truncated || header.sizeBytes > config.fetchMaxBytes;
  }
  let mail: NormalizedMail;
  try {
    mail = await normalizeMailSource(source, { bodyMaxBytes: config.bodyMaxBytes, sourceTruncated: truncated });
  } catch (error) {
    if (error instanceof MailParseError) return null;
    throw error;
  }
  if (truncated) {
    // A fetch that stopped inside a multi-byte character decodes it as U+FFFD; the stored text ends before it instead.
    const textBody = mail.textBody.replace(/�+\s*$/u, "");
    mail = { ...mail, textBody, bodyBytes: Buffer.byteLength(textBody, "utf8") };
  }
  const listed = attachments ?? mail.attachments;
  if (listed.length > MAIL_MAX_ATTACHMENTS_PER_MESSAGE) mail = { ...mail, truncated: true };
  return { mail, attachments: listed.slice(0, MAIL_MAX_ATTACHMENTS_PER_MESSAGE) };
}

/** MySQL's errno of a failed raw statement, which Prisma reports as P2010 with the errno in `meta.code`. */
function rawStatementErrno(error: unknown): string | null {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2010") return null;
  return String((error.meta as { code?: unknown } | undefined)?.code);
}

/** A duplicate key (MySQL 1062) on one of the message's rows, as the raw INSERT reports it (measured on 8.0 and 8.4). */
function isUniqueViolation(error: unknown): boolean {
  return rawStatementErrno(error) === "1062";
}

/** MySQL's lock wait timeout and deadlock, as a raw statement (P2010) reports them in `meta.code`. */
const TRANSIENT_MYSQL_CODES = new Set(["1205", "1213"]);

/**
 * A grant (1142), table (1146) or database (1044) the deployment has not set up for this identity. No fault of the
 * message: storing it as a placeholder would lose its body for good, so the pass stops as for a transient error.
 */
const MISCONFIGURED_MYSQL_CODES = new Set(["1142", "1146", "1044"]);

function isMisconfiguredDatabaseError(error: unknown): boolean {
  return MISCONFIGURED_MYSQL_CODES.has(rawStatementErrno(error) ?? "");
}

/**
 * The database could not take the write just now, as opposed to refusing the values: a write conflict or deadlock
 * (P2034), no pooled connection in time (P2024), a transaction that could not start or ran out of time (P2028), a raw
 * statement's lock wait timeout or deadlock (P2010 with MySQL code 1205 or 1213; any other P2010 is not), or a
 * connection error (P1xxx).
 */
function isTransientDatabaseError(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === "P2010") return TRANSIENT_MYSQL_CODES.has(rawStatementErrno(error)!);
    return error.code === "P2034" || error.code === "P2024" || error.code === "P2028" || error.code.startsWith("P1");
  }
  return error instanceof Prisma.PrismaClientInitializationError && (error.errorCode?.startsWith("P1") ?? false);
}

/**
 * The message's rows and its watermark step in one transaction. A message stored under another UID is a duplicate.
 * Ids are drawn here, as the Prisma client did for these models, and createdAt is the pass's clock sent as a UTC value,
 * never the column default (CURRENT_TIMESTAMP follows the session time zone). The attachments go in one statement.
 */
async function storeMessage(pass: Pass, folder: FolderState, header: MailImapHeader, step: Step, headerHash: string | null, fetched: Fetched) {
  const { mailbox, tables } = pass;
  const mail = fetched?.mail ?? null;
  const attachments = fetched?.attachments ?? [];
  try {
    await pass.deps.db.$transaction(async (tx) => {
      if ((await advance(tx, pass, folder, step)) !== 1) throw new PassStopped();
      const id = randomUUID();
      // A placeholder still needs a thread of its own.
      const threadKey = mail?.threadKey ?? headerHash ?? sha256(`placeholder:${mailbox.id}:${folder.role}:${folder.uidValidity}:${header.uid}`);
      // By folder only: the From header is the sender's to write, and anyone can put the member's address in it.
      const direction = folder.role === "SENT" ? "OUTBOUND" : "INBOUND";
      await tx.$executeRaw`
        INSERT INTO ${tables.MailMessage} (id, workspaceId, mailboxId, folderRole, uidValidity, uid, rfcMessageIdHash, threadKey,
          subject, fromName, fromAddress, toJson, ccJson, sentAt, receivedAt, direction, hasAttachments, sizeBytes, bodyState, createdAt)
        VALUES (${id}, ${mailbox.workspaceId}, ${mailbox.id}, ${folder.role}, ${folder.uidValidity}, ${BigInt(header.uid)},
          ${headerHash ?? mail?.rfcMessageIdHash ?? null}, ${threadKey}, ${mail?.subject ?? ""}, ${mail?.fromName ?? null},
          ${mail?.fromAddress ?? null}, ${JSON.stringify(mail?.to ?? [])}, ${JSON.stringify(mail?.cc ?? [])}, ${mail?.sentAt ?? null},
          ${header.internalDate}, ${direction}, ${attachments.length > 0}, ${Math.min(header.sizeBytes, MAX_INT)},
          ${mail ? "STORED" : "PARSE_FAILED"}, ${pass.deps.now()})`;
      if (mail) {
        await tx.$executeRaw`
          INSERT INTO ${tables.MailMessageBody} (messageId, textBody, truncated, bytes)
          VALUES (${id}, ${mail.textBody}, ${mail.truncated}, ${mail.bodyBytes})`;
      }
      if (attachments.length > 0) {
        const rows = attachments.map((attachment) =>
          Prisma.sql`(${randomUUID()}, ${id}, ${attachment.filename}, ${attachment.contentType}, ${Math.min(attachment.sizeBytes, MAX_INT)})`);
        await tx.$executeRaw`
          INSERT INTO ${tables.MailAttachment} (id, messageId, filename, contentType, sizeBytes) VALUES ${Prisma.join(rows)}`;
      }
    });
  } catch (error) {
    // The same message under another UID (a duplicate delivery, say) is already stored.
    if (!isUniqueViolation(error)) throw error;
    await advanceOnly(pass, folder, step);
    return "duplicate";
  }
  return "stored";
}

/**
 * One message: skipped if already stored under its UID or its Message-ID, otherwise fetched, parsed and committed
 * together with the watermark step. The Message-ID is read on its own, within a bound, before the message is fetched.
 * A message the database refuses (a value the sender shaped that got past the parser, say) is stored as a placeholder
 * instead, so one message cannot hold the folder back for good. When even the placeholder is refused, the database
 * could not take the write just now, or this identity lacks a grant, table or database the deployment should have set
 * up, the pass stops here with `store_failed` and the next pass tries the message again.
 * The database's error is never logged: it can quote the values.
 *
 * A message whose answer is over the client's bounds (a name in its structure longer than the bound, say) is stored as
 * a placeholder too. The client has dropped the connection by then, so the pass ends after it and the next pass goes on.
 * So is a message the server gives no data for (an answer the client drops, say); the session is still usable then,
 * and the pass goes on, up to MAIL_SYNC_MAX_UNREADABLE_PER_PASS such messages.
 */
async function syncMessage(pass: Pass, folder: FolderState, header: MailImapHeader, step: Step): Promise<void> {
  if (await messageExists(pass, folder, header.uid, null)) return skipDuplicate(pass, folder, step);
  // The server's own date for the message; one the column cannot hold is a garbled answer.
  if (!isStorableDateTime(header.internalDate)) throw new MailImapError("protocol_error");

  let headerHash: string | null = null;
  let fetched: Fetched;
  let unreadable = false;
  try {
    const [read] = await collect(pass.session.fetchMessageIds({ uids: [header.uid] }));
    headerHash = read?.uid === header.uid && read.rfcMessageId !== null ? hashRfcMessageId(read.rfcMessageId) : null;
    if (headerHash !== null && (await messageExists(pass, folder, header.uid, headerHash))) return skipDuplicate(pass, folder, step);
    fetched = await fetchMail(pass, header);
  } catch (error) {
    if (error instanceof MailImapAnswerTooLarge) {
      log({ event: "mail_sync_message", mailboxId: pass.mailbox.id, code: "answer_too_large" });
      pass.sessionLost = true;
    } else if (error instanceof MailImapMessageUnreadable) {
      log({ event: "mail_sync_message", mailboxId: pass.mailbox.id, code: "message_unreadable" });
      unreadable = true;
    } else {
      throw error;
    }
    fetched = null;
  }
  let stored: "stored" | "duplicate";
  try {
    stored = await storeMessage(pass, folder, header, step, headerHash, fetched);
  } catch (error) {
    if (error instanceof PassStopped) throw error;
    if (fetched === null || isTransientDatabaseError(error) || isMisconfiguredDatabaseError(error)) throw new StoreFailed();
    log({ event: "mail_sync_message", mailboxId: pass.mailbox.id, code: "stored_as_placeholder" });
    fetched = null;
    try {
      stored = await storeMessage(pass, folder, header, step, headerHash, null);
    } catch (retryError) {
      if (retryError instanceof PassStopped) throw retryError;
      throw new StoreFailed();
    }
  }
  if (stored === "duplicate") pass.counts.duplicates += 1;
  else if (fetched) pass.counts.inserted += 1;
  else pass.counts.placeholders += 1;
  // Stored with its watermark step already; the pass stops after it.
  if (unreadable && ++pass.unreadable >= MAIL_SYNC_MAX_UNREADABLE_PER_PASS) throw new MailImapError("protocol_error");
}

async function skipDuplicate(pass: Pass, folder: FolderState, step: Step): Promise<void> {
  await advanceOnly(pass, folder, step);
  pass.counts.duplicates += 1;
}

/** First sight of a folder: everything already in it is back-fill, newest first; only later arrivals are new mail. */
async function createFolderState(pass: Pass, role: MailFolderRole, path: string, opened: { uidValidity: bigint; uidNext: number }) {
  const rows = await pass.deps.db.$executeRaw`
    INSERT INTO ${pass.tables.MailboxFolderState} (id, mailboxId, folderRole, folderPath, uidValidity, lastUid, backfillCursorUid, backfillDone, updatedAt)
    SELECT ${randomUUID()}, b.id, ${role}, ${path}, ${opened.uidValidity}, ${opened.uidNext - 1}, ${opened.uidNext}, false, ${pass.deps.now()}
    FROM ${pass.tables.Mailbox} b WHERE b.id = ${pass.mailbox.id} AND b.status IN ('PENDING_VERIFY', 'ACTIVE') AND b.leaseToken = ${pass.token}`;
  if (rows !== 1) throw new PassStopped();
}

/**
 * The folder's UIDs were renumbered (UIDVALIDITY changed) or the role now points at another folder. The folder starts
 * over as on first sight and nothing stored is touched: back-fill walks the window again, and a message stored under
 * its old UID is skipped by its Message-ID before it is downloaded. The cursor moves with every message, so a walk cut
 * short resumes on the next pass. Nothing reads a stored UID except the skip check in syncMessage.
 */
async function resetFolderState(pass: Pass, role: MailFolderRole, path: string, opened: { uidValidity: bigint; uidNext: number }) {
  const rows = await pass.deps.db.$executeRaw`
    UPDATE ${pass.tables.MailboxFolderState} s JOIN ${pass.tables.Mailbox} b ON b.id = s.mailboxId
    SET s.uidValidity = ${opened.uidValidity}, s.folderPath = ${path}, s.lastUid = ${opened.uidNext - 1},
        s.backfillCursorUid = ${opened.uidNext}, s.backfillDone = false, s.updatedAt = ${pass.deps.now()}
    WHERE s.mailboxId = ${pass.mailbox.id} AND s.folderRole = ${role}
      AND b.status IN ('PENDING_VERIFY', 'ACTIVE') AND b.leaseToken = ${pass.token}`;
  if (rows !== 1) throw new PassStopped();
}

async function readFolderState(pass: Pass, role: MailFolderRole): Promise<FolderState | null> {
  const [row] = await pass.deps.db.$queryRaw<
    Array<{ folderPath: string; uidValidity: bigint; lastUid: bigint; backfillCursorUid: bigint | null; backfillDone: number | boolean }>
  >`
    SELECT folderPath, uidValidity, lastUid, backfillCursorUid, backfillDone FROM ${pass.tables.MailboxFolderState}
    WHERE mailboxId = ${pass.mailbox.id} AND folderRole = ${role}`;
  if (!row) return null;
  return {
    role,
    path: row.folderPath,
    uidValidity: BigInt(row.uidValidity),
    lastUid: Number(row.lastUid),
    cursor: row.backfillCursorUid === null ? null : Number(row.backfillCursorUid),
    backfillDone: Boolean(Number(row.backfillDone)),
  };
}

/** Opens the folder, brings its state in line with the server, and takes the new mail above the watermark, oldest first. */
async function syncNewMail(pass: Pass, role: MailFolderRole, path: string): Promise<FolderState> {
  const opened = await pass.session.openReadOnly(path);
  const previous = await readFolderState(pass, role);
  if (!previous) await createFolderState(pass, role, path, opened);
  else if (previous.uidValidity !== opened.uidValidity || previous.path !== path) await resetFolderState(pass, role, path, opened);
  const folder = (await readFolderState(pass, role))!;

  // `n:*` returns the last message even when it is below n, so anything at or under the watermark is dropped.
  const fresh = (await collect(pass.session.fetchHeaders({ fromUid: folder.lastUid + 1 })))
    .filter((header) => header.uid > folder.lastUid)
    .sort((a, b) => a.uid - b.uid);
  for (const header of fresh) {
    if (pass.sessionLost || !takeOne(pass)) break;
    await syncMessage(pass, folder, header, { lastUid: header.uid });
  }
  return folder;
}

/** Older mail inside the look-back window, newest first, below the back-fill cursor. */
async function backfill(pass: Pass, folder: FolderState): Promise<void> {
  if (folder.backfillDone || pass.remaining <= 0 || pass.sessionLost) return;
  const opened = await pass.session.openReadOnly(folder.path);
  // Renumbered since the start of this pass: realigned on the next one.
  if (opened.uidValidity !== folder.uidValidity) return;

  const since = new Date(pass.started - pass.deps.config.backfillDays * DAY_MS);
  const candidates = (await pass.session.searchUidsSince(since))
    .filter((uid) => folder.cursor === null || uid < folder.cursor)
    .sort((a, b) => b - a);
  const chosen = candidates.slice(0, pass.remaining);
  const headers = new Map((await collect(pass.session.fetchHeaders({ uids: chosen }))).map((header) => [header.uid, header]));
  let handled = 0;
  for (const uid of chosen) {
    if (pass.sessionLost || !takeOne(pass)) break;
    const header = headers.get(uid);
    // SEARCH SINCE compares whole days, so the cutoff day can bring messages a few hours too old; an expunged message
    // has no header. Either way the cursor moves past it.
    if (!header || header.internalDate.getTime() < since.getTime()) await advanceOnly(pass, folder, { cursor: uid });
    else await syncMessage(pass, folder, header, { cursor: uid });
    handled += 1;
  }
  if (handled < candidates.length) return;
  const rows = await pass.deps.db.$executeRaw`
    UPDATE ${pass.tables.MailboxFolderState} s JOIN ${pass.tables.Mailbox} b ON b.id = s.mailboxId
    SET s.backfillDone = true, s.updatedAt = ${pass.deps.now()}
    WHERE s.mailboxId = ${pass.mailbox.id} AND s.folderRole = ${folder.role} AND s.uidValidity = ${folder.uidValidity}
      AND s.backfillDone = false AND b.status IN ('PENDING_VERIFY', 'ACTIVE') AND b.leaseToken = ${pass.token}`;
  if (rows !== 1) throw new PassStopped();
}

/** New mail in both folders first, then back-fill with what is left of the pass. Returns false when there is no sent folder. */
async function syncFolders(pass: Pass): Promise<boolean> {
  const folders = await pass.session.listFolders();
  const sentPath =
    folders.find((folder) => folder.specialUse === "\\Sent")?.path ??
    MAIL_SENT_FOLDER_FALLBACK_NAMES.find((name) => folders.some((folder) => folder.path === name)) ??
    null;
  const targets: Array<[MailFolderRole, string]> = sentPath === null ? [["INBOX", "INBOX"]] : [["INBOX", "INBOX"], ["SENT", sentPath]];
  const states: FolderState[] = [];
  for (const [role, path] of targets) {
    if (pass.sessionLost) break;
    states.push(await syncNewMail(pass, role, path));
  }
  for (const folder of states) await backfill(pass, folder);
  return sentPath !== null;
}

async function runPass(deps: MailSyncDeps, tables: MailTables, mailboxId: string, token: string, started: Date, counts: Pass["counts"]): Promise<MailSyncOutcome> {
  const mailbox = await readMailbox(deps.db, tables, mailboxId);
  if (!mailbox || (mailbox.status !== "PENDING_VERIFY" && mailbox.status !== "ACTIVE")) return "not_active";

  const credentialRef = mailbox.credentialRef;
  if (credentialRef === null) {
    await recordSyncError(deps, tables, mailboxId, token, "credential_missing");
    return "credential_missing";
  }

  // From here on, the credential, the connection and every IMAP call are given up at the deadline. Database calls and
  // the vault's destroy are not raced; they are bounded by their own clients.
  const expired = new AbortController();
  let session: MailImapSession | null = null;
  const deadline = started.getTime() + MAIL_SYNC_PASS_DEADLINE_SECONDS * 1000;
  const watchdog = setInterval(() => {
    if (expired.signal.aborted || deps.now().getTime() < deadline) return;
    expired.abort();
    session?.abort();
  }, DEADLINE_CHECK_MS);
  watchdog.unref();
  try {
    const opened = await openCredential(deps.vault, credentialRef, expired.signal);
    if ("code" in opened) {
      await recordSyncError(deps, tables, mailboxId, token, opened.code);
      return opened.code;
    }

    let connected: MailImapSession | typeof PAST_DEADLINE;
    try {
      connected = await beforeDeadline(
        deps.connectImap({ host: deps.config.imapHost, port: deps.config.imapPort, address: mailbox.address, password: opened.password, signal: expired.signal }),
        expired.signal,
        (late) => void late.close().catch(() => {}),
      );
    } catch (error) {
      if (!(error instanceof MailImapError)) throw error;
      if (error.code === "auth_failed") return (await recordAuthFailure(deps, tables, mailboxId, token, credentialRef)) ? "auth_failed" : "not_active";
      // Unreachable, timed out or garbled: not the password's fault. Status and failure count stay as they are.
      await recordSyncError(deps, tables, mailboxId, token, error.code);
      return error.code;
    }
    if (connected === PAST_DEADLINE) {
      await recordSyncError(deps, tables, mailboxId, token, "timeout");
      return "timeout";
    }
    session = connected;
    try {
      if (!(await markConnected(deps, tables, mailboxId, token, credentialRef))) return "not_active";
      if (mailbox.retiredCredentialRef !== null) await retireCredential(deps, mailboxId, token, mailbox.retiredCredentialRef);

      const pass: Pass = { deps, tables, mailbox, session: connected, token, started: started.getTime(), remaining: MAIL_SYNC_MAX_MESSAGES_PER_PASS, sessionLost: false, unreadable: 0, counts };
      const sentFound = await syncFolders(pass);
      // A missing sent folder stays reported; any other earlier error is cleared by a complete pass. A pass cut short by
      // an answer over the client's bounds is due again at once, so a run of such messages costs a pass each, not a sync
      // interval each.
      const finished = await deps.db.$executeRaw`
        UPDATE ${tables.Mailbox} SET lastSyncAt = ${deps.now()}, lastSyncErrorCode = ${sentFound ? null : "sent_folder_not_found"},
          ${pass.sessionLost ? Prisma.sql`lastSyncAttemptAt = NULL,` : Prisma.empty} updatedAt = ${deps.now()}
        WHERE id = ${mailboxId} AND leaseToken = ${token} AND status IN ('PENDING_VERIFY', 'ACTIVE')`;
      if (finished !== 1) return "not_active";
      return mailbox.status === "PENDING_VERIFY" ? "verified" : "synced";
    } catch (error) {
      if (error instanceof PassStopped) return "not_active";
      if (error instanceof StoreFailed) {
        await recordSyncError(deps, tables, mailboxId, token, "store_failed");
        return "store_failed";
      }
      if (!(error instanceof MailImapError)) throw error;
      // The connection this pass dropped itself fails as unreachable; the cause was the deadline.
      const code = expired.signal.aborted ? "timeout" : error.code;
      await recordSyncError(deps, tables, mailboxId, token, code);
      return code;
    } finally {
      await connected.close();
    }
  } finally {
    clearInterval(watchdog);
  }
}

export async function syncMailboxOnce(deps: MailSyncDeps, mailboxId: string): Promise<MailSyncResult> {
  const tables = mailTables();
  const started = deps.now();
  const counts = { inserted: 0, placeholders: 0, duplicates: 0 };
  let outcome: MailSyncOutcome = "lease_busy";
  const token = await claimMailboxLease(deps.db, { mailboxId, workerId: deps.workerId, now: started });
  if (token !== null) {
    try {
      outcome = await runPass(deps, tables, mailboxId, token, started, counts);
    } finally {
      await releaseMailboxLease(deps.db, { mailboxId, leaseToken: token, now: deps.now() });
    }
  }
  log({ event: "mail_sync_pass", mailboxId, outcome, ...counts, durationMs: deps.now().getTime() - started.getTime() });
  return { outcome, ...counts };
}
