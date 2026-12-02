import { ActorType, type Prisma, type PrismaClient } from "@prisma/client";

import { writeAuditLog } from "@/lib/audit";
import { isMemberMailEnabledForUser } from "@/lib/feature-flags";

import { MailConfigError, readMailConfig } from "./config";
import { MAIL_CONSENT_VERSION } from "./consent";
import { getMailCredentialVault } from "./credential-vault";
import type { MailViewer } from "./types";

/**
 * A member connecting, reconnecting, confirming consent for and disconnecting their own personal mailbox, plus the
 * disconnect that follows a member leaving the workspace. Runs in the web process under the web identity, which may
 * insert and update Mailbox, insert MailboxAccess and AuditLog, and nothing else here.
 *
 * The web process only ever seals a credential. It never destroys one (R-H1): a reference sealed for a row that was
 * then not written is recorded as a `mail_credential_orphaned` audit row for the worker to destroy, and a disconnect
 * only marks the mailbox; the worker removes the credential and every row. Any exception from the vault is
 * `vault_unavailable` (R-M2). Credential columns are written but never selected.
 */

export type MailConnectErrorCode =
  | "feature_disabled"
  | "address_invalid"
  | "domain_not_allowed"
  | "password_shape_invalid"
  | "already_connected"
  | "address_unavailable"
  | "disconnect_in_progress"
  | "reconnect_pending"
  | "vault_unavailable"
  | "config_invalid";

const SOURCE_PAGE = "/settings/mailbox";
const PERSONAL = "PERSONAL";
// Mailbox.address is VARCHAR(191).
const MAX_ADDRESS_LENGTH = 191;
const ADDRESS_SHAPE = /^[^\s@]+@[^\s@]+$/u;

type MailAuditAction =
  | "MAILBOX_CONNECT_REQUESTED"
  | "MAILBOX_RECONNECT_REQUESTED"
  | "MAILBOX_DISCONNECT_REQUESTED"
  | "MAILBOX_CONSENT_RECONFIRMED";

const AUDIT_SUMMARY: Record<MailAuditAction, string> = {
  MAILBOX_CONNECT_REQUESTED: "A member asked to connect their personal mailbox.",
  MAILBOX_RECONNECT_REQUESTED: "A member replaced the app password of their personal mailbox.",
  MAILBOX_DISCONNECT_REQUESTED: "A member asked to disconnect their personal mailbox.",
  MAILBOX_CONSENT_RECONFIRMED: "A member confirmed the current mail consent text.",
};

/** Audit rows carry no address and no credential: a fixed sentence and, at most, the consent version and the kind. */
function writeMailAudit(
  client: Prisma.TransactionClient,
  input: { viewer: MailViewer; actorName: string; action: MailAuditAction; mailboxId: string; consentVersion?: string },
) {
  return writeAuditLog(
    {
      workspaceId: input.viewer.workspaceId,
      userId: input.viewer.userId,
      actor: input.actorName,
      actorType: ActorType.USER,
      actionType: input.action,
      targetType: "Mailbox",
      targetId: input.mailboxId,
      summary: AUDIT_SUMMARY[input.action],
      payload: input.consentVersion === undefined ? { kind: PERSONAL } : { consentVersion: input.consentVersion, kind: PERSONAL },
      sourcePage: SOURCE_PAGE,
    },
    { client },
  );
}

/** R-H1: hands a sealed reference that no row holds to the worker, which destroys it. The payload is the ref only. */
function recordOrphanedCredential(db: PrismaClient, input: { viewer: MailViewer; actorName: string; ref: string; mailboxId: string | null }) {
  return writeAuditLog(
    {
      workspaceId: input.viewer.workspaceId,
      userId: input.viewer.userId,
      actor: input.actorName,
      actorType: ActorType.USER,
      actionType: "mail_credential_orphaned",
      targetType: "Mailbox",
      targetId: input.mailboxId ?? "none",
      summary: "A sealed mail credential is held by no mailbox and awaits removal.",
      payload: { ref: input.ref },
      sourcePage: SOURCE_PAGE,
    },
    { client: db },
  );
}

type OwnMailbox = { id: string; address: string; status: string; hasRetiredCredential: boolean };

async function findOwnMailbox(db: PrismaClient, viewer: MailViewer): Promise<OwnMailbox | null> {
  const [row] = await db.$queryRaw<Array<{ id: string; address: string; status: string; hasRetiredCredential: number | bigint }>>`
    SELECT id, address, status, (retiredCredentialRef IS NOT NULL) AS hasRetiredCredential
    FROM Mailbox
    WHERE workspaceId = ${viewer.workspaceId} AND ownerUserId = ${viewer.userId} AND kind = ${PERSONAL}`;
  return row ? { ...row, hasRetiredCredential: Number(row.hasRetiredCredential) !== 0 } : null;
}

async function isAddressTaken(db: PrismaClient, viewer: MailViewer, address: string): Promise<boolean> {
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM Mailbox WHERE workspaceId = ${viewer.workspaceId} AND address = ${address}`;
  return rows.length > 0;
}

/**
 * What the viewer's current rows allow for this address: a refusal, a reconnect of their existing mailbox, or (null)
 * a new mailbox. Used before sealing and again after a write lost a race, so the reply reflects the winner.
 */
async function classify(
  db: PrismaClient,
  viewer: MailViewer,
  address: string,
): Promise<{ refuse: MailConnectErrorCode } | { reconnect: string } | null> {
  const own = await findOwnMailbox(db, viewer);
  if (own) {
    if (own.status === "DISCONNECTING") return { refuse: "disconnect_in_progress" };
    // A different address, or a mailbox that works, is a second mailbox: one personal mailbox per member.
    if (own.status === "ACTIVE" || own.address !== address) return { refuse: "already_connected" };
    if (own.hasRetiredCredential) return { refuse: "reconnect_pending" };
    return { reconnect: own.id };
  }
  return (await isAddressTaken(db, viewer, address)) ? { refuse: "address_unavailable" } : null;
}

async function seal(secret: string): Promise<string | null> {
  try {
    return await getMailCredentialVault().seal(secret);
  } catch {
    // R-M2: whatever the implementation threw, the vault is unavailable; its error text is not surfaced.
    return null;
  }
}

export async function connectPersonalMailbox(
  db: PrismaClient,
  input: { viewer: MailViewer; actorName: string; address: string; appPassword: string; consentVersion: string; now?: Date },
): Promise<{ ok: true; mailboxId: string } | { ok: false; code: MailConnectErrorCode }> {
  const { viewer, actorName, consentVersion } = input;
  const now = input.now ?? new Date();
  if (!isMemberMailEnabledForUser(viewer.userId)) return { ok: false, code: "feature_disabled" };
  let allowedDomains: readonly string[];
  try {
    ({ allowedDomains } = readMailConfig());
  } catch (error) {
    if (error instanceof MailConfigError) return { ok: false, code: "config_invalid" };
    throw error;
  }

  const address = input.address.trim().toLowerCase();
  if (address.length > MAX_ADDRESS_LENGTH || !ADDRESS_SHAPE.test(address)) return { ok: false, code: "address_invalid" };
  if (!allowedDomains.includes(address.slice(address.indexOf("@") + 1))) return { ok: false, code: "domain_not_allowed" };
  // Pasting often adds a space or line break at either end; whitespace inside is never part of an app password.
  const appPassword = input.appPassword.trim();
  if (appPassword.length === 0 || /\s/u.test(appPassword)) return { ok: false, code: "password_shape_invalid" };

  const plan = await classify(db, viewer, address);
  if (plan && "refuse" in plan) return { ok: false, code: plan.refuse };

  const ref = await seal(appPassword);
  if (ref === null) return { ok: false, code: "vault_unavailable" };

  if (plan) {
    const mailboxId = plan.reconnect;
    // One statement carries the pre-state. MySQL assigns left to right, so the old reference is retired before the
    // new one replaces it. A cleared lastSyncAttemptAt makes the worker verify the new password on its next pass.
    const updated = await db.$transaction(async (tx) => {
      const rows = await tx.$executeRaw`
        UPDATE Mailbox
        SET retiredCredentialRef = credentialRef, credentialRef = ${ref}, status = 'PENDING_VERIFY',
            authFailureCount = 0, lastSyncErrorCode = NULL, lastSyncAttemptAt = NULL,
            consentVersion = ${consentVersion}, consentAt = ${now}, consentByUserId = ${viewer.userId}, updatedAt = ${now}
        WHERE id = ${mailboxId} AND workspaceId = ${viewer.workspaceId} AND ownerUserId = ${viewer.userId}
          AND kind = ${PERSONAL} AND address = ${address}
          AND status IN ('AUTH_FAILED', 'PENDING_VERIFY') AND retiredCredentialRef IS NULL`;
      if (rows !== 1) return false;
      await writeMailAudit(tx, { viewer, actorName, action: "MAILBOX_RECONNECT_REQUESTED", mailboxId, consentVersion });
      return true;
    }).catch(async (error: unknown) => {
      await recordOrphanedCredential(db, { viewer, actorName, ref, mailboxId });
      throw error;
    });
    if (updated) return { ok: true, mailboxId };
    await recordOrphanedCredential(db, { viewer, actorName, ref, mailboxId });
    const current = await classify(db, viewer, address);
    return { ok: false, code: current && "refuse" in current ? current.refuse : "reconnect_pending" };
  }

  try {
    const mailboxId = await db.$transaction(async (tx) => {
      const { id } = await tx.mailbox.create({
        data: {
          workspaceId: viewer.workspaceId,
          kind: PERSONAL,
          address,
          ownerUserId: viewer.userId,
          status: "PENDING_VERIFY",
          credentialRef: ref,
          consentVersion,
          consentAt: now,
          consentByUserId: viewer.userId,
        },
        select: { id: true },
      });
      await tx.mailboxAccess.create({
        data: { mailboxId: id, userId: viewer.userId, canRead: true, canSend: true, grantedByUserId: viewer.userId },
        select: { id: true },
      });
      await writeMailAudit(tx, { viewer, actorName, action: "MAILBOX_CONNECT_REQUESTED", mailboxId: id, consentVersion });
      return id;
    });
    return { ok: true, mailboxId };
  } catch (error) {
    await recordOrphanedCredential(db, { viewer, actorName, ref, mailboxId: null });
    // A concurrent connect took the address or gave the member a mailbox first (a double submit included): answer
    // as if it had come first. With no such row the failure is not a race, and it is not ours to hide.
    const after = await classify(db, viewer, address);
    if (after === null) throw error;
    return { ok: false, code: "refuse" in after ? after.refuse : "already_connected" };
  }
}

export async function requestMailboxDisconnect(
  db: PrismaClient,
  input: { viewer: MailViewer; actorName: string; mailboxId: string; now?: Date },
): Promise<{ ok: true } | { ok: false; code: "not_found" }> {
  const { viewer, actorName, mailboxId } = input;
  const now = input.now ?? new Date();
  // Not gated by the feature switch (R-H3): a member can always stop their mailbox. DISCONNECTING is unreadable
  // through lib/mail/access at once; the worker stops syncing it and erases it.
  const changed = await db.$transaction(async (tx) => {
    const rows = await tx.$executeRaw`
      UPDATE Mailbox SET status = 'DISCONNECTING', disconnectRequestedAt = ${now}, updatedAt = ${now}
      WHERE id = ${mailboxId} AND workspaceId = ${viewer.workspaceId} AND ownerUserId = ${viewer.userId}
        AND kind = ${PERSONAL} AND status <> 'DISCONNECTING'`;
    if (rows !== 1) return false;
    await writeMailAudit(tx, { viewer, actorName, action: "MAILBOX_DISCONNECT_REQUESTED", mailboxId });
    return true;
  });
  if (changed) return { ok: true };
  // Nothing changed: either it is already being disconnected (a repeat is success) or it is not the viewer's.
  const own = await findOwnMailbox(db, viewer);
  return own?.id === mailboxId ? { ok: true } : { ok: false, code: "not_found" };
}

export async function reconfirmMailConsent(
  db: PrismaClient,
  input: { viewer: MailViewer; actorName: string; consentVersion: string; now?: Date },
): Promise<{ ok: boolean }> {
  const { viewer, actorName, consentVersion } = input;
  const now = input.now ?? new Date();
  if (consentVersion !== MAIL_CONSENT_VERSION) return { ok: false };
  const own = await findOwnMailbox(db, viewer);
  if (!own || own.status === "DISCONNECTING") return { ok: false };
  const changed = await db.$transaction(async (tx) => {
    const rows = await tx.$executeRaw`
      UPDATE Mailbox SET consentVersion = ${consentVersion}, consentAt = ${now}, consentByUserId = ${viewer.userId}, updatedAt = ${now}
      WHERE id = ${own.id} AND ownerUserId = ${viewer.userId} AND status <> 'DISCONNECTING' AND consentVersion <> ${consentVersion}`;
    if (rows !== 1) return false;
    await writeMailAudit(tx, { viewer, actorName, action: "MAILBOX_CONSENT_RECONFIRMED", mailboxId: own.id, consentVersion });
    return true;
  });
  if (changed) return { ok: true };
  // Already on this version is success; a disconnect that started meanwhile is not.
  const after = await db.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM Mailbox WHERE id = ${own.id} AND status <> 'DISCONNECTING' AND consentVersion = ${consentVersion}`;
  return { ok: after.length === 1 };
}

/** The viewer's own personal mailbox in any state, DISCONNECTING included, for the settings page. */
export async function getMyMailboxConnection(
  db: PrismaClient,
  viewer: MailViewer,
): Promise<{
  id: string;
  address: string;
  status: string;
  consentVersion: string;
  lastSyncAt: Date | null;
  lastSyncErrorCode: string | null;
  disconnectRequestedAt: Date | null;
} | null> {
  const [row] = await db.$queryRaw<Array<{
    id: string; address: string; status: string; consentVersion: string; lastSyncAt: Date | null;
    lastSyncErrorCode: string | null; disconnectRequestedAt: Date | null;
  }>>`
    SELECT id, address, status, consentVersion, lastSyncAt, lastSyncErrorCode, disconnectRequestedAt
    FROM Mailbox
    WHERE workspaceId = ${viewer.workspaceId} AND ownerUserId = ${viewer.userId} AND kind = ${PERSONAL}`;
  return row ?? null;
}

/**
 * A member leaving ACTIVE: their personal mailbox in this workspace is put into disconnect inside the caller's
 * transaction, exactly as if they had disconnected it. Returns the number of mailboxes changed.
 */
export async function disconnectMailboxesForDepartedMember(
  tx: Prisma.TransactionClient,
  input: { workspaceId: string; userId: string; now: Date },
): Promise<number> {
  return tx.$executeRaw`
    UPDATE Mailbox SET status = 'DISCONNECTING', disconnectRequestedAt = ${input.now}, updatedAt = ${input.now}
    WHERE workspaceId = ${input.workspaceId} AND ownerUserId = ${input.userId} AND kind = ${PERSONAL}
      AND status <> 'DISCONNECTING'`;
}
