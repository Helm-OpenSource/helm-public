import { ActorType, Prisma, type PrismaClient } from "@prisma/client";

import { writeAuditLog } from "@/lib/audit";

import type { MailCredentialVault } from "./credential-vault";
import { deleteMessages } from "./retention";
import {
  MAIL_WORKER_ACTOR,
  claimMailboxLease,
  releaseMailboxLease,
  retireCredential,
  type MailWorkerAuditAction,
} from "./sync";

/**
 * Erasing what a disconnect leaves behind, and retired credentials no sync pass will reach. Run by the mail worker
 * under the worker identity, whether member mail is switched on or not.
 *
 * Each mailbox is worked on under the same lease as a sync pass (lib/mail/sync), so a pass still running is waited
 * for, and every write to the Mailbox row is bound to this run's lease token: once another holder takes over, this
 * run changes nothing more there. Deleting a disconnecting mailbox's mail needs no such guard, since nothing adds to it
 * any more and deleting twice is harmless. The Mailbox row goes last, together with its audit row, and only once both
 * credential columns are empty; until then it is what brings the mailbox back to the next run.
 */

export const MAIL_PURGE_BATCH = 500;

type Deps = { db: PrismaClient; vault: MailCredentialVault; now: Date; workerId: string };
type Removed = { messages: number; bodies: number; attachments: number };

/** Runs `work` under the mailbox's lease; null when someone else holds it. */
async function underLease<T>(deps: Deps, mailboxId: string, work: (token: string) => Promise<T>): Promise<T | null> {
  const token = await claimMailboxLease(deps.db, { mailboxId, workerId: deps.workerId, now: deps.now });
  if (token === null) return null;
  try {
    return await work(token);
  } finally {
    await releaseMailboxLease(deps.db, { mailboxId, leaseToken: token, now: deps.now });
  }
}

async function readCredentials(db: PrismaClient, mailboxId: string) {
  const [row] = await db.$queryRaw<Array<{ status: string; credentialRef: string | null; retiredCredentialRef: string | null }>>`
    SELECT status, credentialRef, retiredCredentialRef FROM Mailbox WHERE id = ${mailboxId}`;
  return row ?? null;
}

/**
 * The retired credentials of mailboxes no sync pass visits: a pass runs only while a mailbox is PENDING_VERIFY or
 * ACTIVE and retires the replaced credential itself (lib/mail/sync runPass). In practice this is a reconnect whose
 * new password failed at once (AUTH_FAILED), which keeps the member from trying again until the old one is gone.
 * Uses the sync's own rule for when a reference may be destroyed. Returns the number of columns cleared.
 */
export async function destroyRetiredCredentials(deps: Deps): Promise<number> {
  const candidates = await deps.db.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM Mailbox WHERE retiredCredentialRef IS NOT NULL AND status NOT IN ('PENDING_VERIFY', 'ACTIVE')`;
  const retireDeps = { db: deps.db, vault: deps.vault, now: () => deps.now };
  let cleared = 0;
  for (const { id } of candidates) {
    // Read again under the lease: another worker may have cleared the column since, and the member reconnected, which
    // makes the mailbox (and its newly retired credential) the sync pass's again.
    const done = await underLease(deps, id, async (token) => {
      const row = await readCredentials(deps.db, id);
      if (!row || row.retiredCredentialRef === null || row.status === "PENDING_VERIFY" || row.status === "ACTIVE") return false;
      return retireCredential(retireDeps, id, token, row.retiredCredentialRef);
    });
    if (done) cleared += 1;
  }
  return cleared;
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

async function purgeMailbox(deps: Deps, mailbox: { id: string; workspaceId: string }, token: string): Promise<boolean> {
  const { db, now } = deps;
  const credentials = await readCredentials(db, mailbox.id);
  if (!credentials) return false;

  // Each column is cleared only once its vault entry is gone. The current credential goes through the retired column
  // so that both follow one rule for when an entry may be destroyed; a failure leaves it there for the next run.
  const retireDeps = { db, vault: deps.vault, now: () => now };
  if (credentials.retiredCredentialRef !== null) await retireCredential(retireDeps, mailbox.id, token, credentials.retiredCredentialRef);
  if (credentials.credentialRef !== null) {
    const moved = await db.$executeRaw`
      UPDATE Mailbox SET retiredCredentialRef = credentialRef, credentialRef = NULL, updatedAt = ${now}
      WHERE id = ${mailbox.id} AND leaseToken = ${token} AND credentialRef = ${credentials.credentialRef} AND retiredCredentialRef IS NULL`;
    if (moved === 1) await retireCredential(retireDeps, mailbox.id, token, credentials.credentialRef);
  }

  // Mail is removed whether or not the credentials could be.
  const removed: Removed = { messages: 0, bodies: 0, attachments: 0 };
  for (;;) {
    const batch = await db.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM MailMessage WHERE mailboxId = ${mailbox.id} LIMIT ${MAIL_PURGE_BATCH}`;
    if (batch.length === 0) break;
    const step = await deleteMessages(db, batch.map((row) => row.id));
    removed.messages += step.messages;
    removed.bodies += step.bodies;
    removed.attachments += step.attachments;
  }
  await db.$executeRaw`DELETE FROM MailboxFolderState WHERE mailboxId = ${mailbox.id}`;
  await db.$executeRaw`DELETE FROM MailboxAccess WHERE mailboxId = ${mailbox.id}`;

  return db.$transaction(async (tx) => {
    const rows = await tx.$executeRaw`
      DELETE FROM Mailbox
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
export async function purgeDisconnectingMailboxes(deps: Deps): Promise<{ purged: number; pending: number; oldestPendingSeconds: number | null }> {
  const candidates = await deps.db.$queryRaw<Array<{ id: string; workspaceId: string }>>`
    SELECT id, workspaceId FROM Mailbox WHERE status = 'DISCONNECTING' ORDER BY disconnectRequestedAt, id`;
  let purged = 0;
  for (const mailbox of candidates) {
    try {
      if (await underLease(deps, mailbox.id, (token) => purgeMailbox(deps, mailbox, token))) purged += 1;
    } catch {
      // One mailbox's failure must not hold back the others' 24-hour deadline. It keeps its row and is tried again on
      // the next pass; the error text may name the database or the vault and is not logged.
      console.info(JSON.stringify({ event: "mail_purge_mailbox", mailboxId: mailbox.id, code: "purge_failed" }));
    }
  }
  const [{ pending, oldest }] = await deps.db.$queryRaw<Array<{ pending: bigint; oldest: Date | null }>>`
    SELECT COUNT(*) AS pending, MIN(disconnectRequestedAt) AS oldest FROM Mailbox WHERE status = 'DISCONNECTING'`;
  return {
    purged,
    pending: Number(pending),
    oldestPendingSeconds: oldest === null ? null : Math.floor((deps.now.getTime() - oldest.getTime()) / 1000),
  };
}
