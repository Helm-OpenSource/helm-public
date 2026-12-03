import { randomUUID } from "node:crypto";

import { ActorType, Prisma, type PrismaClient } from "@prisma/client";

import { writeAuditLog } from "@/lib/audit";
import { isMemberMailEnabledForUser } from "@/lib/feature-flags";

import { MailConfigError, readMailConfig, readMailDatabaseName } from "./config";
import { MAIL_CONSENT_VERSION } from "./consent";
import { getMailCredentialVault, type MailCredentialVault } from "./credential-vault";
import { mailTables, type MailTables } from "./tables";
import type { MailViewer } from "./types";

/**
 * A member connecting, reconnecting, confirming consent for and disconnecting their own personal mailbox, plus the
 * disconnect that follows a member leaving the workspace. Runs in the web process under the web identity, which may
 * insert and update the Mailbox table, insert MailboxAccess and AuditLog rows, and nothing else here.
 *
 * The web process only ever seals a credential and never destroys one: a deployment may give it write-only access to
 * the vault.
 * When the vault keeps credentials outside the row (`destroyRequired`), a reference sealed for a row that was then not
 * written is recorded as a `mail_credential_orphaned` audit row for the mail worker to destroy. A disconnect only marks
 * the mailbox; the worker removes the credential and every row. Whatever a vault implementation throws is reported as
 * `vault_unavailable`, since implementations live outside Core and need not share its error class. Credential columns
 * are written but never selected.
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
  | "config_invalid"
  | "consent_outdated";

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

/**
 * Hands a sealed reference that no row holds to the mail worker, which destroys it; the payload is the reference only.
 * Skipped for a vault whose reference is the ciphertext itself: once the row was not written, the secret exists only
 * in memory, and recording the reference would copy the ciphertext into the audit trail.
 */
async function recordOrphanedCredential(
  db: PrismaClient,
  vault: MailCredentialVault,
  input: { viewer: MailViewer; actorName: string; ref: string; mailboxId: string | null },
) {
  if (!vault.destroyRequired) return;
  await writeAuditLog(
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

async function findOwnMailbox(db: PrismaClient, tables: MailTables, viewer: MailViewer): Promise<OwnMailbox | null> {
  const [row] = await db.$queryRaw<Array<{ id: string; address: string; status: string; hasRetiredCredential: number | bigint }>>`
    SELECT id, address, status, (retiredCredentialRef IS NOT NULL) AS hasRetiredCredential
    FROM ${tables.Mailbox}
    WHERE workspaceId = ${viewer.workspaceId} AND ownerUserId = ${viewer.userId} AND kind = ${PERSONAL}`;
  return row ? { ...row, hasRetiredCredential: Number(row.hasRetiredCredential) !== 0 } : null;
}

async function isAddressTaken(db: PrismaClient, tables: MailTables, viewer: MailViewer, address: string): Promise<boolean> {
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM ${tables.Mailbox} WHERE workspaceId = ${viewer.workspaceId} AND address = ${address}`;
  return rows.length > 0;
}

/**
 * What the viewer's current rows allow for this address: a refusal, a reconnect of their existing mailbox, or (null)
 * a new mailbox. Used before sealing and again after a write lost a race, so the reply reflects the winner.
 */
async function classify(
  db: PrismaClient,
  tables: MailTables,
  viewer: MailViewer,
  address: string,
): Promise<{ refuse: MailConnectErrorCode } | { reconnect: string } | null> {
  const own = await findOwnMailbox(db, tables, viewer);
  if (own) {
    if (own.status === "DISCONNECTING") return { refuse: "disconnect_in_progress" };
    // A different address, or a mailbox that works, is a second mailbox: one personal mailbox per member.
    if (own.status === "ACTIVE" || own.address !== address) return { refuse: "already_connected" };
    if (own.hasRetiredCredential) return { refuse: "reconnect_pending" };
    return { reconnect: own.id };
  }
  return (await isAddressTaken(db, tables, viewer, address)) ? { refuse: "address_unavailable" } : null;
}

async function seal(vault: MailCredentialVault, secret: string): Promise<string | null> {
  try {
    return await vault.seal(secret);
  } catch {
    // Whatever the implementation threw, the vault is unavailable; its error text may describe the secret store and
    // is not surfaced.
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
  // The consent recorded with the mailbox must be the text the deployment shows now; a stale page agreed to another.
  if (consentVersion !== MAIL_CONSENT_VERSION) return { ok: false, code: "consent_outdated" };
  let allowedDomains: readonly string[];
  let tables: MailTables;
  try {
    ({ allowedDomains } = readMailConfig());
    // Before anything is sealed: without the mail database there is nowhere to write, and nothing may be left behind.
    tables = mailTables();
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

  const plan = await classify(db, tables, viewer, address);
  if (plan && "refuse" in plan) return { ok: false, code: plan.refuse };

  const vault = getMailCredentialVault();
  const ref = await seal(vault, appPassword);
  if (ref === null) return { ok: false, code: "vault_unavailable" };

  if (plan) {
    const mailboxId = plan.reconnect;
    // One statement carries the pre-state. MySQL assigns left to right, so the old reference is retired before the
    // new one replaces it. A cleared lastSyncAttemptAt makes the worker verify the new password on its next pass.
    const updated = await db.$transaction(async (tx) => {
      const rows = await tx.$executeRaw`
        UPDATE ${tables.Mailbox}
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
      await recordOrphanedCredential(db, vault, { viewer, actorName, ref, mailboxId });
      throw error;
    });
    if (updated) return { ok: true, mailboxId };
    await recordOrphanedCredential(db, vault, { viewer, actorName, ref, mailboxId });
    const current = await classify(db, tables, viewer, address);
    return { ok: false, code: current && "refuse" in current ? current.refuse : "reconnect_pending" };
  }

  try {
    const mailboxId = await db.$transaction(async (tx) => {
      // Ids are drawn here, as the Prisma client did for these models; the timestamps are this request's clock, sent as
      // UTC values, never the column defaults (CURRENT_TIMESTAMP follows the session time zone).
      const id = randomUUID();
      await tx.$executeRaw`
        INSERT INTO ${tables.Mailbox} (id, workspaceId, kind, address, ownerUserId, status, credentialRef, consentVersion,
          consentAt, consentByUserId, createdAt, updatedAt)
        VALUES (${id}, ${viewer.workspaceId}, ${PERSONAL}, ${address}, ${viewer.userId}, 'PENDING_VERIFY', ${ref}, ${consentVersion},
          ${now}, ${viewer.userId}, ${now}, ${now})`;
      await tx.$executeRaw`
        INSERT INTO ${tables.MailboxAccess} (id, mailboxId, userId, canRead, canSend, grantedByUserId, createdAt)
        VALUES (${randomUUID()}, ${id}, ${viewer.userId}, true, true, ${viewer.userId}, ${now})`;
      await writeMailAudit(tx, { viewer, actorName, action: "MAILBOX_CONNECT_REQUESTED", mailboxId: id, consentVersion });
      return id;
    });
    return { ok: true, mailboxId };
  } catch (error) {
    await recordOrphanedCredential(db, vault, { viewer, actorName, ref, mailboxId: null });
    // A concurrent connect took the address or gave the member a mailbox first (a double submit included): answer
    // as if it had come first. With no such row the failure is not a race, and it is not ours to hide.
    const after = await classify(db, tables, viewer, address);
    if (after === null) throw error;
    return { ok: false, code: "refuse" in after ? after.refuse : "already_connected" };
  }
}

export async function requestMailboxDisconnect(
  db: PrismaClient,
  input: { viewer: MailViewer; actorName: string; mailboxId: string; now?: Date },
): Promise<{ ok: true } | { ok: false; code: "not_found" }> {
  const tables = mailTables();
  const { viewer, actorName, mailboxId } = input;
  const now = input.now ?? new Date();
  // Not gated by the feature switch: switching it off stops new connections and syncing, never a member's way out,
  // and a disconnected mailbox is erased whether it is on or off. DISCONNECTING is unreadable through lib/mail/access
  // at once; the worker stops syncing it and erases it.
  const changed = await db.$transaction(async (tx) => {
    const rows = await tx.$executeRaw`
      UPDATE ${tables.Mailbox} SET status = 'DISCONNECTING', disconnectRequestedAt = ${now}, updatedAt = ${now}
      WHERE id = ${mailboxId} AND workspaceId = ${viewer.workspaceId} AND ownerUserId = ${viewer.userId}
        AND kind = ${PERSONAL} AND status <> 'DISCONNECTING'`;
    if (rows !== 1) return false;
    await writeMailAudit(tx, { viewer, actorName, action: "MAILBOX_DISCONNECT_REQUESTED", mailboxId });
    return true;
  });
  if (changed) return { ok: true };
  // Nothing changed: either it is already being disconnected (a repeat is success) or it is not the viewer's.
  const own = await findOwnMailbox(db, tables, viewer);
  return own?.id === mailboxId ? { ok: true } : { ok: false, code: "not_found" };
}

export async function reconfirmMailConsent(
  db: PrismaClient,
  input: { viewer: MailViewer; actorName: string; consentVersion: string; now?: Date },
): Promise<{ ok: boolean }> {
  const tables = mailTables();
  const { viewer, actorName, consentVersion } = input;
  const now = input.now ?? new Date();
  if (consentVersion !== MAIL_CONSENT_VERSION) return { ok: false };
  const own = await findOwnMailbox(db, tables, viewer);
  if (!own || own.status === "DISCONNECTING") return { ok: false };
  const changed = await db.$transaction(async (tx) => {
    const rows = await tx.$executeRaw`
      UPDATE ${tables.Mailbox} SET consentVersion = ${consentVersion}, consentAt = ${now}, consentByUserId = ${viewer.userId}, updatedAt = ${now}
      WHERE id = ${own.id} AND ownerUserId = ${viewer.userId} AND status <> 'DISCONNECTING' AND consentVersion <> ${consentVersion}`;
    if (rows !== 1) return false;
    await writeMailAudit(tx, { viewer, actorName, action: "MAILBOX_CONSENT_RECONFIRMED", mailboxId: own.id, consentVersion });
    return true;
  });
  if (changed) return { ok: true };
  // Already on this version is success; a disconnect that started meanwhile is not.
  const after = await db.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM ${tables.Mailbox} WHERE id = ${own.id} AND status <> 'DISCONNECTING' AND consentVersion = ${consentVersion}`;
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
  const tables = mailTables();
  const [row] = await db.$queryRaw<Array<{
    id: string; address: string; status: string; consentVersion: string; lastSyncAt: Date | null;
    lastSyncErrorCode: string | null; disconnectRequestedAt: Date | null;
  }>>`
    SELECT id, address, status, consentVersion, lastSyncAt, lastSyncErrorCode, disconnectRequestedAt
    FROM ${tables.Mailbox}
    WHERE workspaceId = ${viewer.workspaceId} AND ownerUserId = ${viewer.userId} AND kind = ${PERSONAL}`;
  return row ?? null;
}

/**
 * MySQL errors that mean the web identity has no mailbox table to read: no grant on it, or a database that does not
 * exist (1142 for both, measured on 8.0 and 8.4), and a table that is not there under a grant that outlived it (1146).
 */
const NO_MAILBOX_TABLE = new Map([["1142", "mail_table_denied"], ["1146", "mail_table_missing"]]);

/**
 * Whether the settings page links to the member's mailbox page. A member the switch is open for always gets the link,
 * without a query. Anyone else gets it only while they still have a personal mailbox, so that it can be disconnected
 * after the switch is turned off or they leave the rollout list. A deployment that never enabled member mail may have
 * no mail database configured, or one the web identity holds no grant on, or none at all: then no mailbox can exist,
 * and the settings page must keep working as it did before the feature. Without the key nothing is queried.
 */
export async function hasMailboxSettingsEntry(db: PrismaClient, viewer: MailViewer): Promise<boolean> {
  if (isMemberMailEnabledForUser(viewer.userId)) return true;
  if (readMailDatabaseName() === null) return false;
  const tables = mailTables();
  try {
    const rows = await db.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM ${tables.Mailbox} WHERE workspaceId = ${viewer.workspaceId} AND ownerUserId = ${viewer.userId} AND kind = ${PERSONAL}`;
    return rows.length > 0;
  } catch (error) {
    // Prisma reports the MySQL errno of a failed raw statement as meta.code on P2010.
    const errno = error instanceof Prisma.PrismaClientKnownRequestError ? (error.meta as { code?: unknown } | undefined)?.code : undefined;
    const code = NO_MAILBOX_TABLE.get(String(errno));
    if (code === undefined) throw error;
    // The key is set, so a deployment meant something by it: leave a trace, by closed code and never the name.
    console.info(JSON.stringify({ event: "mail_settings_entry", code }));
    return false;
  }
}

/**
 * A member leaving ACTIVE: their personal mailbox in this workspace is put into disconnect inside the caller's
 * transaction, exactly as if they had disconnected it. Returns the number of mailboxes changed. Called only while the
 * feature is on; without the mail database key it throws MailConfigError, which rolls the caller's transaction back.
 */
export async function disconnectMailboxesForDepartedMember(
  tx: Prisma.TransactionClient,
  input: { workspaceId: string; userId: string; now: Date },
): Promise<number> {
  const tables = mailTables();
  return tx.$executeRaw`
    UPDATE ${tables.Mailbox} SET status = 'DISCONNECTING', disconnectRequestedAt = ${input.now}, updatedAt = ${input.now}
    WHERE workspaceId = ${input.workspaceId} AND ownerUserId = ${input.userId} AND kind = ${PERSONAL}
      AND status <> 'DISCONNECTING'`;
}
