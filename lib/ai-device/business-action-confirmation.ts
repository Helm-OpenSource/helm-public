import "server-only";

import { Prisma, type BusinessActionConfirmation } from "@prisma/client";
import { insertAuditLog } from "@/lib/audit";
import { AUTH_SESSION_PROVIDER_TYPES } from "@/lib/auth/provider-seam";
import { db } from "@/lib/db";
import { runWithWriteConflictRetry } from "@/lib/db/conflict-aware-write";
import { canonicalJson } from "@/lib/expert-capability/hashing";
import {
  SeatDeviceAuthError, devicePasswordProofMatches, verifyDeviceConfirmationPassword,
} from "@/lib/seat-device/store-authorize";
import { OPERATOR_CLI_CLIENT_TYPE } from "@/lib/member-mcp/client-types";
import { ACTION_APPROVED, BUSINESS_ACTION_RESOURCE, readBusinessActionConfig } from "./business-action-contract";
import { businessActionStandingColumns, readBusinessActionStanding } from "./business-action-device";
import { aiDeviceNow } from "./device-clock";
import { digestAiDeviceSecret } from "./device-contract";
import { sameGenerations } from "./grants";

const TX = { isolationLevel: Prisma.TransactionIsolationLevel.Serializable } as const;
const PENDING_MS = 10 * 60_000;
const PENDING_LIMIT = 5;
export const BUSINESS_ACTION_CONFIRMATION_SUMMARY_MAX_CHARS = 1024;

// An actor from the terminal route's in-transaction authentication, combined
// with the route's registered capability. The website uses its own session.
export type ConfirmationActor = {
  userId: string; workspaceId: string; connectionId: string; capability: string; route: string;
  externalScope?: string | null;
  grantId?: string;
  accessDigest?: string;
};
type WebsiteSession = { authSessionId: string; userId: string; workspaceId: string };

type WebsiteQualificationTicket = Readonly<{
  confirmationRef: string;
  authSessionId: string;
  userId: string;
  workspaceId: string;
  route: string;
  capability: string;
  reauth: boolean;
  matchesIntent: (intent: ConfirmationIntent) => boolean;
}>;

/** Server composition only. The surface and its transactional policy are supplied by the host. */
export type ConfirmationSurface = Readonly<{
  externalMemberSurface: string;
  websiteQualification?: (tx: Prisma.TransactionClient, ticket: WebsiteQualificationTicket) => Promise<boolean>;
}>;

const QC_DRAW_ROUTE = "call-qc.draw";
const QC_DRAW_SCOPE = "ops.call-qc.draw";
export const SEAT_ROSTER_CONFIRMATION_TARGET = Object.freeze({
  route: "seat-roster.change",
  capability: "ops.seat-roster.change",
});

export const PORTAL_BLOCKLIST_CONFIRMATION_TARGET = Object.freeze({
  route: "portal_blocklist.manage",
  capability: "portal.service-account-blocklist.manage",
});

const internalSurface = Symbol("internal-confirmation-family");
type InternalFamily = "call_quality_draw" | "seat_roster" | "portal_blocklist";
type WebsiteIntentQualification = (
  tx: Prisma.TransactionClient, ticket: Omit<WebsiteQualificationTicket, "matchesIntent">,
) => Promise<ConfirmationIntent | null>;
export type QcDrawConfirmationQualification = WebsiteIntentQualification;
export type SeatRosterConfirmationQualification = WebsiteIntentQualification;
type WebsiteConfirmationProof = Readonly<{
  confirmationRef: string;
  authSessionId: string;
  userId: string;
  workspaceId: string;
  connectionId: string;
  grantId: string;
  confirmedAt: Date;
  passwordVerifiedAt: Date;
  passwordSetAt: Date | null;
}>;
export type SeatRosterWebsiteConfirmationProof = WebsiteConfirmationProof;
export type SeatRosterWebsiteConfirmationHooks = Readonly<{
  qualify: SeatRosterConfirmationQualification;
  recordVerifiedConfirmation: (tx: Prisma.TransactionClient, proof: SeatRosterWebsiteConfirmationProof) => Promise<void>;
}>;
export type PortalBlocklistConfirmationIntent =
  | Readonly<{ operationKey: string; action: "add" }>
  | Readonly<{ operationKey: string; action: "remove"; entryRef: string }>;
export type PortalBlocklistPreparationQualification = (
  tx: Prisma.TransactionClient, actor: Readonly<ConfirmationActor>, intent: PortalBlocklistConfirmationIntent,
) => Promise<string | null>;
export type PortalBlocklistWebsiteConfirmationHooks = Readonly<{
  qualify: (
    tx: Prisma.TransactionClient, ticket: Omit<WebsiteQualificationTicket, "matchesIntent">,
  ) => Promise<Readonly<{ intent: PortalBlocklistConfirmationIntent; enterpriseBindingDigest: string }> | null>;
  recordVerifiedConfirmation: (tx: Prisma.TransactionClient, proof: WebsiteConfirmationProof) => Promise<void>;
}>;

type InternalSurface = {
  [internalSurface]: InternalFamily;
  websiteQualification: NonNullable<ConfirmationSurface["websiteQualification"]>;
  recordVerifiedConfirmation?: SeatRosterWebsiteConfirmationHooks["recordVerifiedConfirmation"];
};
type Surface = ConfirmationSurface | InternalSurface;
type PrepareOptions = {
  lock: "pending_tickets";
  onCreated?: (tx: Prisma.TransactionClient, confirmationRef: string) => Promise<void>;
};

function isInternal(surface?: Surface): surface is InternalSurface {
  return !!surface && internalSurface in surface;
}

function requireSurface(subject: Pick<ConfirmationActor, "route" | "capability">, surface?: Surface) {
  const qcKey = subject.route === QC_DRAW_ROUTE || subject.capability === QC_DRAW_SCOPE;
  const rosterKey = subject.route === SEAT_ROSTER_CONFIRMATION_TARGET.route || subject.capability === SEAT_ROSTER_CONFIRMATION_TARGET.capability;
  const blocklistKey = subject.route === PORTAL_BLOCKLIST_CONFIRMATION_TARGET.route ||
    subject.capability === PORTAL_BLOCKLIST_CONFIRMATION_TARGET.capability;
  const family = isInternal(surface) ? surface[internalSurface] : undefined;
  if ((qcKey && (family !== "call_quality_draw" || subject.route !== QC_DRAW_ROUTE || subject.capability !== QC_DRAW_SCOPE)) ||
    (rosterKey && (family !== "seat_roster" || subject.route !== SEAT_ROSTER_CONFIRMATION_TARGET.route ||
      subject.capability !== SEAT_ROSTER_CONFIRMATION_TARGET.capability)) ||
    (blocklistKey && (family !== "portal_blocklist" || subject.route !== PORTAL_BLOCKLIST_CONFIRMATION_TARGET.route ||
      subject.capability !== PORTAL_BLOCKLIST_CONFIRMATION_TARGET.capability)) ||
    (!qcKey && !rosterKey && !blocklistKey && family)) {
    throw new BusinessActionConfirmationError("not_found");
  }
}

async function requireInternalStanding(tx: Prisma.TransactionClient, subject: Pick<ConfirmationActor, "userId" | "workspaceId">,
  family: InternalFamily = "call_quality_draw",
) {
  const membership = await tx.membership.findFirst({
    where: { workspaceId: subject.workspaceId, userId: subject.userId, status: "ACTIVE",
      role: family === "seat_roster" ? "OWNER" : { in: ["OWNER", "ADMIN"] }, accessScope: null },
    select: { id: true },
  });
  if (!membership) throw new BusinessActionConfirmationError("not_found");
}

function qcDrawSurface(qualify?: QcDrawConfirmationQualification): InternalSurface {
  if (process.env.HELM_QC_DRAW_CONFIRMATION_ENABLED !== "true") {
    throw new BusinessActionConfirmationError("not_found");
  }
  return {
    [internalSurface]: "call_quality_draw",
    async websiteQualification(tx, { matchesIntent, ...ticket }) {
      await requireInternalStanding(tx, ticket);
      const intent = await qualify?.(tx, ticket);
      return intent != null && matchesIntent(intent);
    },
  };
}

function seatRosterSurface(
  qualify?: SeatRosterConfirmationQualification,
  recordVerifiedConfirmation?: SeatRosterWebsiteConfirmationHooks["recordVerifiedConfirmation"],
): InternalSurface {
  if (process.env.HELM_SEAT_ROSTER_CONFIRMATION_ENABLED !== "true") {
    throw new BusinessActionConfirmationError("not_found");
  }
  return {
    [internalSurface]: "seat_roster",
    recordVerifiedConfirmation,
    async websiteQualification(tx, { matchesIntent, ...ticket }) {
      await requireInternalStanding(tx, ticket, "seat_roster");
      const intent = ticket.reauth ? await qualify?.(tx, ticket) : null;
      return intent != null && intent.reauth && intent.approval.kind === "presence" && matchesIntent(intent);
    },
  };
}

const blocklistUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

function portalBlocklistIntent(input: PortalBlocklistConfirmationIntent): ConfirmationIntent {
  if (!input || typeof input.operationKey !== "string" || !blocklistUuid.test(input.operationKey) ||
    !Object.hasOwn(input, "operationKey") || !Object.hasOwn(input, "action")) {
    throw new BusinessActionConfirmationError("not_found");
  }
  const keys = Reflect.ownKeys(input).length;
  const { action, operationKey } = input;
  if ((action === "add" && keys !== 2) ||
    (action === "remove" && (keys !== 3 || !Object.hasOwn(input, "entryRef") ||
      typeof input.entryRef !== "string" || !blocklistUuid.test(input.entryRef))) ||
    (action !== "add" && action !== "remove")) {
    throw new BusinessActionConfirmationError("not_found");
  }
  return { operationKey, body: action === "add" ? { action } : { action, entryRef: input.entryRef },
    approval: { kind: "presence" }, reauth: true };
}

// The host commits to the authoritative registration and binding generation.
function bindPortalBlocklistEnterprise(intent: ConfirmationIntent, enterpriseBindingDigest: string | null): ConfirmationIntent {
  if (typeof enterpriseBindingDigest !== "string" || !/^[a-f0-9]{64}$/u.test(enterpriseBindingDigest)) {
    throw new BusinessActionConfirmationError("not_found");
  }
  return { ...intent, body: { ...intent.body, enterpriseBindingDigest } };
}

function portalBlocklistSurface(hooks?: PortalBlocklistWebsiteConfirmationHooks): InternalSurface {
  if (process.env.HELM_PORTAL_BLOCKLIST_CONFIRMATION_ENABLED !== "true") {
    throw new BusinessActionConfirmationError("not_found");
  }
  return {
    [internalSurface]: "portal_blocklist",
    recordVerifiedConfirmation: hooks?.recordVerifiedConfirmation,
    async websiteQualification(tx, { matchesIntent, ...ticket }) {
      await requireInternalStanding(tx, ticket, "portal_blocklist");
      const current = ticket.reauth ? await hooks?.qualify(tx, ticket) : null;
      if (!current) return false;
      const intent = portalBlocklistIntent(current.intent);
      return matchesIntent(bindPortalBlocklistEnterprise(intent, current.enterpriseBindingDigest));
    },
  };
}

export type ConfirmationIntent = {
  operationKey: string;
  body: Prisma.JsonObject;
  approval: { kind: "presence" } | { kind: "dual_approval"; requesterUserId: string };
  reauth: boolean;
};
type State = "pending" | "confirmed" | "consumed" | "rejected" | "cancelled" | "expired";
type Code = `confirmation_${State}` | "not_found" | "self_approval" | "reauthentication_required" | "password_invalid"
  | "rate_limited" | "idempotency_conflict" | "binding_mismatch" | "pending_limit" | "state_conflict" | "approval_requester_required"
  | "summary_too_long";

export class BusinessActionConfirmationError extends Error {
  constructor(readonly code: Code, readonly retryAfter?: number) {
    super(code);
  }
}

function stateOf(row: BusinessActionConfirmation, now: Date): State {
  switch (row.status) {
    case "pending":
    case "confirmed":
      return row.expiresAt <= now ? "expired" : row.status;
    case "consumed":
    case "rejected":
    case "cancelled":
      return row.status;
    default:
      throw new BusinessActionConfirmationError("state_conflict");
  }
}

function requireState(row: BusinessActionConfirmation, expected: State, now: Date) {
  const state = stateOf(row, now);
  if (state !== expected) throw new BusinessActionConfirmationError(`confirmation_${state}`);
}

function receipt(row: BusinessActionConfirmation, now: Date) {
  return { confirmationRef: row.id, state: stateOf(row, now), expiresAt: row.expiresAt.toISOString() };
}

function bindIntent(actor: ConfirmationActor, intent: ConfirmationIntent) {
  if (intent.approval.kind === "dual_approval") {
    const { requesterUserId } = intent.approval;
    if (typeof requesterUserId !== "string" || !requesterUserId || requesterUserId !== requesterUserId.trim()) {
      throw new BusinessActionConfirmationError("approval_requester_required");
    }
    if (requesterUserId === actor.userId) throw new BusinessActionConfirmationError("self_approval");
  }
  const { confirmationRef: _envelopeField, ...body } = intent.body;
  return digestAiDeviceSecret(canonicalJson({ operationKey: intent.operationKey, body, approval: intent.approval, reauth: intent.reauth }));
}

function terminalGrant(actor: ConfirmationActor, surface: Surface | undefined, row?: BusinessActionConfirmation) {
  if (!surface) return { grantId: row?.grantId };
  if (actor.externalScope !== (isInternal(surface) ? null : surface.externalMemberSurface) || !actor.grantId || !actor.accessDigest
    || (row && (row.grantId !== actor.grantId || row.route !== actor.route || row.capability !== actor.capability))) {
    throw new BusinessActionConfirmationError("not_found");
  }
  return { grantId: actor.grantId, accessDigest: actor.accessDigest };
}

async function connectionStanding(
  tx: Prisma.TransactionClient, actor: Pick<ConfirmationActor, "userId" | "workspaceId" | "connectionId" | "capability">, now: Date,
  surface?: Surface, { grantId, accessDigest }: { grantId?: string; accessDigest?: string } = {},
) {
  const config = readBusinessActionConfig();
  if (!config || (surface && !isInternal(surface) && !surface.externalMemberSurface)) throw new BusinessActionConfirmationError("not_found");
  if (isInternal(surface)) await requireInternalStanding(tx, actor, surface[internalSurface]);
  const connection = await tx.memberAgentConnection.findFirst({
    where: { id: actor.connectionId, userId: actor.userId, workspaceId: actor.workspaceId },
    select: { ...businessActionStandingColumns, version: true, deviceLabel: true },
  });
  const standing = connection && await readBusinessActionStanding(tx, connection, config.audience, now, surface && !isInternal(surface) ? surface.externalMemberSurface : undefined);
  const grant = standing && await tx.aiDeviceGrant.findUnique({
    where: { connectionId: actor.connectionId },
    select: { id: true, connectionVersion: true, audience: true, revokedAt: true, expiresAt: true,
      passwordSetAt: true, membershipJoinedAt: true, accessDigest: true, accessExpiresAt: true },
  });
  if (!connection || !standing?.identity.scopes.includes(actor.capability) || !grant || (grantId && grant.id !== grantId)
    || grant.connectionVersion !== connection.version || grant.audience !== config.audience || grant.revokedAt || grant.expiresAt <= now
    || (accessDigest && (grant.accessDigest !== accessDigest || grant.accessExpiresAt <= now))) {
    throw new BusinessActionConfirmationError("not_found");
  }
  if (!sameGenerations(grant, standing.generations)) throw new BusinessActionConfirmationError("reauthentication_required");
  return {
    grantId: grant.id, deviceLabel: connection.deviceLabel, passwordSetAt: standing.generations.passwordSetAt,
    authorizationExpiresAt: new Date(Math.min(standing.notAfter, grant.expiresAt.getTime(),
      accessDigest ? grant.accessExpiresAt.getTime() : Infinity)),
  };
}

async function authorizedTime(tx: Prisma.TransactionClient, expiresAt: Date) {
  const now = await aiDeviceNow(tx);
  if (expiresAt <= now) throw new BusinessActionConfirmationError("not_found");
  return now;
}

async function audit(tx: Prisma.TransactionClient, row: BusinessActionConfirmation, action: "PREPARED" | "CONFIRMED" | "REJECTED" | "CONSUMED") {
  await insertAuditLog({
    workspaceId: row.workspaceId, userId: row.userId, actor: action === "PREPARED" || action === "CONSUMED" ? "Operator terminal" : "Website member",
    actorType: "USER", actionType: `BUSINESS_ACTION_CONFIRMATION_${action}`, targetType: "BusinessActionConfirmation",
    targetId: row.id, summary: `Business action confirmation ${action.toLowerCase()}`,
    payload: {
      capability: row.capability, ...(action !== "CONSUMED" ? { connectionId: row.connectionId } : {}),
      ...(action === "PREPARED" ? { inputDigest: row.inputDigest } : {}),
    },
  }, { client: tx });
}

/** Call inside the retried Serializable business transaction, after role, scope, object and version checks. */
export function prepareBusinessActionConfirmation(
  tx: Prisma.TransactionClient, actor: ConfirmationActor, intent: ConfirmationIntent, summary: string, surface?: ConfirmationSurface,
  options?: PrepareOptions,
) {
  return prepareConfirmation(tx, actor, intent, summary, surface, options);
}

export async function prepareQcDrawConfirmation(
  tx: Prisma.TransactionClient, actor: ConfirmationActor, intent: ConfirmationIntent, summary: string, options?: PrepareOptions,
) {
  const surface = qcDrawSurface();
  if (!intent.reauth || intent.approval.kind !== "presence") throw new BusinessActionConfirmationError("not_found");
  return prepareConfirmation(tx, actor, intent, summary, surface, options ?? { lock: "pending_tickets" });
}

/** Internal host entry. No product route or registration is installed by Core. */
export async function prepareSeatRosterConfirmation(
  tx: Prisma.TransactionClient, actor: ConfirmationActor, intent: ConfirmationIntent, summary: string, options?: PrepareOptions,
) {
  const surface = seatRosterSurface();
  if (!intent.reauth || intent.approval.kind !== "presence") throw new BusinessActionConfirmationError("not_found");
  return prepareConfirmation(tx, actor, intent, summary, surface, options);
}

/** Dedicated preparation only. The host verifies the direct enterprise qualification in this transaction. */
export async function preparePortalBlocklistConfirmation(
  tx: Prisma.TransactionClient, actor: ConfirmationActor, input: PortalBlocklistConfirmationIntent,
  qualify: PortalBlocklistPreparationQualification,
) {
  const surface = portalBlocklistSurface();
  requireSurface(actor, surface);
  const intent = portalBlocklistIntent(input);
  terminalGrant(actor, surface);
  await requireInternalStanding(tx, actor, "portal_blocklist");
  if (typeof qualify !== "function") {
    throw new BusinessActionConfirmationError("not_found");
  }
  const summary = input.action === "add" ? "Review a service account blocklist addition." : "Review a service account blocklist removal.";
  const bound = bindPortalBlocklistEnterprise(intent, await qualify(tx, actor, input));
  return prepareConfirmation(tx, actor, bound, summary, surface, { lock: "pending_tickets" });
}

async function prepareConfirmation(
  tx: Prisma.TransactionClient, actor: ConfirmationActor, intent: ConfirmationIntent, summary: string,
  surface?: Surface, options?: PrepareOptions,
) {
  requireSurface(actor, surface);
  const inputDigest = bindIntent(actor, intent);
  const operationKeyDigest = digestAiDeviceSecret(intent.operationKey);
  if (options?.lock === "pending_tickets") {
    // A dedicated caller has no Membership write privilege. Lock the pending
    // index range for this connection, including the insertion gap when empty.
    // The workspace/member operation-key uniqueness and transaction retry
    // still arbitrate operation-key races across connections.
    await tx.$queryRaw`SELECT id FROM BusinessActionConfirmation
      WHERE connectionId = ${actor.connectionId} AND status = 'pending' FOR UPDATE`;
  } else {
    await tx.$queryRaw`SELECT id FROM Membership WHERE workspaceId = ${actor.workspaceId} AND userId = ${actor.userId} FOR UPDATE`;
  }
  const now = await aiDeviceNow(tx);
  const { grantId, authorizationExpiresAt } = await connectionStanding(tx, actor, now, surface, terminalGrant(actor, surface));
  const existing = await tx.businessActionConfirmation.findUnique({
    where: { workspaceId_userId_operationKeyDigest: { userId: actor.userId, workspaceId: actor.workspaceId, operationKeyDigest } },
  });
  if (existing) {
    if (existing.connectionId !== actor.connectionId || existing.grantId !== grantId) throw new BusinessActionConfirmationError("not_found");
    if (existing.inputDigest !== inputDigest || existing.capability !== actor.capability || existing.route !== actor.route) {
      throw new BusinessActionConfirmationError("idempotency_conflict");
    }
    return receipt(existing, await authorizedTime(tx, authorizationExpiresAt));
  }
  const pending = await tx.businessActionConfirmation.count({
    where: { connectionId: actor.connectionId, status: "pending", expiresAt: { gt: now } },
  });
  if (pending >= PENDING_LIMIT) throw new BusinessActionConfirmationError("pending_limit");
  // MySQL utf8mb4 VARCHAR counts characters, including supplementary code points.
  let summaryChars = 0;
  for (const _character of summary) {
    if (++summaryChars > BUSINESS_ACTION_CONFIRMATION_SUMMARY_MAX_CHARS) {
      throw new BusinessActionConfirmationError("summary_too_long");
    }
  }
  const writeTime = await authorizedTime(tx, authorizationExpiresAt);
  const row = await tx.businessActionConfirmation.create({ data: {
    userId: actor.userId, workspaceId: actor.workspaceId, connectionId: actor.connectionId,
    capability: actor.capability, route: actor.route, operationKeyDigest, inputDigest, grantId, summary,
    reauth: intent.reauth, status: "pending",
    createdAt: writeTime, expiresAt: new Date(writeTime.getTime() + PENDING_MS),
  } });
  await options?.onCreated?.(tx, row.id);
  await audit(tx, row, "PREPARED");
  // Roll back both rows if the create or audit write waited past authorization.
  return receipt(row, await authorizedTime(tx, authorizationExpiresAt));
}

async function findTicket(
  tx: Prisma.TransactionClient, subject: Pick<ConfirmationActor, "userId" | "workspaceId"> & { connectionId?: string },
  ref: string, lock: boolean,
) {
  const { userId, workspaceId, connectionId } = subject;
  if (lock) {
    // Take the row lock before sampling the clock for a decision. A SQL UPDATE
    // that waits for a lock otherwise keeps its pre-wait UTC_TIMESTAMP().
    const connection = connectionId === undefined ? Prisma.empty : Prisma.sql`AND connectionId = ${connectionId}`;
    await tx.$queryRaw`SELECT id FROM BusinessActionConfirmation
      WHERE id = ${ref} AND userId = ${userId} AND workspaceId = ${workspaceId} ${connection} FOR UPDATE`;
  }
  const row = await tx.businessActionConfirmation.findFirst({ where: { id: ref, userId, workspaceId, connectionId } });
  if (!row) throw new BusinessActionConfirmationError("not_found");
  return row;
}

function requireTicketAction(row: BusinessActionConfirmation, actor: ConfirmationActor) {
  if (row.route !== actor.route || row.capability !== actor.capability) {
    throw new BusinessActionConfirmationError("not_found");
  }
}

export function readBusinessActionConfirmation(actor: ConfirmationActor, ref: string, surface?: ConfirmationSurface, client: Prisma.TransactionClient = db) {
  return readTerminalConfirmation(actor, ref, surface, client);
}

/** Internal host read using the authenticated terminal actor and the caller's read transaction. */
export async function readSeatRosterConfirmation(actor: ConfirmationActor, ref: string, client: Prisma.TransactionClient = db) {
  return readTerminalConfirmation(actor, ref, seatRosterSurface(), client);
}

async function readTerminalConfirmation(actor: ConfirmationActor, ref: string, surface: Surface | undefined, client: Prisma.TransactionClient) {
  requireSurface(actor, surface);
  const row = await findTicket(client, actor, ref, false);
  requireSurface(row, surface);
  requireTicketAction(row, actor);
  const now = await aiDeviceNow(client);
  await connectionStanding(client, row, now, surface, terminalGrant(actor, surface, row));
  return receipt(row, now);
}

async function loadWebsiteSession(tx: Prisma.TransactionClient, website: WebsiteSession, now: Date) {
  const session = await tx.authSession.findFirst({ where: {
    id: website.authSessionId, userId: website.userId, activeWorkspaceId: website.workspaceId,
    revokedAt: null, providerType: AUTH_SESSION_PROVIDER_TYPES.PASSWORD, expiresAt: { gt: now },
  }, select: { expiresAt: true } });
  if (!session) throw new BusinessActionConfirmationError("reauthentication_required");
  return session;
}

async function requireWebsiteQualification(
  tx: Prisma.TransactionClient, website: WebsiteSession, row: BusinessActionConfirmation, surface?: Surface,
) {
  if (!surface?.websiteQualification) return;
  const qualified = await surface.websiteQualification(tx, {
    confirmationRef: row.id, authSessionId: website.authSessionId, userId: row.userId, workspaceId: row.workspaceId, route: row.route,
    capability: row.capability, reauth: row.reauth, matchesIntent: intent => bindIntent(row, intent) === row.inputDigest,
  });
  if (qualified !== true) throw new BusinessActionConfirmationError("not_found");
}

function requireSameWebsiteTicket(initial: BusinessActionConfirmation, current: BusinessActionConfirmation) {
  if (initial.id !== current.id || initial.userId !== current.userId || initial.workspaceId !== current.workspaceId ||
      initial.inputDigest !== current.inputDigest || initial.route !== current.route ||
      initial.capability !== current.capability || initial.reauth !== current.reauth ||
      initial.connectionId !== current.connectionId || initial.grantId !== current.grantId) {
    throw new BusinessActionConfirmationError("not_found");
  }
}

async function loadWebsiteTicket(website: WebsiteSession, ref: string, surface?: Surface) {
  const read = async (tx: Prisma.TransactionClient, initial?: BusinessActionConfirmation) => {
    if (initial) {
      await loadWebsiteSession(tx, website, await aiDeviceNow(tx));
      // Acquire host object locks first, in the same order as terminal preparation and consumption.
      await requireWebsiteQualification(tx, website, initial, surface);
    }
    const row = await findTicket(tx, website, ref, false);
    requireSurface(row, surface);
    if (initial) requireSameWebsiteTicket(initial, row);
    const now = await aiDeviceNow(tx);
    await loadWebsiteSession(tx, website, now);
    const { deviceLabel } = await connectionStanding(tx, row, now, surface, { grantId: row.grantId });
    return { row, now, deviceLabel };
  };
  if (!surface?.websiteQualification) return read(db);
  const initial = await findTicket(db, website, ref, false);
  requireSurface(initial, surface);
  return runWithWriteConflictRetry(() => db.$transaction(tx => read(tx, initial), TX));
}

export async function readBusinessActionConfirmationForWebsite(website: WebsiteSession, ref: string, surface?: ConfirmationSurface) {
  return readWebsiteConfirmation(website, ref, surface);
}

export async function readQcDrawConfirmationForWebsite(website: WebsiteSession, ref: string, qualify: QcDrawConfirmationQualification) {
  return readWebsiteConfirmation(website, ref, qcDrawSurface(qualify));
}

export async function readSeatRosterConfirmationForWebsite(
  website: WebsiteSession, ref: string, qualify: SeatRosterConfirmationQualification,
) {
  return readWebsiteConfirmation(website, ref, seatRosterSurface(qualify));
}

const QC_DRAW_WEBSITE_LIST_LIMIT = 6;
const QC_DRAW_WEBSITE_SCAN_LIMIT = 24;
type QcDrawWebsiteCursor = { createdAt: string; operationKeyDigest: string };
const qcDrawWebsiteSummary = /^Robot quality draw, week (\d{4}-\d{2}-\d{2}), ([1-9]\d{0,5}) of ([1-9]\d{0,5}) eligible calls\.(?: Operation ending ([a-f0-9]{8})\.)?$/u;

function projectQcDrawWebsiteSummary(summary: string) {
  const parsed = qcDrawWebsiteSummary.exec(summary);
  if (!parsed) return null;
  const [, weekStart, rawSample, rawPopulation, operationSuffix] = parsed;
  const day = new Date(weekStart);
  const sampleN = Number(rawSample), populationN = Number(rawPopulation);
  if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== weekStart || day.getUTCDay() !== 1
    || sampleN > populationN || populationN > 500_000) return null;
  return { weekStart, sampleN, populationN, operationSuffix: operationSuffix ?? null };
}

/** Protected website discovery. The owning host qualifies the session against its current registration.
 * Opening an individual ticket still requalifies the complete intent and password proof.
 */
export function listQcDrawConfirmationsForWebsite(
  website: WebsiteSession,
  qualify: (tx: Prisma.TransactionClient, website: WebsiteSession) => Promise<boolean>,
  cursor?: QcDrawWebsiteCursor,
) {
  const surface = qcDrawSurface();
  const before = cursor && new Date(cursor.createdAt);
  if (cursor && (!before || !Number.isFinite(before.getTime()) || before.toISOString() !== cursor.createdAt
    || !/^[a-f0-9]{64}$/u.test(cursor.operationKeyDigest))) throw new BusinessActionConfirmationError("not_found");
  return runWithWriteConflictRetry(() => db.$transaction(async tx => {
    await loadWebsiteSession(tx, website, await aiDeviceNow(tx));
    await requireInternalStanding(tx, website);
    if (await qualify(tx, website) !== true) throw new BusinessActionConfirmationError("not_found");

    const now = await aiDeviceNow(tx);
    const session = await loadWebsiteSession(tx, website, now);
    const connections = await tx.memberAgentConnection.findMany({
      where: { workspaceId: website.workspaceId, userId: website.userId, clientType: OPERATOR_CLI_CLIENT_TYPE,
        resourceType: BUSINESS_ACTION_RESOURCE, status: ACTION_APPROVED, claimDeadlineAt: { gt: now } },
      select: { id: true },
    });
    if (!connections.length) return { items: [], nextCursor: null };

    const tickets = await tx.businessActionConfirmation.findMany({
      where: { connectionId: { in: connections.map(connection => connection.id) },
        userId: website.userId, workspaceId: website.workspaceId, route: QC_DRAW_ROUTE, capability: QC_DRAW_SCOPE,
        reauth: true, status: "pending", expiresAt: { gt: now }, createdAt: { gte: new Date(now.getTime() - PENDING_MS), lte: now },
        ...(cursor && before ? { OR: [{ createdAt: { lt: before } },
          { createdAt: before, operationKeyDigest: { lt: cursor.operationKeyDigest } }] } : {}) },
      orderBy: [{ createdAt: "desc" }, { operationKeyDigest: "desc" }],
      take: QC_DRAW_WEBSITE_SCAN_LIMIT + 1,
      select: { id: true, userId: true, workspaceId: true, connectionId: true, grantId: true, capability: true, route: true,
        createdAt: true, expiresAt: true, operationKeyDigest: true, summary: true },
    });
    const visible = [];
    let examined = 0;
    for (const ticket of tickets.slice(0, QC_DRAW_WEBSITE_SCAN_LIMIT)) {
      examined++;
      const summary = projectQcDrawWebsiteSummary(ticket.summary);
      if (!summary || !/^c[a-z0-9]{24}$/u.test(ticket.id)) continue;
      try {
        requireSurface(ticket, surface);
        const { authorizationExpiresAt } = await connectionStanding(tx, ticket, now, surface, { grantId: ticket.grantId });
        visible.push({ confirmationRef: ticket.id, ...summary,
          expiresAt: new Date(Math.min(ticket.expiresAt.getTime(), authorizationExpiresAt.getTime(), session.expiresAt.getTime())) });
        if (visible.length === QC_DRAW_WEBSITE_LIST_LIMIT) break;
      } catch (error) {
        if (!(error instanceof BusinessActionConfirmationError) || !["not_found", "reauthentication_required"].includes(error.code)) throw error;
      }
    }
    const returnedAt = await aiDeviceNow(tx);
    // Continue after the last examined row even when this page has no visible tickets.
    // The unique operation digest disambiguates equal timestamps without disclosing a refused ticket's reference.
    const last = examined < tickets.length ? tickets[examined - 1] : null;
    return {
      items: visible.filter(item => item.expiresAt > returnedAt).map(item => ({ ...item, expiresAt: item.expiresAt.toISOString() })),
      nextCursor: last ? { createdAt: last.createdAt.toISOString(), operationKeyDigest: last.operationKeyDigest } : null,
    };
  }, TX));
}

async function readWebsiteConfirmation(website: WebsiteSession, ref: string, surface?: Surface) {
  const { row, now, deviceLabel } = await loadWebsiteTicket(website, ref, surface);
  return { ...receipt(row, now), capability: row.capability, summary: row.summary, reauth: row.reauth, deviceLabel, createdAt: row.createdAt.toISOString() };
}

function requireOne(count: number) {
  if (count !== 1) throw new BusinessActionConfirmationError("confirmation_expired");
}

type Decision = { kind: "confirm"; password?: string } | { kind: "reject" };

/** The session identifiers must come from the website's authenticated session, never the posted form. */
export async function decideBusinessActionConfirmation(website: WebsiteSession, ref: string, decision: Decision, surface?: ConfirmationSurface) {
  return decideWebsiteConfirmation(website, ref, decision, surface);
}

export async function decideQcDrawConfirmationForWebsite(
  website: WebsiteSession, ref: string, decision: Decision, qualify: QcDrawConfirmationQualification,
) {
  return decideWebsiteConfirmation(website, ref, decision, qcDrawSurface(qualify));
}

/** Core verifies the Password session and writes the host proof on the same transaction as the decision. */
export async function decideSeatRosterConfirmationForWebsite(
  website: WebsiteSession, ref: string, decision: Decision, hooks: SeatRosterWebsiteConfirmationHooks,
) {
  if (typeof hooks?.qualify !== "function" || typeof hooks.recordVerifiedConfirmation !== "function") {
    throw new BusinessActionConfirmationError("not_found");
  }
  return decideWebsiteConfirmation(website, ref, decision, seatRosterSurface(hooks.qualify, hooks.recordVerifiedConfirmation));
}

/** The host qualifies the current selection and records its proof only after Core verifies the person's password. */
export async function decidePortalBlocklistConfirmationForWebsite(
  website: WebsiteSession, ref: string, decision: Decision, hooks: PortalBlocklistWebsiteConfirmationHooks,
) {
  if (typeof hooks?.qualify !== "function" || typeof hooks.recordVerifiedConfirmation !== "function") {
    throw new BusinessActionConfirmationError("not_found");
  }
  return decideWebsiteConfirmation(website, ref, decision, portalBlocklistSurface(hooks));
}

async function decideWebsiteConfirmation(website: WebsiteSession, ref: string, decision: Decision, surface?: Surface) {
  const { row: preview, now: previewedAt } = await loadWebsiteTicket(website, ref, surface);
  requireState(preview, "pending", previewedAt);
  const verifiedAt = decision.kind === "confirm" && preview.reauth ? await aiDeviceNow(db) : null;
  const proof = verifiedAt ? await verifyWebsitePassword(website.userId, decision, verifiedAt) : null;
  return runWithWriteConflictRetry(() => db.$transaction(async tx => {
    if (surface?.websiteQualification) {
      await loadWebsiteSession(tx, website, await aiDeviceNow(tx));
      await requireWebsiteQualification(tx, website, preview, surface);
    }
    const row = await findTicket(tx, website, ref, true);
    requireSurface(row, surface);
    if (surface?.websiteQualification) requireSameWebsiteTicket(preview, row);
    const now = await aiDeviceNow(tx);
    const session = await loadWebsiteSession(tx, website, now);
    const { passwordSetAt, authorizationExpiresAt } = await connectionStanding(tx, row, now, surface, { grantId: row.grantId });
    requireState(row, "pending", now);
    if (decision.kind === "confirm" && row.reauth && !devicePasswordProofMatches(proof, website.userId, passwordSetAt, now)) {
      throw new BusinessActionConfirmationError("reauthentication_required");
    }
    const deadline = session.expiresAt < authorizationExpiresAt ? session.expiresAt : authorizationExpiresAt;
    const count = decision.kind === "confirm"
      ? await tx.$executeRaw`UPDATE BusinessActionConfirmation
          SET status = 'confirmed', confirmedAt = UTC_TIMESTAMP(3), expiresAt = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 5 MINUTE),
              confirmedSessionId = ${website.authSessionId}, method = 'website',
              passwordVerifiedAt = ${verifiedAt}, passwordSetAt = ${row.reauth ? passwordSetAt : null}
          WHERE id = ${ref} AND status = 'pending' AND expiresAt > UTC_TIMESTAMP(3) AND ${deadline} > UTC_TIMESTAMP(3)`
      : await tx.$executeRaw`UPDATE BusinessActionConfirmation SET status = 'rejected'
          WHERE id = ${ref} AND status = 'pending' AND expiresAt > UTC_TIMESTAMP(3) AND ${deadline} > UTC_TIMESTAMP(3)`;
    requireOne(count);
    const decided = await tx.businessActionConfirmation.findUniqueOrThrow({ where: { id: ref } });
    if (decision.kind === "confirm" && isInternal(surface) &&
      (surface[internalSurface] === "seat_roster" || surface[internalSurface] === "portal_blocklist")) {
      if (!surface.recordVerifiedConfirmation || !verifiedAt || !decided.confirmedAt || !row.reauth) {
        throw new BusinessActionConfirmationError("reauthentication_required");
      }
      await surface.recordVerifiedConfirmation(tx, {
        confirmationRef: row.id, authSessionId: website.authSessionId, userId: row.userId, workspaceId: row.workspaceId,
        connectionId: row.connectionId, grantId: row.grantId, confirmedAt: decided.confirmedAt,
        passwordVerifiedAt: verifiedAt, passwordSetAt,
      });
      // A host write may wait. Honor the confirmed ticket, session and grant only while all three remain current.
      if (surface[internalSurface] === "seat_roster") seatRosterSurface();
      else portalBlocklistSurface();
      const finishedAt = await aiDeviceNow(tx);
      await loadWebsiteSession(tx, website, finishedAt);
      await connectionStanding(tx, row, finishedAt, surface, { grantId: row.grantId });
      requireState(decided, "confirmed", finishedAt);
    }
    await audit(tx, row, decision.kind === "confirm" ? "CONFIRMED" : "REJECTED");
    return receipt(decided, now);
  }, TX));
}

async function verifyWebsitePassword(userId: string, decision: Decision, now: Date) {
  if (decision.kind !== "confirm" || !decision.password) throw new BusinessActionConfirmationError("reauthentication_required");
  try {
    return await verifyDeviceConfirmationPassword({ userId, password: decision.password, now });
  } catch (error) {
    if (error instanceof SeatDeviceAuthError
      && (error.code === "password_invalid" || error.code === "rate_limited" || error.code === "reauthentication_required")) {
      throw new BusinessActionConfirmationError(error.code, error.retryAfterSeconds ?? undefined);
    }
    throw error;
  }
}

export async function cancelBusinessActionConfirmation(
  tx: Prisma.TransactionClient, actor: ConfirmationActor, ref: string, surface?: ConfirmationSurface,
) {
  requireSurface(actor, surface);
  const row = await findTicket(tx, actor, ref, true);
  requireSurface(row, surface);
  requireTicketAction(row, actor);
  const now = await aiDeviceNow(tx);
  const { authorizationExpiresAt } = await connectionStanding(tx, row, now, surface, terminalGrant(actor, surface, row));
  requireState(row, "pending", now);
  const deadline = surface ? Prisma.sql`AND ${authorizationExpiresAt} > UTC_TIMESTAMP(3)` : Prisma.empty;
  requireOne(await tx.$executeRaw`UPDATE BusinessActionConfirmation SET status = 'cancelled'
    WHERE id = ${ref} AND status = 'pending' AND expiresAt > UTC_TIMESTAMP(3) ${deadline}`);
  return { ...receipt(row, now), state: "cancelled" as const };
}

type BeforeConsume = (tx: Prisma.TransactionClient, confirmationRef: string) => Promise<void>;

/** Execute only after business replay and fresh authorization checks, in the SAME transaction as the business write. */
export function consumeBusinessActionConfirmation(
  tx: Prisma.TransactionClient, actor: ConfirmationActor, ref: string, intent: ConfirmationIntent, surface?: ConfirmationSurface,
  options?: { beforeConsume: BeforeConsume },
) {
  return consumeConfirmation(tx, actor, ref, intent, surface, options?.beforeConsume);
}

/** Consume one roster ticket after host validation, inside the caller's Serializable business transaction. */
export async function consumeSeatRosterConfirmation(
  tx: Prisma.TransactionClient, actor: ConfirmationActor, ref: string, intent: ConfirmationIntent,
) {
  const surface = seatRosterSurface();
  if (!intent.reauth || intent.approval.kind !== "presence") {
    throw new BusinessActionConfirmationError("binding_mismatch");
  }
  return consumeConfirmation(tx, actor, ref, intent, surface);
}

export type PortalBlocklistRemovalConsumptionProof = Readonly<WebsiteConfirmationProof & {
  inputDigest: string;
  executeExpiresAt: string;
}>;

type PortalBlocklistRemovalBinding = Extract<PortalBlocklistConfirmationIntent, { action: "remove" }> &
  Readonly<{ enterpriseBindingDigest: string }>;

/** The host locks the authoritative entry and enterprise first, then commits consumption and its removal together. */
export async function consumePortalBlocklistRemovalConfirmation(
  tx: Prisma.TransactionClient, actor: ConfirmationActor, ref: string, binding: PortalBlocklistRemovalBinding,
  verifyProof: (tx: Prisma.TransactionClient, proof: PortalBlocklistRemovalConsumptionProof) => Promise<boolean>,
) {
  const surface = portalBlocklistSurface();
  const subject = { ...actor };
  requireSurface(subject, surface);
  if (!binding || Reflect.ownKeys(binding).length !== 4 || binding.action !== "remove" ||
    !Object.hasOwn(binding, "action") || !Object.hasOwn(binding, "operationKey") ||
    !Object.hasOwn(binding, "entryRef") || !Object.hasOwn(binding, "enterpriseBindingDigest") ||
    typeof verifyProof !== "function") throw new BusinessActionConfirmationError("not_found");
  const { operationKey, entryRef, enterpriseBindingDigest } = binding;
  const intent = bindPortalBlocklistEnterprise(portalBlocklistIntent({ operationKey, action: "remove", entryRef }), enterpriseBindingDigest);
  const row = await findTicket(tx, subject, ref, true);
  requireSurface(row, surface);
  await consumptionDeadline(tx, row, subject, surface);
  const inputDigest = bindIntent(subject, intent);
  if (row.inputDigest !== inputDigest) throw new BusinessActionConfirmationError("binding_mismatch");

  const { confirmedAt, confirmedSessionId, passwordVerifiedAt, passwordSetAt } = row;
  if (!confirmedAt || !confirmedSessionId || !passwordVerifiedAt || passwordVerifiedAt > confirmedAt ||
    await verifyProof(tx, {
      confirmationRef: row.id, authSessionId: confirmedSessionId, userId: row.userId, workspaceId: row.workspaceId,
      connectionId: row.connectionId, grantId: row.grantId, confirmedAt, passwordVerifiedAt, passwordSetAt,
      inputDigest, executeExpiresAt: row.expiresAt.toISOString(),
    }) !== true) throw new BusinessActionConfirmationError("not_found");

  await audit(tx, row, "CONSUMED");
  // Recheck standing and the switch after the host proof read or audit lock wait.
  portalBlocklistSurface();
  const deadline = await consumptionDeadline(tx, row, subject, surface);
  requireOne(await tx.$executeRaw`UPDATE BusinessActionConfirmation SET status = 'consumed'
    WHERE id = ${row.id} AND status = 'confirmed' AND expiresAt > UTC_TIMESTAMP(3) AND ${deadline} > UTC_TIMESTAMP(3)`);
  return { confirmationRef: row.id, confirmedAt: confirmedAt.toISOString(), method: "website" as const };
}

type QcDrawExecution<Receipt extends { operationKey: string }> = {
  // Take the owning host's business locks and return the live intent from its authoritative sources.
  lockAndReadIntent: (tx: Prisma.TransactionClient) => Promise<ConfirmationIntent | null>;
  // Write the business result and its operation-key receipt on this transaction. Do not perform external effects.
  executeAndRecord: (tx: Prisma.TransactionClient, intent: ConfirmationIntent, confirmationRef: string) => Promise<Receipt>;
};

/** Dedicated host entry. Neither callback may retain the transaction or perform effects outside it. */
export async function executeConfirmedQcDraw<Receipt extends { operationKey: string }>(
  actor: ConfirmationActor, ref: string, work: QcDrawExecution<Receipt>,
) {
  const surface = qcDrawSurface();
  const subject = { ...actor };
  requireSurface(subject, surface);
  // Keep host locks before ticket and authorization locks in the transaction.
  await connectionStanding(db, subject, await aiDeviceNow(db), surface, terminalGrant(subject, surface));
  return runWithWriteConflictRetry(() => db.$transaction(async tx => {
    const intent = await work.lockAndReadIntent(tx);
    if (!intent || !intent.reauth || intent.approval.kind !== "presence") {
      throw new BusinessActionConfirmationError("binding_mismatch");
    }
    const operationKey = intent.operationKey;
    const result: { receipt?: Receipt } = {};
    const confirmation = await consumeConfirmation(tx, subject, ref, intent, surface, async (client, confirmationRef) => {
      result.receipt = await work.executeAndRecord(client, intent, confirmationRef);
      if (result.receipt?.operationKey !== operationKey) throw new BusinessActionConfirmationError("binding_mismatch");
    });
    if (!result.receipt) throw new BusinessActionConfirmationError("binding_mismatch");
    return { confirmation, receipt: result.receipt };
  }, TX));
}

async function consumptionDeadline(
  tx: Prisma.TransactionClient, row: BusinessActionConfirmation, actor: ConfirmationActor, surface?: Surface,
) {
  const now = await aiDeviceNow(tx);
  const { passwordSetAt, authorizationExpiresAt } = await connectionStanding(tx, row, now, surface, terminalGrant(actor, surface, row));
  requireState(row, "confirmed", now);
  if (row.method !== "website" || !row.confirmedAt || !row.confirmedSessionId || (isInternal(surface) && !row.reauth) ||
    (row.reauth && (!row.passwordVerifiedAt || row.passwordSetAt?.getTime() !== passwordSetAt?.getTime()))) {
    throw new BusinessActionConfirmationError("reauthentication_required");
  }
  const session = row.reauth || surface ? await loadWebsiteSession(tx, { ...actor, authSessionId: row.confirmedSessionId }, now) : null;
  return session && session.expiresAt < authorizationExpiresAt ? session.expiresAt : authorizationExpiresAt;
}

async function consumeConfirmation(
  tx: Prisma.TransactionClient, actor: ConfirmationActor, ref: string, intent: ConfirmationIntent, surface?: Surface,
  beforeConsume?: BeforeConsume,
) {
  requireSurface(actor, surface);
  const row = await findTicket(tx, actor, ref, true);
  requireSurface(row, surface);
  // Check current standing before reporting an intent mismatch for a roster ticket.
  const rosterDeadline = isInternal(surface) && surface[internalSurface] === "seat_roster"
    ? await consumptionDeadline(tx, row, actor, surface)
    : undefined;
  const inputDigest = bindIntent(actor, intent);
  if (row.route !== actor.route || row.capability !== actor.capability || row.inputDigest !== inputDigest) {
    throw new BusinessActionConfirmationError("binding_mismatch");
  }
  let deadline = rosterDeadline ?? await consumptionDeadline(tx, row, actor, surface);
  await beforeConsume?.(tx, row.id);
  if (isInternal(surface) && surface[internalSurface] === "call_quality_draw") {
    // A host write may have waited. Keep the same ticket lock and revalidate current standing and session.
    qcDrawSurface();
    if (bindIntent(actor, intent) !== inputDigest) throw new BusinessActionConfirmationError("binding_mismatch");
    deadline = await consumptionDeadline(tx, row, actor, surface);
  }
  requireOne(await tx.$executeRaw`UPDATE BusinessActionConfirmation SET status = 'consumed'
    WHERE id = ${ref} AND status = 'confirmed' AND expiresAt > UTC_TIMESTAMP(3) AND ${deadline} > UTC_TIMESTAMP(3)`);
  return { confirmationRef: row.id, confirmedAt: row.confirmedAt!.toISOString(), method: "website" as const };
}
