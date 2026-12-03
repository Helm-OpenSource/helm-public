import { ActorType, Prisma, type PrismaClient } from "@prisma/client";

import { writeAuditLog } from "@/lib/audit";

import type { MailCredentialVault } from "./credential-vault";
import { deleteMessages } from "./retention";
import { mailTables, type MailTables } from "./tables";
import {
  MAIL_WORKER_ACTOR,
  claimMailboxLease,
  releaseMailboxLease,
  retireCredential,
  type MailWorkerAuditAction,
} from "./sync";

/**
 * Erasing what a disconnect leaves behind, retired credentials no sync pass will reach, and credentials sealed for a
 * row that was never written. Run by the mail worker under the worker identity, whether member mail is switched on or
 * not.
 *
 * Each mailbox is worked on under the same lease as a sync pass (lib/mail/sync), so a pass still running is waited
 * for, and every write to the Mailbox row is bound to this run's lease token: once another holder takes over, this
 * run changes nothing more there. Deleting a disconnecting mailbox's mail needs no such guard, since nothing adds to it
 * any more and deleting twice is harmless. The Mailbox row goes last, together with its audit row, and only once both
 * credential columns are empty; until then it is what brings the mailbox back to the next run.
 */

export const MAIL_PURGE_BATCH = 500;
/**
 * The most orphaned credentials one pass tries to destroy. An orphan comes from a connect that sealed a credential and
 * then failed to write its row, so there are few; the cap keeps a vault that answers slowly from holding up the steps
 * behind it, and the rest go on the next pass.
 */
export const MAIL_ORPHAN_BATCH = 50;

export type MailCleanupDeps = {
  db: PrismaClient;
  vault: MailCredentialVault;
  /** Read afresh for every lease and write, so a long run never takes a lease that has already run out. */
  now: () => Date;
  workerId: string;
  /** Asked before each mailbox; once true, the rest are left to the next pass (the worker's budget, or a shutdown). */
  shouldStop?: () => boolean;
  /** Called after each mailbox, whatever came of it (the worker's heartbeat). Must not throw. */
  afterMailbox?: () => Promise<void>;
};
type Removed = { messages: number; bodies: number; attachments: number };

/** Runs `work` under the mailbox's lease; null when someone else holds it. */
async function underLease<T>(deps: MailCleanupDeps, mailboxId: string, work: (token: string) => Promise<T>): Promise<T | null> {
  const token = await claimMailboxLease(deps.db, { mailboxId, workerId: deps.workerId, now: deps.now() });
  if (token === null) return null;
  try {
    return await work(token);
  } finally {
    await releaseMailboxLease(deps.db, { mailboxId, leaseToken: token, now: deps.now() });
  }
}

async function readCredentials(db: PrismaClient, tables: MailTables, mailboxId: string) {
  const [row] = await db.$queryRaw<Array<{ status: string; credentialRef: string | null; retiredCredentialRef: string | null }>>`
    SELECT status, credentialRef, retiredCredentialRef FROM ${tables.Mailbox} WHERE id = ${mailboxId}`;
  return row ?? null;
}

/**
 * The retired credentials of mailboxes no sync pass visits: a pass runs only while a mailbox is PENDING_VERIFY or
 * ACTIVE and retires the replaced credential itself (lib/mail/sync runPass). In practice this is a reconnect whose
 * new password failed at once (AUTH_FAILED), which keeps the member from trying again until the old one is gone. A
 * DISCONNECTING mailbox is the purge's: it retires both columns before it deletes the row. Uses the sync's own rule for
 * when a reference may be destroyed. Returns the number of columns cleared.
 */
export async function destroyRetiredCredentials(deps: MailCleanupDeps): Promise<number> {
  const tables = mailTables();
  const candidates = await deps.db.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM ${tables.Mailbox} WHERE retiredCredentialRef IS NOT NULL AND status NOT IN ('PENDING_VERIFY', 'ACTIVE', 'DISCONNECTING')`;
  let cleared = 0;
  for (const { id } of candidates) {
    if (deps.shouldStop?.()) break;
    try {
      // Read again under the lease: another worker may have cleared the column since, and the member reconnected, which
      // makes the mailbox (and its newly retired credential) the sync pass's again.
      const done = await underLease(deps, id, async (token) => {
        const row = await readCredentials(deps.db, tables, id);
        if (!row || row.retiredCredentialRef === null || ["PENDING_VERIFY", "ACTIVE", "DISCONNECTING"].includes(row.status)) return false;
        return retireCredential(deps, id, token, row.retiredCredentialRef);
      });
      if (done) cleared += 1;
    } catch {
      // As in the purge below: one mailbox's failure must not hold back the others. The column stays for the next pass;
      // the error text may name the database or the vault and is not logged.
      console.info(JSON.stringify({ event: "mail_retired_credential_sweep", mailboxId: id, code: "sweep_failed" }));
    }
    await deps.afterMailbox?.();
  }
  return cleared;
}

const ORPHANED = "mail_credential_orphaned";
const ORPHAN_DESTROYED: MailWorkerAuditAction = "mail_credential_orphan_destroyed";
/** Orphan records already reported as unreadable by this process: such a record is read on every pass, logged once. */
const reportedUnreadable = new Set<string>();

/** The reference in an orphan record, or null when the payload is not the `{ ref }` that lib/mail/connect writes. */
function orphanRef(payload: string | null): string | null {
  if (payload === null) return null;
  try {
    const ref = (JSON.parse(payload) as { ref?: unknown } | null)?.ref;
    return typeof ref === "string" && ref.length > 0 ? ref : null;
  } catch {
    return null;
  }
}

/** Closes the orphan record `orphan.id`; like that record, it carries the reference and nothing else. */
function writeOrphanDestroyedAudit(db: PrismaClient, orphan: { id: string; workspaceId: string; ref: string }) {
  return writeAuditLog(
    {
      workspaceId: orphan.workspaceId,
      userId: null,
      actor: MAIL_WORKER_ACTOR,
      actorType: ActorType.SYSTEM,
      actionType: ORPHAN_DESTROYED,
      targetType: "AuditLog",
      targetId: orphan.id,
      summary: "A sealed mail credential that no mailbox held was removed from the credential vault.",
      payload: { ref: orphan.ref },
    },
    { client: db },
  );
}

type OpenOrphan = { id: string; workspaceId: string; ref: string; createdAt: Date };

/**
 * The `mail_credential_orphaned` records not yet closed by a `mail_credential_orphan_destroyed` row with the same
 * reference in the same workspace, matched by the parsed reference, not by the payload text; oldest first.
 */
async function openOrphans(db: PrismaClient): Promise<OpenOrphan[]> {
  // AuditLog's indexes all lead with workspaceId, so the records are read one workspace at a time.
  const workspaces = await db.$queryRaw<Array<{ workspaceId: string }>>`SELECT DISTINCT workspaceId FROM AuditLog`;
  const open: OpenOrphan[] = [];
  for (const { workspaceId } of workspaces) {
    const rows = await db.$queryRaw<Array<{ id: string; actionType: string; payload: string | null; createdAt: Date }>>`
      SELECT id, actionType, payload, createdAt FROM AuditLog
      WHERE workspaceId = ${workspaceId} AND actionType IN (${ORPHANED}, ${ORPHAN_DESTROYED})
      ORDER BY createdAt, id`;
    const closed = new Set(rows.filter((row) => row.actionType === ORPHAN_DESTROYED).map((row) => orphanRef(row.payload)));
    for (const row of rows) {
      if (row.actionType !== ORPHANED) continue;
      const ref = orphanRef(row.payload);
      if (ref === null) {
        if (!reportedUnreadable.has(row.id)) {
          reportedUnreadable.add(row.id);
          console.info(JSON.stringify({ event: "mail_credential_orphan", auditId: row.id, code: "orphan_unreadable" }));
        }
      } else if (!closed.has(ref)) {
        closed.add(ref);
        open.push({ id: row.id, workspaceId, ref, createdAt: row.createdAt });
      }
    }
  }
  return open.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
}

/**
 * Destroys the credentials lib/mail/connect sealed for a row it then failed to write, which it records as
 * `mail_credential_orphaned` audit rows: the web process may only seal, never destroy, so removal is left to the
 * worker. Each record is closed by a `mail_credential_orphan_destroyed` row. Oldest first, at most MAIL_ORPHAN_BATCH
 * destroy attempts a pass.
 *
 * A reference some mailbox column still holds (a connect that reported a failure but had committed) is not an orphan:
 * that mailbox's own retire or purge destroys it, and the record is closed on a pass after that. Nothing writes a
 * reference into a mailbox after its orphan record exists, so the check cannot be overtaken. A vault that cannot delete
 * (a seal-only role) leaves the record open for the next pass. A vault whose reference is the ciphertext itself has
 * nothing outside the row to remove and its connects write no such records, so open records under it mean the web
 * process sealed with another vault: they are counted in one log line every pass and left for a worker given that
 * vault. Returns the number destroyed.
 */
export async function destroyOrphanedCredentials(deps: MailCleanupDeps): Promise<number> {
  const tables = mailTables();
  const open = await openOrphans(deps.db);
  if (!deps.vault.destroyRequired) {
    if (open.length > 0) console.info(JSON.stringify({ event: "mail_credential_orphan", code: "vault_unavailable", open: open.length }));
    return 0;
  }

  let destroyed = 0;
  let attempts = 0;
  for (const orphan of open) {
    if (attempts >= MAIL_ORPHAN_BATCH || deps.shouldStop?.()) break;
    const [{ holders }] = await deps.db.$queryRaw<Array<{ holders: bigint }>>`
      SELECT COUNT(*) AS holders FROM ${tables.Mailbox} WHERE credentialRef = ${orphan.ref} OR retiredCredentialRef = ${orphan.ref}`;
    if (Number(holders) > 0) continue;
    attempts += 1;
    // The record's id says which one is stuck; neither the reference nor the error text is logged. Either way the record
    // stays open and the next pass tries again, which for a credential already gone is a harmless second delete.
    try {
      await deps.vault.destroy(orphan.ref);
    } catch {
      console.info(JSON.stringify({ event: "mail_credential_orphan", auditId: orphan.id, code: "vault_unavailable" }));
      continue;
    }
    try {
      await writeOrphanDestroyedAudit(deps.db, orphan);
    } catch {
      // As in the purge and the retired sweep: one orphan's failure does not hold back the rest of the pass.
      console.info(JSON.stringify({ event: "mail_credential_orphan", auditId: orphan.id, code: "record_failed" }));
      continue;
    }
    destroyed += 1;
  }
  return destroyed;
}

/** The row carries the mailbox id as its target and three counts: no address, no owner, no reference. */
function writePurgeAudit(client: Prisma.TransactionClient, mailbox: { id: string; workspaceId: string }, removed: Removed) {
  const action: MailWorkerAuditAction = "MAILBOX_PURGED";
  return writeAuditLog(
    {
      workspaceId: mailbox.workspaceId,
      userId: null,
      actor: MAIL_WORKER_ACTOR,
      actorType: ActorType.SYSTEM,
      actionType: action,
      targetType: "Mailbox",
      targetId: mailbox.id,
      summary: "A disconnected mailbox was erased: its credential and all of its stored mail were removed.",
      payload: { messages: removed.messages, bodies: removed.bodies, attachments: removed.attachments },
    },
    { client },
  );
}

async function purgeMailbox(
  deps: MailCleanupDeps,
  tables: MailTables,
  mailbox: { id: string; workspaceId: string },
  token: string,
): Promise<boolean> {
  const { db } = deps;
  const credentials = await readCredentials(db, tables, mailbox.id);
  if (!credentials) return false;

  // Each column is cleared only once its vault entry is gone. The current credential goes through the retired column
  // so that both follow one rule for when an entry may be destroyed; a failure leaves it there for the next run.
  if (credentials.retiredCredentialRef !== null) await retireCredential(deps, mailbox.id, token, credentials.retiredCredentialRef);
  if (credentials.credentialRef !== null) {
    const moved = await db.$executeRaw`
      UPDATE ${tables.Mailbox} SET retiredCredentialRef = credentialRef, credentialRef = NULL, updatedAt = ${deps.now()}
      WHERE id = ${mailbox.id} AND leaseToken = ${token} AND credentialRef = ${credentials.credentialRef} AND retiredCredentialRef IS NULL`;
    if (moved === 1) await retireCredential(deps, mailbox.id, token, credentials.credentialRef);
  }

  // Mail is removed whether or not the credentials could be.
  const removed: Removed = { messages: 0, bodies: 0, attachments: 0 };
  for (;;) {
    const batch = await db.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM ${tables.MailMessage} WHERE mailboxId = ${mailbox.id} LIMIT ${MAIL_PURGE_BATCH}`;
    if (batch.length === 0) break;
    const step = await deleteMessages(db, batch.map((row) => row.id));
    removed.messages += step.messages;
    removed.bodies += step.bodies;
    removed.attachments += step.attachments;
  }
  await db.$executeRaw`DELETE FROM ${tables.MailboxFolderState} WHERE mailboxId = ${mailbox.id}`;
  await db.$executeRaw`DELETE FROM ${tables.MailboxAccess} WHERE mailboxId = ${mailbox.id}`;

  return db.$transaction(async (tx) => {
    const rows = await tx.$executeRaw`
      DELETE FROM ${tables.Mailbox}
      WHERE id = ${mailbox.id} AND leaseToken = ${token} AND status = 'DISCONNECTING'
        AND credentialRef IS NULL AND retiredCredentialRef IS NULL`;
    if (rows !== 1) return false;
    await writePurgeAudit(tx, mailbox, removed);
    return true;
  });
}

/**
 * Erases every disconnecting mailbox whose lease is free: its credentials, its mail, its folder watermarks and access
 * list, then the row itself. `pending` and `oldestPendingSeconds` describe what is still waiting afterwards, for the
 * 24-hour erase deadline.
 */
export async function purgeDisconnectingMailboxes(
  deps: MailCleanupDeps,
): Promise<{ purged: number; pending: number; oldestPendingSeconds: number | null }> {
  const tables = mailTables();
  const candidates = await deps.db.$queryRaw<Array<{ id: string; workspaceId: string }>>`
    SELECT id, workspaceId FROM ${tables.Mailbox} WHERE status = 'DISCONNECTING' ORDER BY disconnectRequestedAt, id`;
  let purged = 0;
  for (const mailbox of candidates) {
    if (deps.shouldStop?.()) break;
    try {
      if (await underLease(deps, mailbox.id, (token) => purgeMailbox(deps, tables, mailbox, token))) purged += 1;
    } catch {
      // One mailbox's failure must not hold back the others' 24-hour deadline. It keeps its row and is tried again on
      // the next pass; the error text may name the database or the vault and is not logged.
      console.info(JSON.stringify({ event: "mail_purge_mailbox", mailboxId: mailbox.id, code: "purge_failed" }));
    }
    await deps.afterMailbox?.();
  }
  const [{ pending, oldest }] = await deps.db.$queryRaw<Array<{ pending: bigint; oldest: Date | null }>>`
    SELECT COUNT(*) AS pending, MIN(disconnectRequestedAt) AS oldest FROM ${tables.Mailbox} WHERE status = 'DISCONNECTING'`;
  return {
    purged,
    pending: Number(pending),
    oldestPendingSeconds: oldest === null ? null : Math.floor((deps.now().getTime() - oldest.getTime()) / 1000),
  };
}
