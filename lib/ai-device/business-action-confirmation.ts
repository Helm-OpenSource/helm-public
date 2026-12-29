import "server-only";

import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { Prisma, type BusinessActionConfirmation } from "@prisma/client";
import { allowsMemberAction, isMemberWriteScope } from "@/lib/auth/member-action-policy";
import { insertAuditLog } from "@/lib/audit";
import { AUTH_SESSION_PROVIDER_TYPES } from "@/lib/auth/provider-seam";
import { db } from "@/lib/db";
import { runWithWriteConflictRetry } from "@/lib/db/conflict-aware-write";
import { canonicalJson } from "@/lib/expert-capability/hashing";
import {
  SeatDeviceAuthError, devicePasswordProofMatches, verifyDeviceConfirmationPassword,
} from "@/lib/seat-device/store-authorize";
import { getRegisteredExternalMemberSurface } from "@/lib/extensions/registry-contract";
import { OPERATOR_CLI_CLIENT_TYPE } from "@/lib/member-mcp/client-types";
import { ACTION_APPROVED, BUSINESS_ACTION_RESOURCE, businessSessionEnd, isCapabilityId, readBusinessActionConfig } from "./business-action-contract";
import { businessActionStandingColumns, classifyBusinessActionAccessToken, readBusinessActionStanding } from "./business-action-device";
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

export const CASE_TERM_RENEWAL_CONFIRMATION_TARGET = Object.freeze({
  route: "case-term.renewal",
  capability: "cases.term.renewal",
});

const CONTACT_BLOCK_REVIEW_ROUTE = "contact.review_submit";
const PRIVATE_CONTACT_BLOCK_REVIEW_ROUTE = "contact.review_submit.dedicated";
const CONTACT_BLOCK_REVIEW_CAPABILITY = "protection.contact-block.review-submit";

export const PORTAL_BLOCKLIST_CONFIRMATION_TARGET = Object.freeze({
  route: "portal_blocklist.manage",
  capability: "portal.service-account-blocklist.manage",
});

const internalSurface = Symbol("internal-confirmation-family");
type InternalFamily = "call_quality_draw" | "seat_roster" | "case_term_renewal" | "contact_block_review" | "portal_blocklist";
type WebsiteIntentQualification = (
  tx: Prisma.TransactionClient, ticket: Omit<WebsiteQualificationTicket, "matchesIntent">,
) => Promise<ConfirmationIntent | null>;
export type QcDrawConfirmationQualification = WebsiteIntentQualification;
export type SeatRosterConfirmationQualification = WebsiteIntentQualification;
type VerifiedWebsiteConfirmationProof = Readonly<{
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
export type SeatRosterWebsiteConfirmationProof = VerifiedWebsiteConfirmationProof;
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
  recordVerifiedConfirmation: (tx: Prisma.TransactionClient, proof: VerifiedWebsiteConfirmationProof) => Promise<void>;
}>;

/** Trusted server composition supplies a Serializable transaction from its bound database client. */
type WebsiteTransactionHost = Readonly<{
  transaction: <T>(work: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T>;
}>;
export type SeatRosterWebsiteTransactionHost = WebsiteTransactionHost;

/** A trusted host binds the complete preview; Core binds its original operation and digest. */
export type CaseTermRenewalConfirmationBinding = Readonly<{ operationKey: string; reviewDigest: string }>;
export type CaseTermRenewalConfirmationQualification = (
  tx: Prisma.TransactionClient, ticket: Omit<WebsiteQualificationTicket, "matchesIntent">,
) => Promise<CaseTermRenewalConfirmationBinding | null>;
export type CaseTermRenewalWebsiteConfirmationHooks = Readonly<{
  qualify: CaseTermRenewalConfirmationQualification;
  recordVerifiedConfirmation: (
    tx: Prisma.TransactionClient, proof: VerifiedWebsiteConfirmationProof & { inputDigest: string },
  ) => Promise<void>;
}>;
export type CaseTermRenewalWebsiteTransactionHost = WebsiteTransactionHost;

export type ContactBlockReviewWebsiteQualification = (
  tx: Prisma.TransactionClient,
  ticket: Pick<WebsiteQualificationTicket, "confirmationRef" | "authSessionId" | "userId" | "workspaceId"> & {
    connectionId: string; prepareExpiresAt: string | null; executeExpiresAt: string | null;
  },
) => Promise<Readonly<{ operationKey: string; reviewDigest: string }> | null>;
type ContactReviewDeadlines = { prepareExpiresAt: string; executeExpiresAt: string };
export type ContactBlockReviewWebsiteHooks = Readonly<{
  qualify: ContactBlockReviewWebsiteQualification;
  recordVerifiedConfirmation: (
    tx: Prisma.TransactionClient, proof: VerifiedWebsiteConfirmationProof & ContactReviewDeadlines & { inputDigest: string },
  ) => Promise<void>;
}>;
type WebsiteQualificationRow = Pick<BusinessActionConfirmation,
  "id" | "userId" | "workspaceId" | "route" | "capability" | "reauth" | "inputDigest" | "connectionId" | "grantId"> &
  Partial<Pick<BusinessActionConfirmation, "expiresAt" | "status" | "operationKeyDigest">>;

type InternalSurface = {
  [internalSurface]: InternalFamily;
  websiteQualification: (tx: Prisma.TransactionClient, ticket: WebsiteQualificationTicket, row: WebsiteQualificationRow) => Promise<boolean>;
  recordVerifiedConfirmation?: (
    tx: Prisma.TransactionClient, proof: VerifiedWebsiteConfirmationProof, inputDigest: string, deadlines: ContactReviewDeadlines,
  ) => Promise<void>;
};

export type TicketHost = Readonly<{
  surface: string;
  route: string;
  capability: string;
  /**
   * Rebuild the current intent for a website decision, or return null to refuse.
   * It runs more than once: first in a transaction that commits before the password is checked,
   * then in the decision transaction, and again whenever either transaction retries a write conflict.
   * It must not write or cause external effects.
   * Core checks the session, connection, grant, ticket and requester membership. The host must itself recheck
   * roles, scope and the current business terms, and must compare `view` with the page it rendered.
   * A dual approval requester must come from the authoritative business record, never from the request.
   */
  qualify?: (
    tx: Prisma.TransactionClient,
    ticket: Omit<WebsiteQualificationTicket, "matchesIntent"> & { view: string; connectionId: string; grantId: string },
  ) => Promise<ConfirmationIntent | null>;
}>;

const ticketHost = new AsyncLocalStorage<TicketHost>();
const dedicated = Symbol("dedicated-ticket");
// A constant, so the audit trail separates dedicated from ordinary tickets without host-supplied values.
const DEDICATED_AUDIT_SURFACE = "dedicated_ticket";
type TicketSurface = {
  [dedicated]: TicketHost;
  websiteQualification?: InternalSurface["websiteQualification"];
};
type Surface = ConfirmationSurface | InternalSurface | TicketSurface;

function isDedicated(surface?: Surface): surface is TicketSurface {
  return !!surface && dedicated in surface;
}

// Only trusted server composition supplies a target. No route is registered by default.
function ticketTarget(host: TicketHost) {
  const target = Object.freeze({ ...host });
  if (typeof target.surface !== "string" || !/^[a-z][a-z0-9_]{0,63}$/u.test(target.surface) ||
      typeof target.route !== "string" || !target.route || target.route.length > 191 ||
      typeof target.capability !== "string" || !isCapabilityId(target.capability)) {
    throw new BusinessActionConfirmationError("not_found");
  }
  requireSurface(target);
  return target;
}

export function withTicketHost<T>(host: TicketHost, work: () => T): T {
  return ticketHost.run(ticketTarget(host), work);
}

// The colon is outside the grant grammar. Older readers cannot authorize the stored value.
function storedTicketCapability(host: TicketHost) {
  return `ticket:${host.surface}:${host.capability}`;
}

type StoredTicketTarget = Pick<BusinessActionConfirmation, "route" | "capability">;

function matchesStoredTarget(host: TicketHost, row: StoredTicketTarget | null | undefined) {
  return row?.route === host.route && row.capability === storedTicketCapability(host);
}

/**
 * Bind once per admitted operation in each process. The adapter can pass these functions by value.
 * prepareTicket, consumeTicket and cancelTicket need the caller's open Serializable transaction, shared
 * with the business reads and writes. The caller retries that whole transaction on a write conflict.
 */
export function bindTicketHost(host: TicketHost) {
  const target = ticketTarget(host);
  return Object.freeze({
    prepareTicket: (...args: Parameters<typeof prepareTicket>) => ticketHost.run(target, prepareTicket, ...args),
    decideTicket: (...args: Parameters<typeof decideTicket>) => ticketHost.run(target, decideTicket, ...args),
    consumeTicket: (tx: Prisma.TransactionClient, actor: ConfirmationActor, ref: string, intent: ConfirmationIntent) =>
      ticketHost.run(target, consumeBusinessActionConfirmation, tx, actor, ref, intent),
    cancelTicket: (tx: Prisma.TransactionClient, actor: ConfirmationActor, ref: string) =>
      ticketHost.run(target, cancelBusinessActionConfirmation, tx, actor, ref),
    matchesTicketTarget: (row: StoredTicketTarget | null | undefined) => matchesStoredTarget(target, row),
  });
}

const ticketIdentity = z.object({
  userId: z.string().min(1), workspaceId: z.string().min(1),
});
const ticketActor = ticketIdentity.extend({ connectionId: z.string().min(1) });
const ticketWebsite = ticketIdentity.extend({ authSessionId: z.string().min(1) }).strict();
const ticketRef = z.string().regex(/^c[a-z0-9]{24}$/u);
const ticketDigest = z.string().regex(/^[a-f0-9]{64}$/u);
const ticketIntent = z.strictObject({
  operationKey: z.uuidv4(),
  approval: z.union([
    z.strictObject({ kind: z.literal("presence") }),
    z.strictObject({ kind: z.literal("dual_approval"), requesterUserId: z.string().min(1).max(128) }),
  ]),
  reauth: z.literal(true),
  body: z.strictObject({ command: ticketDigest, terms: ticketDigest }),
});

function matchesTicketActor(host: TicketHost, actor: ConfirmationActor) {
  return actor.route === host.route && actor.capability === host.capability;
}

function ticketTerminalSurface(tx: Prisma.TransactionClient, actor: ConfirmationActor): TicketSurface | undefined {
  const host = ticketHost.getStore();
  if (!host) return;
  if ("$transaction" in tx) throw new Error("Transaction required");
  if (!ticketActor.safeParse(actor).success || !matchesTicketActor(host, actor)) {
    throw new BusinessActionConfirmationError("not_found");
  }
  return { [dedicated]: host };
}

/** The requester must be another active member of this workspace, named by the stored ID. */
async function requireTicketRequester(
  tx: Prisma.TransactionClient, { userId, workspaceId }: Pick<ConfirmationActor, "userId" | "workspaceId">,
  approval: ConfirmationIntent["approval"],
) {
  if (approval.kind !== "dual_approval") return;
  // Resolve both members on this transaction and compare the IDs the database stores.
  const member = (id: string) => tx.membership.findUnique({
    where: { workspaceId_userId: { workspaceId, userId: id } }, select: { userId: true, status: true },
  });
  const requester = await member(approval.requesterUserId);
  const approver = await member(userId);
  if (requester && requester.userId === approver?.userId) throw new BusinessActionConfirmationError("self_approval");
  if (!approver || requester?.status !== "ACTIVE" || requester.userId !== approval.requesterUserId) {
    throw new BusinessActionConfirmationError("approval_requester_required");
  }
}

type PrepareOptions = {
  lock: "pending_tickets";
  onCreated?: (tx: Prisma.TransactionClient, confirmationRef: string) => Promise<void>;
};

type ContactBlockReviewTicketBinding = Readonly<{
  confirmationRef: string;
  userId: string;
  workspaceId: string;
  connectionId: string;
  inputDigest: string;
  expiresAt: string;
}>;
type ContactBlockReviewBindingHost = Readonly<{
  createBinding: (tx: Prisma.TransactionClient, binding: ContactBlockReviewTicketBinding) => Promise<void>;
  hasBinding: (tx: Prisma.TransactionClient, binding: ContactBlockReviewTicketBinding) => Promise<boolean>;
}>;

function isInternal(surface?: Surface): surface is InternalSurface {
  return !!surface && internalSurface in surface;
}

function requireSurface(subject: Pick<ConfirmationActor, "route" | "capability">, surface?: Surface) {
  if (subject.capability.startsWith("ticket:")) throw new BusinessActionConfirmationError("not_found");
  const qcKey = subject.route === QC_DRAW_ROUTE || subject.capability === QC_DRAW_SCOPE;
  const rosterKey = subject.route === SEAT_ROSTER_CONFIRMATION_TARGET.route || subject.capability === SEAT_ROSTER_CONFIRMATION_TARGET.capability;
  const renewal = CASE_TERM_RENEWAL_CONFIRMATION_TARGET;
  const renewalKey = subject.route === renewal.route || subject.capability === renewal.capability;
  const contactReviewKey = subject.route === PRIVATE_CONTACT_BLOCK_REVIEW_ROUTE;
  const blocklistKey = subject.route === PORTAL_BLOCKLIST_CONFIRMATION_TARGET.route ||
    subject.capability === PORTAL_BLOCKLIST_CONFIRMATION_TARGET.capability;
  const family = isInternal(surface) ? surface[internalSurface] : undefined;
  if ((qcKey && (family !== "call_quality_draw" || subject.route !== QC_DRAW_ROUTE || subject.capability !== QC_DRAW_SCOPE)) ||
    (rosterKey && (family !== "seat_roster" || subject.route !== SEAT_ROSTER_CONFIRMATION_TARGET.route ||
      subject.capability !== SEAT_ROSTER_CONFIRMATION_TARGET.capability)) ||
    (renewalKey && (family !== "case_term_renewal" || subject.route !== renewal.route || subject.capability !== renewal.capability)) ||
    (contactReviewKey && (family !== "contact_block_review" || subject.capability !== CONTACT_BLOCK_REVIEW_CAPABILITY)) ||
    (blocklistKey && (family !== "portal_blocklist" || subject.route !== PORTAL_BLOCKLIST_CONFIRMATION_TARGET.route ||
      subject.capability !== PORTAL_BLOCKLIST_CONFIRMATION_TARGET.capability)) ||
    (!qcKey && !rosterKey && !renewalKey && !contactReviewKey && !blocklistKey && family)) {
    throw new BusinessActionConfirmationError("not_found");
  }
}

async function requireInternalStanding(tx: Prisma.TransactionClient, subject: Pick<ConfirmationActor, "userId" | "workspaceId">,
  family: InternalFamily = "call_quality_draw",
) {
  if (family === "case_term_renewal") requireCaseTermRenewalEnabled();
  if (family === "contact_block_review") requireContactBlockReviewEnabled();
  const membership = await tx.membership.findFirst({
    where: { workspaceId: subject.workspaceId, userId: subject.userId, status: "ACTIVE",
      role: family === "contact_block_review" ? undefined :
        (family === "call_quality_draw" || family === "portal_blocklist") ? { in: ["OWNER", "ADMIN"] } : "OWNER",
      accessScope: null },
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

function requireCaseTermRenewalEnabled() {
  if (process.env.HELM_CASE_TERM_RENEWAL_CONFIRMATION_ENABLED !== "true") {
    throw new BusinessActionConfirmationError("not_found");
  }
}

function caseTermRenewalIntent({ operationKey, reviewDigest }: CaseTermRenewalConfirmationBinding): ConfirmationIntent {
  if (typeof operationKey !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(operationKey) ||
    typeof reviewDigest !== "string" || !/^[a-f0-9]{64}$/u.test(reviewDigest)) {
    throw new BusinessActionConfirmationError("not_found");
  }
  return { operationKey, body: { reviewDigest }, approval: { kind: "presence" }, reauth: true };
}

function caseTermRenewalSurface(
  qualify?: CaseTermRenewalConfirmationQualification,
  recordVerifiedConfirmation?: CaseTermRenewalWebsiteConfirmationHooks["recordVerifiedConfirmation"],
): InternalSurface {
  requireCaseTermRenewalEnabled();
  return {
    [internalSurface]: "case_term_renewal",
    recordVerifiedConfirmation: recordVerifiedConfirmation &&
      ((tx, proof, inputDigest) => recordVerifiedConfirmation(tx, { ...proof, inputDigest })),
    async websiteQualification(tx, { matchesIntent, ...ticket }) {
      await requireInternalStanding(tx, ticket, "case_term_renewal");
      const binding = ticket.reauth ? await qualify?.(tx, ticket) : null;
      return binding != null && matchesIntent(caseTermRenewalIntent(binding));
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

function stateOf(row: Pick<BusinessActionConfirmation, "status" | "expiresAt">, now: Date): State {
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

function requireState(row: Pick<BusinessActionConfirmation, "status" | "expiresAt">, expected: State, now: Date) {
  const state = stateOf(row, now);
  if (state !== expected) throw new BusinessActionConfirmationError(`confirmation_${state}`);
}

function receipt(row: Pick<BusinessActionConfirmation, "id" | "status" | "expiresAt">, now: Date) {
  return { confirmationRef: row.id, state: stateOf(row, now), expiresAt: row.expiresAt.toISOString() };
}

function bindIntent(actor: Pick<ConfirmationActor, "userId">, intent: ConfirmationIntent) {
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

function terminalGrant(actor: ConfirmationActor, surface: Surface | undefined, row?: Pick<BusinessActionConfirmation, "grantId" | "route" | "capability">) {
  if (!surface) return { grantId: row?.grantId };
  const expectedScope = isInternal(surface) || isDedicated(surface) ? null : surface.externalMemberSurface;
  if (actor.externalScope !== expectedScope || !actor.grantId || !actor.accessDigest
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
  const external = surface && !isInternal(surface) && !isDedicated(surface) ? surface : undefined;
  if (!config || (external && !external.externalMemberSurface)) throw new BusinessActionConfirmationError("not_found");
  if (isInternal(surface)) await requireInternalStanding(tx, actor, surface[internalSurface]);
  if (isMemberWriteScope(actor.capability)) {
    const member = await tx.membership.findUnique({
      where: { workspaceId_userId: { workspaceId: actor.workspaceId, userId: actor.userId } },
      select: { role: true, status: true, accessScope: true },
    });
    if (!allowsMemberAction(member, actor.capability)) throw new BusinessActionConfirmationError("not_found");
  }
  const connection = await tx.memberAgentConnection.findFirst({
    where: { id: actor.connectionId, userId: actor.userId, workspaceId: actor.workspaceId },
    select: { ...businessActionStandingColumns, version: true, deviceLabel: true },
  });
  const standing = connection && await readBusinessActionStanding(tx, connection, config.audience, now, external?.externalMemberSurface);
  const grant = standing && await tx.aiDeviceGrant.findUnique({
    where: { connectionId: actor.connectionId },
    select: { id: true, connectionVersion: true, audience: true, revokedAt: true, expiresAt: true, issuedAt: true, lastRefreshAt: true,
      passwordSetAt: true, membershipJoinedAt: true, accessDigest: true, accessExpiresAt: true },
  });
  // The session ends at today's absolute or idle limit, whichever is first.
  const sessionEnd = grant ? businessSessionEnd(grant, config) : null;
  if (!connection || !standing?.identity.scopes.includes(actor.capability) || !grant || (grantId && grant.id !== grantId)
    || grant.connectionVersion !== connection.version || grant.audience !== config.audience || grant.revokedAt
    || !sessionEnd || sessionEnd <= now
    || (accessDigest && (grant.accessDigest !== accessDigest || grant.accessExpiresAt <= now))) {
    throw new BusinessActionConfirmationError("not_found");
  }
  if (!sameGenerations(grant, standing.generations)) throw new BusinessActionConfirmationError("reauthentication_required");
  return {
    grantId: grant.id, deviceLabel: connection.deviceLabel, passwordSetAt: standing.generations.passwordSetAt,
    authorizationExpiresAt: new Date(Math.min(standing.notAfter, sessionEnd.getTime(),
      accessDigest ? grant.accessExpiresAt.getTime() : Infinity)),
  };
}

async function authorizedTime(tx: Prisma.TransactionClient, expiresAt: Date) {
  const now = await aiDeviceNow(tx);
  if (expiresAt <= now) throw new BusinessActionConfirmationError("not_found");
  return now;
}

async function audit(tx: Prisma.TransactionClient, row: Pick<BusinessActionConfirmation, "id" | "workspaceId" | "userId" | "capability" | "connectionId" | "inputDigest">,
  action: "PREPARED" | "CONFIRMED" | "REJECTED" | "CANCELLED" | "CONSUMED", surface?: Surface,
) {
  const terminal = action === "PREPARED" || action === "CANCELLED" || action === "CONSUMED";
  await insertAuditLog({
    workspaceId: row.workspaceId, userId: row.userId, actor: terminal ? "Operator terminal" : "Website member",
    actorType: "USER", actionType: `BUSINESS_ACTION_CONFIRMATION_${action}`, targetType: "BusinessActionConfirmation",
    targetId: row.id, summary: `Business action confirmation ${action.toLowerCase()}`,
    payload: {
      capability: row.capability,
      ...(action === "CONSUMED" && row.capability === PORTAL_BLOCKLIST_CONFIRMATION_TARGET.capability
        ? {} : { connectionId: row.connectionId }),
      ...(action === "PREPARED" ? { inputDigest: row.inputDigest } : {}),
      ...(isDedicated(surface) ? { surface: DEDICATED_AUDIT_SURFACE } : {}),
    },
  }, { client: tx });
}

/** Call inside the retried Serializable business transaction, after role, scope, object and version checks. */
export async function prepareBusinessActionConfirmation(
  tx: Prisma.TransactionClient, actor: ConfirmationActor, intent: ConfirmationIntent, summary: string, surface?: ConfirmationSurface,
  options?: PrepareOptions,
) {
  // An extra guard for code that runs inside a ticket binding. The host must still not use the generic issue for a bound operation.
  const host = ticketHost.getStore();
  if (host && matchesTicketActor(host, actor)) throw new BusinessActionConfirmationError("not_found");
  return prepareConfirmation(tx, actor, intent, summary, surface, options);
}

/**
 * The host has already locked and authorized the business operation on this transaction. It must be
 * Serializable, and the caller must retry it as a whole on a write conflict.
 */
export async function prepareTicket(
  tx: Prisma.TransactionClient, actor: ConfirmationActor, intent: ConfirmationIntent, options: Pick<PrepareOptions, "lock">,
) {
  const surface = ticketTerminalSurface(tx, actor);
  const parsed = ticketIntent.safeParse(intent);
  if (!surface || !parsed.success || options?.lock !== "pending_tickets" || !Object.hasOwn(options, "lock") || Reflect.ownKeys(options).length !== 1) {
    throw new BusinessActionConfirmationError("not_found");
  }
  await requireTicketRequester(tx, actor, parsed.data.approval);
  const result = await prepareConfirmation(tx, actor, parsed.data, "Review on the dedicated page.", surface, { lock: "pending_tickets" });
  return { ...result, surface: surface[dedicated].surface };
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

/** The trusted host appends its immutable binding in the same transaction as first preparation. */
export async function prepareCaseTermRenewalConfirmation(
  tx: Prisma.TransactionClient, actor: ConfirmationActor, binding: CaseTermRenewalConfirmationBinding,
  onCreated: (tx: Prisma.TransactionClient, confirmationRef: string) => Promise<void>,
) {
  const surface = caseTermRenewalSurface();
  if (typeof onCreated !== "function") throw new BusinessActionConfirmationError("not_found");
  return prepareConfirmation(tx, actor, caseTermRenewalIntent(binding), "Review the case term renewal.", surface, {
    lock: "pending_tickets",
    async onCreated(tx, ref) {
      await onCreated(tx, ref);
      requireCaseTermRenewalEnabled();
    },
  });
}

function requireContactBlockReviewEnabled() {
  if (process.env.HELM_CONTACT_BLOCK_REVIEW_DEDICATED_CONFIRMATION_ENABLED !== "true") {
    throw new BusinessActionConfirmationError("not_found");
  }
}

function contactBlockReviewIntent(operationKey: string, reviewDigest: string): ConfirmationIntent {
  if (typeof operationKey !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(operationKey) ||
      typeof reviewDigest !== "string" || !/^[a-f0-9]{64}$/u.test(reviewDigest)) {
    throw new BusinessActionConfirmationError("not_found");
  }
  return { operationKey, body: { reviewDigest }, approval: { kind: "presence" }, reauth: true };
}

function contactReviewWebsiteDeadlines(row: Pick<BusinessActionConfirmation, "status" | "expiresAt">) {
  const execution = row.status === "confirmed" || row.status === "consumed";
  return {
    prepareExpiresAt: execution ? null : row.expiresAt.toISOString(),
    executeExpiresAt: execution ? row.expiresAt.toISOString() : null,
  };
}

function contactReviewWebsiteSurface(
  qualify: ContactBlockReviewWebsiteQualification, record?: ContactBlockReviewWebsiteHooks["recordVerifiedConfirmation"],
): InternalSurface {
  requireContactBlockReviewEnabled();
  return {
    [internalSurface]: "contact_block_review",
    recordVerifiedConfirmation: record && ((tx, proof, inputDigest, deadlines) => record(tx, { ...proof, ...deadlines, inputDigest })),
    async websiteQualification(tx, ticket, row) {
      await requireInternalStanding(tx, ticket, "contact_block_review");
      if (!ticket.reauth || !row.status || !row.expiresAt) return false;
      const binding = await qualify(tx, {
        confirmationRef: ticket.confirmationRef, authSessionId: ticket.authSessionId,
        userId: ticket.userId, workspaceId: ticket.workspaceId, connectionId: row.connectionId,
        ...contactReviewWebsiteDeadlines({ status: row.status, expiresAt: row.expiresAt }),
      });
      return binding !== null && ticket.matchesIntent(contactBlockReviewIntent(binding.operationKey, binding.reviewDigest));
    },
  };
}

/** Trusted server preparation only. Keep the object binding and ticket in the caller's Serializable transaction. */
export async function prepareContactBlockReviewConfirmation(
  tx: Prisma.TransactionClient, actor: ConfirmationActor,
  operationKey: string, reviewDigest: string, host: ContactBlockReviewBindingHost,
) {
  requireContactBlockReviewEnabled();
  if (actor.route !== CONTACT_BLOCK_REVIEW_ROUTE || actor.capability !== CONTACT_BLOCK_REVIEW_CAPABILITY ||
      typeof host?.createBinding !== "function" || typeof host?.hasBinding !== "function") {
    throw new BusinessActionConfirmationError("not_found");
  }
  const surface: InternalSurface = {
    [internalSurface]: "contact_block_review",
    websiteQualification: async () => false,
  };
  return prepareConfirmation(
    tx, { ...actor, route: PRIVATE_CONTACT_BLOCK_REVIEW_ROUTE },
    contactBlockReviewIntent(operationKey, reviewDigest),
    "Request contact block review. Existing blocks remain effective.", surface, { lock: "pending_tickets" },
    async (row, created) => {
      const binding = {
        confirmationRef: row.id, userId: actor.userId, workspaceId: actor.workspaceId, connectionId: actor.connectionId,
        inputDigest: row.inputDigest, expiresAt: row.expiresAt.toISOString(),
      };
      if (created) await host.createBinding(tx, binding);
      if (await host.hasBinding(tx, binding) !== true) throw new BusinessActionConfirmationError("not_found");
      requireContactBlockReviewEnabled();
    },
  );
}

async function prepareConfirmation(
  tx: Prisma.TransactionClient, actor: ConfirmationActor, intent: ConfirmationIntent, summary: string,
  surface?: Surface, options?: PrepareOptions,
  bind?: (row: Pick<BusinessActionConfirmation, "id" | "inputDigest" | "expiresAt">, created: boolean) => Promise<void>,
) {
  requireSurface(actor, surface);
  const capability = isDedicated(surface) ? storedTicketCapability(surface[dedicated]) : actor.capability;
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
  const renewal = isInternal(surface) && surface[internalSurface] === "case_term_renewal";
  const where = { workspaceId_userId_operationKeyDigest: { userId: actor.userId, workspaceId: actor.workspaceId, operationKeyDigest } };
  const existing = renewal
    ? await tx.businessActionConfirmation.findUnique({ where, select: {
      id: true, connectionId: true, grantId: true, inputDigest: true, capability: true, route: true, status: true, expiresAt: true,
    } })
    : await tx.businessActionConfirmation.findUnique({ where });
  if (existing) {
    if (existing.connectionId !== actor.connectionId || existing.grantId !== grantId) throw new BusinessActionConfirmationError("not_found");
    if (existing.inputDigest !== inputDigest || existing.capability !== capability || existing.route !== actor.route) {
      throw new BusinessActionConfirmationError("idempotency_conflict");
    }
    await bind?.(existing, false);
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
  const data = {
    userId: actor.userId, workspaceId: actor.workspaceId, connectionId: actor.connectionId,
    capability, route: actor.route, operationKeyDigest, inputDigest, grantId, summary,
    reauth: intent.reauth, status: "pending",
    createdAt: writeTime, expiresAt: new Date(writeTime.getTime() + PENDING_MS),
  };
  const row = renewal
    ? await tx.businessActionConfirmation.create({ data, select: {
      id: true, workspaceId: true, userId: true, capability: true, connectionId: true, inputDigest: true, status: true, expiresAt: true,
    } })
    : await tx.businessActionConfirmation.create({ data });
  await options?.onCreated?.(tx, row.id);
  await bind?.(row, true);
  await audit(tx, isDedicated(surface) ? { ...row, capability: actor.capability } : row, "PREPARED", surface);
  // Roll back both rows if the create or audit write waited past authorization.
  return receipt(row, await authorizedTime(tx, authorizationExpiresAt));
}

const hostedWebsiteTicketSelect = {
  id: true, userId: true, workspaceId: true, connectionId: true, grantId: true,
  capability: true, route: true, inputDigest: true, reauth: true, status: true, expiresAt: true,
} as const satisfies Prisma.BusinessActionConfirmationSelect;

type WebsiteTicket = Prisma.BusinessActionConfirmationGetPayload<{ select: typeof hostedWebsiteTicketSelect }>;
type TicketSubject = Pick<ConfirmationActor, "userId" | "workspaceId"> & { connectionId?: string };

function findTicket(tx: Prisma.TransactionClient, subject: TicketSubject, ref: string, lock: boolean, surface?: Surface): Promise<BusinessActionConfirmation>;
function findTicket(tx: Prisma.TransactionClient, subject: TicketSubject, ref: string, lock: boolean, hosted: true): Promise<WebsiteTicket>;
async function findTicket(
  tx: Prisma.TransactionClient, subject: TicketSubject, ref: string, lock: boolean, mode?: true | Surface,
) {
  const { userId, workspaceId, connectionId } = subject;
  const target = mode !== true && isDedicated(mode) ? mode[dedicated] : undefined;
  if (target && !ticketRef.safeParse(ref).success) throw new BusinessActionConfirmationError("not_found");
  if (lock) {
    // Take the row lock before sampling the clock for a decision. A SQL UPDATE
    // that waits for a lock otherwise keeps its pre-wait UTC_TIMESTAMP().
    const connection = connectionId === undefined ? Prisma.empty : Prisma.sql`AND connectionId = ${connectionId}`;
    await tx.$queryRaw`SELECT id FROM BusinessActionConfirmation
      WHERE id = ${ref} AND userId = ${userId} AND workspaceId = ${workspaceId} ${connection} FOR UPDATE`;
  }
  const where = { id: ref, userId, workspaceId, connectionId };
  const row = mode === true
    ? await tx.businessActionConfirmation.findFirst({ where, select: hostedWebsiteTicketSelect })
    : await tx.businessActionConfirmation.findFirst({ where });
  if (!row) throw new BusinessActionConfirmationError("not_found");
  if (target) {
    if (!row.reauth || !matchesStoredTarget(target, row)) {
      throw new BusinessActionConfirmationError("not_found");
    }
    return { ...row, capability: target.capability };
  }
  if (row.capability.startsWith("ticket:")) throw new BusinessActionConfirmationError("not_found");
  return row;
}

function requireTicketAction(row: Pick<BusinessActionConfirmation, "route" | "capability">, actor: ConfirmationActor) {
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
  tx: Prisma.TransactionClient, website: WebsiteSession,
  row: WebsiteQualificationRow, surface?: Surface,
) {
  if (!surface?.websiteQualification) return;
  const ticket: WebsiteQualificationTicket = {
    confirmationRef: row.id, authSessionId: website.authSessionId, userId: row.userId, workspaceId: row.workspaceId, route: row.route,
    capability: row.capability, reauth: row.reauth, matchesIntent: intent => bindIntent(row, intent) === row.inputDigest,
  };
  const qualified = isInternal(surface) || isDedicated(surface)
    ? await surface.websiteQualification(tx, ticket, row)
    : await surface.websiteQualification!(tx, ticket);
  if (qualified !== true) throw new BusinessActionConfirmationError("not_found");
}

function requireSameWebsiteTicket(initial: WebsiteQualificationRow, current: WebsiteQualificationRow, surface?: Surface) {
  if (initial.id !== current.id || initial.userId !== current.userId || initial.workspaceId !== current.workspaceId ||
      (isDedicated(surface) && initial.operationKeyDigest !== current.operationKeyDigest) ||
      initial.inputDigest !== current.inputDigest || initial.route !== current.route ||
      initial.capability !== current.capability || initial.reauth !== current.reauth ||
      initial.connectionId !== current.connectionId || initial.grantId !== current.grantId ||
      (initial.route === PRIVATE_CONTACT_BLOCK_REVIEW_ROUTE &&
        (initial.status !== current.status || initial.expiresAt?.getTime() !== current.expiresAt?.getTime()))) {
    throw new BusinessActionConfirmationError("not_found");
  }
}

async function loadWebsiteTicket(website: WebsiteSession, ref: string, surface?: Surface) {
  const read = (tx: Prisma.TransactionClient, initial?: WebsiteTicket) =>
    rereadWebsiteTicket(tx, website, surface, () => findTicket(tx, website, ref, false, surface), initial);
  if (!surface?.websiteQualification) return read(db);
  const initial = await findTicket(db, website, ref, false, surface);
  requireSurface(initial, surface);
  return runWithWriteConflictRetry(() => db.$transaction(tx => read(tx, initial), TX));
}

async function rereadWebsiteTicket<T extends WebsiteTicket>(
  tx: Prisma.TransactionClient, website: WebsiteSession, surface: Surface | undefined,
  find: () => Promise<T>, initial?: WebsiteTicket,
) {
  if (initial) {
    await loadWebsiteSession(tx, website, await aiDeviceNow(tx));
    // Acquire host object locks before ticket locks, matching terminal consumption.
    await requireWebsiteQualification(tx, website, initial, surface);
  }
  const row = await find();
  requireSurface(row, surface);
  if (initial) requireSameWebsiteTicket(initial, row, surface);
  const now = await aiDeviceNow(tx);
  await loadWebsiteSession(tx, website, now);
  const { deviceLabel } = await connectionStanding(tx, row, now, surface, { grantId: row.grantId });
  return { row, now, deviceLabel };
}

async function loadHostedWebsiteTicket(
  host: WebsiteTransactionHost, website: WebsiteSession, ref: string, surface?: Surface,
) {
  // End the initial lookup before qualification so a Serializable host releases its ticket lock.
  const initial = await runWithWriteConflictRetry(() => host.transaction(tx => findTicket(tx, website, ref, false, true)));
  requireSurface(initial, surface);
  return runWithWriteConflictRetry(() => host.transaction(tx =>
    rereadWebsiteTicket(tx, website, surface, () => findTicket(tx, website, ref, false, true), initial)));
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

const WEBSITE_LIST_LIMIT = 6;
const WEBSITE_SCAN_LIMIT = 24;
type ConfirmationWebsiteCursor = { createdAt: string; operationKeyDigest: string };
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

function parseWebsiteCursor(cursor?: ConfirmationWebsiteCursor) {
  if (!cursor) return undefined;
  const before = new Date(cursor.createdAt);
  if (!Number.isFinite(before.getTime()) || before.toISOString() !== cursor.createdAt
    || !/^[a-f0-9]{64}$/u.test(cursor.operationKeyDigest)) throw new BusinessActionConfirmationError("not_found");
  return before;
}

const websiteCandidateColumns = {
  id: true, userId: true, workspaceId: true, connectionId: true, grantId: true, capability: true, route: true,
  operationKeyDigest: true, reauth: true, inputDigest: true,
} as const;
type WebsiteCandidate = Pick<BusinessActionConfirmation, keyof typeof websiteCandidateColumns>;

function websiteDiscoveryRefusal(error: unknown) {
  return error instanceof BusinessActionConfirmationError &&
    (error.code === "not_found" || error.code === "reauthentication_required");
}

async function scanWebsiteTickets(
  tx: Prisma.TransactionClient, website: WebsiteSession, action: Pick<ConfirmationActor, "route" | "capability">,
  now: Date, cursor?: ConfirmationWebsiteCursor, before?: Date,
) {
  const connections = await tx.memberAgentConnection.findMany({
    where: { workspaceId: website.workspaceId, userId: website.userId, clientType: OPERATOR_CLI_CLIENT_TYPE,
      resourceType: BUSINESS_ACTION_RESOURCE, status: ACTION_APPROVED, claimDeadlineAt: { gt: now } },
    select: { id: true },
  });
  if (!connections.length) return [];

  return tx.businessActionConfirmation.findMany({
    where: { connectionId: { in: connections.map(connection => connection.id) },
      userId: website.userId, workspaceId: website.workspaceId, route: action.route, capability: action.capability,
      reauth: true, status: "pending", expiresAt: { gt: now }, createdAt: { gte: new Date(now.getTime() - PENDING_MS), lte: now },
      ...(cursor && before ? { OR: [{ createdAt: { lt: before } },
        { createdAt: before, operationKeyDigest: { lt: cursor.operationKeyDigest } }] } : {}) },
    orderBy: [{ createdAt: "desc" }, { operationKeyDigest: "desc" }],
    take: WEBSITE_SCAN_LIMIT + 1,
    select: { ...websiteCandidateColumns, createdAt: true, expiresAt: true, summary: true },
  });
}

type WebsiteListCandidate = Awaited<ReturnType<typeof scanWebsiteTickets>>[number];

async function pageWebsiteTickets<T extends { expiresAt: Date }>(
  tx: Prisma.TransactionClient, tickets: WebsiteListCandidate[], project: (ticket: WebsiteListCandidate) => Promise<T | null>,
) {
  const visible: T[] = [];
  let examined = 0;
  for (const ticket of tickets.slice(0, WEBSITE_SCAN_LIMIT)) {
    examined++;
    if (!/^c[a-z0-9]{24}$/u.test(ticket.id)) continue;
    try {
      const item = await project(ticket);
      if (item) visible.push(item);
      if (visible.length === WEBSITE_LIST_LIMIT) break;
    } catch (error) {
      if (!websiteDiscoveryRefusal(error)) throw error;
    }
  }
  const returnedAt = await aiDeviceNow(tx);
  // Continue from the last examined row, even if none could be shown.
  const last = examined < tickets.length ? tickets[examined - 1] : null;
  return {
    items: visible.filter(item => item.expiresAt > returnedAt).map(item => ({ ...item, expiresAt: item.expiresAt.toISOString() })),
    nextCursor: last ? { createdAt: last.createdAt.toISOString(), operationKeyDigest: last.operationKeyDigest } : null,
  };
}

/** Protected website discovery. The owning host qualifies the session against its current registration.
 * Opening an individual ticket still requalifies the complete intent and password proof.
 */
export function listQcDrawConfirmationsForWebsite(
  website: WebsiteSession,
  qualify: (tx: Prisma.TransactionClient, website: WebsiteSession) => Promise<boolean>,
  cursor?: ConfirmationWebsiteCursor,
) {
  const surface = qcDrawSurface();
  const before = parseWebsiteCursor(cursor);
  return runWithWriteConflictRetry(() => db.$transaction(async tx => {
    await loadWebsiteSession(tx, website, await aiDeviceNow(tx));
    await requireInternalStanding(tx, website);
    if (await qualify(tx, website) !== true) throw new BusinessActionConfirmationError("not_found");

    const now = await aiDeviceNow(tx);
    const session = await loadWebsiteSession(tx, website, now);
    const tickets = await scanWebsiteTickets(tx, website, { route: QC_DRAW_ROUTE, capability: QC_DRAW_SCOPE }, now, cursor, before);
    return pageWebsiteTickets(tx, tickets, async ticket => {
      const summary = projectQcDrawWebsiteSummary(ticket.summary);
      if (!summary) return null;
      requireSurface(ticket, surface);
      const { authorizationExpiresAt } = await connectionStanding(tx, ticket, now, surface, { grantId: ticket.grantId });
      return { confirmationRef: ticket.id, ...summary,
        expiresAt: new Date(Math.min(ticket.expiresAt.getTime(), authorizationExpiresAt.getTime(), session.expiresAt.getTime())) };
    });
  }, TX));
}

type ExternalWebsiteDiscoverySurface = ConfirmationSurface & Pick<ConfirmationActor, "route" | "capability"> & {
  websiteQualification: NonNullable<ConfirmationSurface["websiteQualification"]>;
};

function requireExternalWebsiteDiscovery(surface: ExternalWebsiteDiscoverySurface) {
  requireSurface(surface);
  const registered = getRegisteredExternalMemberSurface(surface.externalMemberSurface)?.guardedBusinessActionCredential;
  if (!surface.route || !registered?.capabilities.includes(surface.capability) ||
      typeof surface.websiteQualification !== "function" || !readBusinessActionConfig()) {
    throw new BusinessActionConfirmationError("not_found");
  }
}

async function readExternalWebsiteCandidate(
  website: WebsiteSession, surface: ExternalWebsiteDiscoverySurface, initial: WebsiteCandidate,
) {
  if (initial.route !== surface.route || initial.capability !== surface.capability ||
      initial.userId !== website.userId || initial.workspaceId !== website.workspaceId || !initial.reauth || !initial.grantId) return null;
  return runWithWriteConflictRetry(() => db.$transaction(async tx => {
    await loadWebsiteSession(tx, website, await aiDeviceNow(tx));
    // Acquire host object locks before reading confirmation rows in this transaction.
    await requireWebsiteQualification(tx, website, initial, surface);
    const ticket = await tx.businessActionConfirmation.findUnique({
      where: { id: initial.id, userId: website.userId, workspaceId: website.workspaceId },
      select: { ...websiteCandidateColumns, status: true, expiresAt: true },
    });
    if (!ticket) return null;
    requireSameWebsiteTicket(initial, ticket);
    const checkedAt = await aiDeviceNow(tx);
    if (ticket.status !== "pending" || ticket.expiresAt <= checkedAt ||
        ticket.operationKeyDigest !== initial.operationKeyDigest) return null;
    const session = await loadWebsiteSession(tx, website, checkedAt);
    const { deviceLabel, authorizationExpiresAt } = await connectionStanding(tx, ticket, checkedAt, surface, { grantId: ticket.grantId });
    return { confirmationRef: ticket.id, deviceLabel,
      expiresAt: new Date(Math.min(ticket.expiresAt.getTime(), authorizationExpiresAt.getTime(), session.expiresAt.getTime())) };
  }, TX));
}

/** Invoke with the authenticated website session and a fixed action from server composition.
 * The host must authorize the ticket's current object and intent inside its qualification callback.
 */
export async function listExternalBusinessActionConfirmationsForWebsite(
  website: WebsiteSession, surface: ExternalWebsiteDiscoverySurface, cursor?: ConfirmationWebsiteCursor,
) {
  const before = parseWebsiteCursor(cursor);
  requireExternalWebsiteDiscovery(surface);

  const now = await aiDeviceNow(db);
  await loadWebsiteSession(db, website, now);
  // Prefetch without a transaction so the host can take its object lock before confirmation rows.
  const tickets = await scanWebsiteTickets(db, website, surface, now, cursor, before);
  const page = await pageWebsiteTickets(db, tickets, ticket => readExternalWebsiteCandidate(website, surface, ticket));
  await loadWebsiteSession(db, website, await aiDeviceNow(db));
  return page;
}

/** Resolve a protected website selection by the original operation key.
 * The session and fixed action must come from server composition. The host qualifies the current object and intent.
 */
export async function findExternalBusinessActionConfirmationForWebsite(
  website: WebsiteSession, surface: ExternalWebsiteDiscoverySurface, operationKey: string,
) {
  requireExternalWebsiteDiscovery(surface);
  if (typeof operationKey !== "string" || !operationKey) throw new BusinessActionConfirmationError("not_found");
  try {
    await loadWebsiteSession(db, website, await aiDeviceNow(db));
    const operationKeyDigest = digestAiDeviceSecret(operationKey);
    const initial = await db.businessActionConfirmation.findUnique({
      where: { workspaceId_userId_operationKeyDigest: {
        workspaceId: website.workspaceId, userId: website.userId, operationKeyDigest,
      } },
      select: { ...websiteCandidateColumns, status: true },
    });
    if (!initial || initial.status !== "pending" || !/^c[a-z0-9]{24}$/u.test(initial.id)) {
      throw new BusinessActionConfirmationError("not_found");
    }
    const selected = await readExternalWebsiteCandidate(website, surface, initial);
    const now = await aiDeviceNow(db);
    if (!selected || selected.expiresAt <= now) throw new BusinessActionConfirmationError("not_found");
    await loadWebsiteSession(db, website, now);
    return { confirmationRef: selected.confirmationRef };
  } catch (error) {
    if (websiteDiscoveryRefusal(error)) throw new BusinessActionConfirmationError("not_found");
    throw error;
  }
}

export async function readCaseTermRenewalConfirmationForWebsite(
  website: WebsiteSession, ref: string, qualify: CaseTermRenewalConfirmationQualification,
  host: CaseTermRenewalWebsiteTransactionHost,
) {
  if (typeof qualify !== "function" || typeof host?.transaction !== "function") {
    throw new BusinessActionConfirmationError("not_found");
  }
  const { row, now, deviceLabel } = await loadHostedWebsiteTicket(host, website, ref, caseTermRenewalSurface(qualify));
  return { ...receipt(row, now), capability: row.capability, reauth: row.reauth, deviceLabel };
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

const ticketDecision = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("confirm"), password: z.string().min(1).max(256) }),
  z.strictObject({ kind: z.literal("reject") }),
]);

/**
 * The host verifies the session-bound view and rebuilds the current intent under its business locks.
 * Core opens and retries the transactions here. See TicketHost.qualify for what the host must check.
 */
export async function decideTicket(website: WebsiteSession, ref: string, decision: Decision, view: string) {
  const host = ticketHost.getStore();
  const qualify = host?.qualify;
  const parsed = ticketDecision.safeParse(decision);
  const session = ticketWebsite.safeParse(website);
  if (!host || typeof qualify !== "function" || !session.success || !parsed.success || !ticketDigest.safeParse(view).success) {
    throw new BusinessActionConfirmationError("not_found");
  }
  return decideWebsiteConfirmation(session.data, ref, parsed.data, {
    [dedicated]: host,
    async websiteQualification(tx, { matchesIntent, ...ticket }, row) {
      const intent = ticketIntent.safeParse(await qualify(tx, {
        ...ticket, view, connectionId: row.connectionId, grantId: row.grantId,
      }));
      if (!intent.success || digestAiDeviceSecret(intent.data.operationKey) !== row.operationKeyDigest || !matchesIntent(intent.data)) return false;
      await requireTicketRequester(tx, row, intent.data.approval);
      return true;
    },
  });
}

export async function decideQcDrawConfirmationForWebsite(
  website: WebsiteSession, ref: string, decision: Decision, qualify: QcDrawConfirmationQualification,
) {
  return decideWebsiteConfirmation(website, ref, decision, qcDrawSurface(qualify));
}

/** Core verifies the Password session and writes the host proof on the same transaction as the decision. */
export async function decideSeatRosterConfirmationForWebsite(
  website: WebsiteSession, ref: string, decision: Decision, hooks: SeatRosterWebsiteConfirmationHooks,
  host?: SeatRosterWebsiteTransactionHost,
) {
  if (typeof hooks?.qualify !== "function" || typeof hooks.recordVerifiedConfirmation !== "function"
    || (host !== undefined && typeof host?.transaction !== "function")) {
    throw new BusinessActionConfirmationError("not_found");
  }
  return decideWebsiteConfirmation(website, ref, decision, seatRosterSurface(hooks.qualify, hooks.recordVerifiedConfirmation), host);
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

/** Core verifies the web session and fresh password; the named host binds the approved business intent. */
export async function decideCaseTermRenewalConfirmationForWebsite(
  website: WebsiteSession, ref: string, decision: Decision, hooks: CaseTermRenewalWebsiteConfirmationHooks,
  host: CaseTermRenewalWebsiteTransactionHost,
) {
  if (typeof hooks?.qualify !== "function" || typeof hooks.recordVerifiedConfirmation !== "function" ||
    typeof host?.transaction !== "function") throw new BusinessActionConfirmationError("not_found");
  return decideWebsiteConfirmation(website, ref, decision, caseTermRenewalSurface(hooks.qualify, hooks.recordVerifiedConfirmation), host);
}

export async function readContactBlockReviewConfirmationForWebsite(
  website: WebsiteSession, ref: string, qualify: ContactBlockReviewWebsiteQualification, host: WebsiteTransactionHost,
) {
  if (typeof qualify !== "function" || typeof host?.transaction !== "function") throw new BusinessActionConfirmationError("not_found");
  const { row, now } = await loadHostedWebsiteTicket(host, website, ref, contactReviewWebsiteSurface(qualify));
  return { confirmationRef: row.id, state: stateOf(row, now), ...contactReviewWebsiteDeadlines(row) };
}

export async function decideContactBlockReviewConfirmationForWebsite(
  website: WebsiteSession, ref: string, decision: Decision, hooks: ContactBlockReviewWebsiteHooks, host: WebsiteTransactionHost,
) {
  if (typeof hooks?.qualify !== "function" || typeof hooks.recordVerifiedConfirmation !== "function" ||
      typeof host?.transaction !== "function") throw new BusinessActionConfirmationError("not_found");
  const { confirmationRef, state, expiresAt } = await decideWebsiteConfirmation(
    website, ref, decision, contactReviewWebsiteSurface(hooks.qualify, hooks.recordVerifiedConfirmation), host,
  );
  return { confirmationRef, state, prepareExpiresAt: state === "confirmed" ? null : expiresAt, executeExpiresAt: state === "confirmed" ? expiresAt : null };
}

// Recheck after the host acquired the delivery lock, without opening a second connection.
export async function requireActivationClaim(tx: Prisma.TransactionClient, website: WebsiteSession, ref: string) {
  const row = await findTicket(tx, website, ref, true);
  if (row.capability !== "account.member-activation.issue" || row.status !== "consumed" ||
      row.confirmedSessionId !== website.authSessionId || !row.reauth || !row.passwordVerifiedAt) {
    throw new BusinessActionConfirmationError("not_found");
  }
  const now = await aiDeviceNow(tx);
  await loadWebsiteSession(tx, website, now);
  await connectionStanding(tx, row, now, undefined, {grantId:row.grantId});
}

export function confirmPrivateCredential(website: WebsiteSession, ref:string, password:string, capability:string, check:(tx:Prisma.TransactionClient)=>Promise<void>) {
  return decideWebsiteConfirmation(website,ref,{kind:"confirm",password},undefined,undefined,{capability,check});
}

async function decideWebsiteConfirmation(
  website: WebsiteSession, ref: string, decision: Decision, surface?: Surface, host?: WebsiteTransactionHost, credential?: {capability:string;check:(tx:Prisma.TransactionClient)=>Promise<void>},
) {
  const { row: preview, now: previewedAt } = await (host ? loadHostedWebsiteTicket(host, website, ref, surface) : loadWebsiteTicket(website, ref, surface));
  const sensitive = ["account.member.reset-password","account.member-activation.issue"].includes(preview.capability);
  if (decision.kind === "confirm" && (sensitive ? !preview.reauth || credential?.capability !== preview.capability : credential !== undefined))
    throw new BusinessActionConfirmationError("not_found");
  requireState(preview, "pending", previewedAt);
  const verifiedAt = decision.kind === "confirm" && preview.reauth ? await aiDeviceNow(db) : null;
  const proof = verifiedAt ? await verifyWebsitePassword(website, decision, verifiedAt) : null;
  const decide = async (tx: Prisma.TransactionClient) => {
    if (surface?.websiteQualification) {
      await loadWebsiteSession(tx, website, await aiDeviceNow(tx));
      await requireWebsiteQualification(tx, website, preview, surface);
    }
    const row = await (host ? findTicket(tx, website, ref, true, true) : findTicket(tx, website, ref, true, surface));
    requireSurface(row, surface);
    if (surface?.websiteQualification) requireSameWebsiteTicket(preview, row, surface);
    const now = await aiDeviceNow(tx);
    const session = await loadWebsiteSession(tx, website, now);
    const { passwordSetAt, authorizationExpiresAt } = await connectionStanding(tx, row, now, surface, { grantId: row.grantId });
    requireState(row, "pending", now);
    if (decision.kind === "confirm" && row.reauth && !devicePasswordProofMatches(proof, website.userId, passwordSetAt, now)) {
      throw new BusinessActionConfirmationError("reauthentication_required");
    }
    if (credential) await credential.check(tx);
    const deadline = session.expiresAt < authorizationExpiresAt ? session.expiresAt : authorizationExpiresAt;
    const executeDeadline = isInternal(surface) && surface[internalSurface] === "contact_block_review"
      ? Prisma.sql`LEAST(DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 5 MINUTE), ${deadline})`
      : Prisma.sql`DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 5 MINUTE)`;
    const count = decision.kind === "confirm"
      ? await tx.$executeRaw`UPDATE BusinessActionConfirmation
          SET status = 'confirmed', confirmedAt = UTC_TIMESTAMP(3), expiresAt = ${executeDeadline},
              confirmedSessionId = ${website.authSessionId}, method = 'website',
              passwordVerifiedAt = ${verifiedAt}, passwordSetAt = ${row.reauth ? passwordSetAt : null}
          WHERE id = ${ref} AND status = 'pending' AND expiresAt > UTC_TIMESTAMP(3) AND ${deadline} > UTC_TIMESTAMP(3)`
      : await tx.$executeRaw`UPDATE BusinessActionConfirmation SET status = 'rejected'
          WHERE id = ${ref} AND status = 'pending' AND expiresAt > UTC_TIMESTAMP(3) AND ${deadline} > UTC_TIMESTAMP(3)`;
    requireOne(count);
    const where = { id: ref };
    const decided = host
      ? await tx.businessActionConfirmation.findUniqueOrThrow({ where, select: { id: true, status: true, expiresAt: true, confirmedAt: true } })
      : await tx.businessActionConfirmation.findUniqueOrThrow({ where });
    if (decision.kind === "confirm" && isInternal(surface) && surface[internalSurface] !== "call_quality_draw") {
      if (!surface.recordVerifiedConfirmation || !verifiedAt || !decided.confirmedAt || !row.reauth) {
        throw new BusinessActionConfirmationError("reauthentication_required");
      }
      await surface.recordVerifiedConfirmation(tx, {
        confirmationRef: row.id, authSessionId: website.authSessionId, userId: row.userId, workspaceId: row.workspaceId,
        connectionId: row.connectionId, grantId: row.grantId, confirmedAt: decided.confirmedAt,
        passwordVerifiedAt: verifiedAt, passwordSetAt,
      }, row.inputDigest, { prepareExpiresAt: row.expiresAt.toISOString(), executeExpiresAt: decided.expiresAt.toISOString() });
      // A host write may wait. Honor the confirmed ticket, session and grant only while all three remain current.
      if (surface[internalSurface] === "seat_roster") seatRosterSurface();
      else if (surface[internalSurface] === "contact_block_review") requireContactBlockReviewEnabled();
      else if (surface[internalSurface] === "portal_blocklist") portalBlocklistSurface();
      else requireCaseTermRenewalEnabled();
      const finishedAt = await aiDeviceNow(tx);
      await loadWebsiteSession(tx, website, finishedAt);
      await connectionStanding(tx, row, finishedAt, surface, { grantId: row.grantId });
      requireState(decided, "confirmed", finishedAt);
    }
    await audit(tx, row, decision.kind === "confirm" ? "CONFIRMED" : "REJECTED", surface);
    return receipt(decided, now);
  };
  return runWithWriteConflictRetry(() => host ? host.transaction(decide) : db.$transaction(decide, TX));
}

async function verifyWebsitePassword(website: WebsiteSession, decision: Decision, now: Date) {
  if (decision.kind !== "confirm" || !decision.password) throw new BusinessActionConfirmationError("reauthentication_required");
  try {
    return await verifyDeviceConfirmationPassword({
      userId: website.userId, authSessionId: website.authSessionId, password: decision.password, stampSession: true, now,
    });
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
  const target = surface ?? ticketTerminalSurface(tx, actor);
  requireSurface(actor, target);
  const row = await findTicket(tx, actor, ref, true, target);
  requireSurface(row, target);
  requireTicketAction(row, actor);
  const now = await aiDeviceNow(tx);
  const { authorizationExpiresAt } = await connectionStanding(tx, row, now, target, terminalGrant(actor, target, row));
  requireState(row, "pending", now);
  const deadline = target ? Prisma.sql`AND ${authorizationExpiresAt} > UTC_TIMESTAMP(3)` : Prisma.empty;
  if (isDedicated(target)) await audit(tx, row, "CANCELLED", target);
  requireOne(await tx.$executeRaw`UPDATE BusinessActionConfirmation SET status = 'cancelled'
    WHERE id = ${ref} AND status = 'pending' AND expiresAt > UTC_TIMESTAMP(3) ${deadline}`);
  return { ...receipt(row, now), state: "cancelled" as const };
}

type BeforeConsume = (tx: Prisma.TransactionClient, confirmationRef: string) => Promise<void>;

/** Execute only after business replay and fresh authorization checks, in the SAME transaction as the business write. */
export async function consumeBusinessActionConfirmation(
  tx: Prisma.TransactionClient, actor: ConfirmationActor, ref: string, intent: ConfirmationIntent, surface?: ConfirmationSurface,
  options?: { beforeConsume: BeforeConsume },
) {
  return consumeConfirmation(tx, actor, ref, intent, surface ?? ticketTerminalSurface(tx, actor), options?.beforeConsume);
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

export type PortalBlocklistRemovalConsumptionProof = Readonly<VerifiedWebsiteConfirmationProof & {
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

export type ContactBlockReviewConsumptionProof = Readonly<VerifiedWebsiteConfirmationProof & {
  inputDigest: string;
  executeExpiresAt: string;
}>;

/** The trusted host must lock and qualify the original case first and commit business and consumption together. */
export async function consumeContactBlockReviewConfirmation(
  tx: Prisma.TransactionClient, actor: ConfirmationActor, ref: string,
  binding: Readonly<{ operationKey: string; reviewDigest: string }>,
  verifyProof: (tx: Prisma.TransactionClient, proof: ContactBlockReviewConsumptionProof) => Promise<boolean>,
) {
  requireContactBlockReviewEnabled();
  if (actor.route !== CONTACT_BLOCK_REVIEW_ROUTE || actor.capability !== CONTACT_BLOCK_REVIEW_CAPABILITY ||
      typeof verifyProof !== "function") throw new BusinessActionConfirmationError("not_found");
  const surface: InternalSurface = {
    [internalSurface]: "contact_block_review",
    websiteQualification: async () => false,
  };
  const subject = { ...actor, route: PRIVATE_CONTACT_BLOCK_REVIEW_ROUTE };
  const { row, inputDigest } = await lockConsumptionTicket(
    tx, subject, ref, contactBlockReviewIntent(binding.operationKey, binding.reviewDigest), surface,
  );
  const { confirmedAt, confirmedSessionId, passwordVerifiedAt, passwordSetAt } = row;
  if (!confirmedAt || !confirmedSessionId || !passwordVerifiedAt || passwordVerifiedAt > confirmedAt ||
      await verifyProof(tx, {
        confirmationRef: row.id, userId: row.userId, workspaceId: row.workspaceId, connectionId: row.connectionId,
        grantId: row.grantId, authSessionId: confirmedSessionId, confirmedAt, passwordVerifiedAt, passwordSetAt,
        inputDigest, executeExpiresAt: row.expiresAt.toISOString(),
      }) !== true) throw new BusinessActionConfirmationError("not_found");

  // The final conditional update also fences a wait while writing the audit.
  await audit(tx, row, "CONSUMED");
  const deadline = await consumptionDeadline(tx, row, subject, surface);
  requireOne(await tx.$executeRaw`UPDATE BusinessActionConfirmation SET status = 'consumed'
    WHERE id = ${row.id} AND status = 'confirmed' AND expiresAt > UTC_TIMESTAMP(3) AND ${deadline} > UTC_TIMESTAMP(3)`);
  return { confirmationRef: row.id, confirmedAt: confirmedAt.toISOString(), method: "website" as const };
}

type RenewalConsumptionProof = Readonly<{
  confirmationRef: string;
  userId: string;
  workspaceId: string;
  connectionId: string;
  grantId: string;
  authSessionId: string;
  confirmedAt: Date;
  inputDigest: string;
}>;

type VerifyRenewalConsumption = (tx: Prisma.TransactionClient, proof: RenewalConsumptionProof) => Promise<boolean>;

/** The host locks and validates the original business plan before calling, then verifies its persisted website proof. */
export async function consumeCaseTermRenewalConfirmation(
  tx: Prisma.TransactionClient, actor: ConfirmationActor, ref: string, binding: CaseTermRenewalConfirmationBinding,
  verifyProof: VerifyRenewalConsumption,
) {
  const surface = caseTermRenewalSurface();
  if (typeof verifyProof !== "function") throw new BusinessActionConfirmationError("not_found");
  return consumeConfirmation(tx, actor, ref, caseTermRenewalIntent(binding), surface, undefined, verifyProof);
}

type VerifyRenewalTargetDrift = (
  tx: Prisma.TransactionClient, proof: RenewalConsumptionProof,
) => Promise<"verified_target_drift" | null>;

/**
 * Server composition only. The host locks the business facts first and must prove
 * both the original website decision and material target drift in this transaction.
 * Return the outcome through the transaction boundary so the cancellation commits.
 */
export async function cancelStaleCaseTermRenewalConfirmation(
  tx: Prisma.TransactionClient, actor: ConfirmationActor, ref: string, binding: CaseTermRenewalConfirmationBinding,
  verifyTargetDrift: VerifyRenewalTargetDrift,
) {
  const surface = caseTermRenewalSurface();
  if (typeof verifyTargetDrift !== "function") throw new BusinessActionConfirmationError("not_found");
  const { row, inputDigest } = await lockConsumptionTicket(tx, actor, ref, caseTermRenewalIntent(binding), surface);
  const proof = renewalConsumptionProof(row, inputDigest);
  if (await verifyTargetDrift(tx, proof) !== "verified_target_drift") {
    throw new BusinessActionConfirmationError("not_found");
  }
  const deadline = await consumptionDeadline(tx, row, actor, surface);
  requireOne(await tx.$executeRaw`UPDATE BusinessActionConfirmation SET status = 'cancelled'
    WHERE id = ${row.id} AND status = 'confirmed' AND expiresAt > UTC_TIMESTAMP(3) AND ${deadline} > UTC_TIMESTAMP(3)`);
  await insertAuditLog({
    workspaceId: row.workspaceId, actor: "Case term renewal service", actorType: "SYSTEM",
    actionType: "BUSINESS_ACTION_CONFIRMATION_RENEWAL_INVALIDATED", targetType: "BusinessActionConfirmation",
    targetId: row.id, summary: "Confirmed term renewal target changed",
  }, { client: tx });
  return { confirmationRef: row.id, state: "cancelled" as const };
}

/** A terminal receipt shows historical ticket state only. It grants no new operation. */
export async function readCaseTermRenewalConfirmation(
  tx: Prisma.TransactionClient, actor: ConfirmationActor, ref: string,
) {
  const surface = caseTermRenewalSurface();
  requireSurface(actor, surface);
  const row = await findTicket(tx, actor, ref, false, true);
  requireSurface(row, surface);
  requireTicketAction(row, actor);
  const now = await aiDeviceNow(tx);
  await connectionStanding(tx, row, now, surface, terminalGrant(actor, surface, row));
  return receipt(row, now);
}

const batchTermResultCapability = "cases.term.result";
const batchTermTicketTarget = { route: "case_term_plan.execute", capability: "cases.term.manage" };
type BatchTermReader = Pick<ConfirmationActor, "userId" | "workspaceId" | "connectionId">;

type HistoricalBatchTermProof = Readonly<{
  confirmedSessionId: string;
  proofCheckedAt: Date;
  proofPasswordSetAt: Date | null;
  consumedAt: Date;
}>;
type AuthorizedBatchTermPlan = {
  confirmationRef: string;
  planDigest: string;
  // Supplied only from the locked frozen plan in browser-review state "confirmed".
  historicalBrowserProof?: HistoricalBatchTermProof;
};
const batchTermBrowserTicketSelect = {
  method: true, confirmedAt: true, confirmedSessionId: true, passwordVerifiedAt: true, passwordSetAt: true,
} as const satisfies Prisma.BusinessActionConfirmationSelect;

async function hasHistoricalBatchTermProof(
  tx: Prisma.TransactionClient, ref: string, subject: BatchTermReader,
  proof: HistoricalBatchTermProof, expiresAt: Date, now: Date,
) {
  const { confirmedSessionId, proofCheckedAt, proofPasswordSetAt, consumedAt } = proof;
  if (!confirmedSessionId || !(proofCheckedAt <= consumedAt && consumedAt < expiresAt && consumedAt <= now)) return false;
  const ticket = await tx.businessActionConfirmation.findUnique({ where: { id: ref }, select: batchTermBrowserTicketSelect });
  if (ticket?.method !== "website" || ticket.confirmedSessionId !== confirmedSessionId ||
      !ticket.confirmedAt || !ticket.passwordVerifiedAt ||
      !(proofCheckedAt <= ticket.passwordVerifiedAt && ticket.passwordVerifiedAt <= ticket.confirmedAt && ticket.confirmedAt <= consumedAt) ||
      (ticket.passwordSetAt?.getTime() ?? null) !== (proofPasswordSetAt?.getTime() ?? null)) return false;
  const session = await tx.authSession.findUnique({
    where: { id: confirmedSessionId },
    select: { id: true, userId: true, activeWorkspaceId: true, providerType: true, revokedAt: true, expiresAt: true },
  });
  return session?.id === confirmedSessionId && session.userId === subject.userId && session.activeWorkspaceId === subject.workspaceId &&
    session.providerType === AUTH_SESSION_PROVIDER_TYPES.PASSWORD && consumedAt < session.expiresAt &&
    (session.revokedAt === null || consumedAt < session.revokedAt);
}

/** Unmounted D86 read. The host authorizes the original frozen plan in this same transaction. */
export async function readOriginalBatchTermConfirmation(
  tx: Prisma.TransactionClient,
  input: { enabled?: boolean; accessToken: string; operationKey: string },
  readAuthorizedPlan: (tx: Prisma.TransactionClient, subject: BatchTermReader, operationKey: string) =>
    Promise<AuthorizedBatchTermPlan | null>,
): Promise<{ state: State; expiresAt: string; settledBrowserProof?: true } | null> {
  if (input.enabled !== true || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(input.operationKey)) {
    return null;
  }
  const caller = await classifyBusinessActionAccessToken(input.accessToken, { client: tx });
  if (!caller.ok || caller.externalScope !== null || !caller.scopes.includes(batchTermResultCapability)) return null;

  const subject = { userId: caller.userId, workspaceId: caller.workspaceId, connectionId: caller.connectionId };
  const plan = await readAuthorizedPlan(tx, subject, input.operationKey);
  if (!plan || !/^[0-9a-f]{64}$/u.test(plan.planDigest) || !plan.confirmationRef || plan.confirmationRef.length > 191) return null;

  const operationKeyDigest = digestAiDeviceSecret(input.operationKey);
  const inputDigest = bindIntent(subject, {
    operationKey: input.operationKey,
    body: { action: "case_term_plan", planDigest: plan.planDigest },
    approval: { kind: "presence" },
    reauth: true,
  });
  const row = await tx.businessActionConfirmation.findUnique({
    where: { workspaceId_userId_operationKeyDigest: { workspaceId: subject.workspaceId, userId: subject.userId, operationKeyDigest } },
    select: {
      id: true, userId: true, workspaceId: true, connectionId: true, operationKeyDigest: true,
      inputDigest: true, route: true, capability: true, reauth: true, status: true, expiresAt: true,
    },
  });
  if (!row || row.id !== plan.confirmationRef || row.userId !== subject.userId || row.workspaceId !== subject.workspaceId ||
      row.connectionId !== subject.connectionId || row.operationKeyDigest !== operationKeyDigest || row.inputDigest !== inputDigest ||
      row.route !== batchTermTicketTarget.route || row.capability !== batchTermTicketTarget.capability || !row.reauth) return null;

  const now = await aiDeviceNow(tx);
  const current = await classifyBusinessActionAccessToken(input.accessToken, { client: tx, now });
  if (!current.ok || current.externalScope !== null || current.userId !== subject.userId || current.workspaceId !== subject.workspaceId ||
      current.connectionId !== subject.connectionId || current.grantId !== caller.grantId ||
      !current.scopes.includes(batchTermResultCapability)) return null;
  try {
    const state = stateOf(row, now);
    const result = { state, expiresAt: row.expiresAt.toISOString() };
    // This proves the historical browser binding, not that any business group succeeded.
    if (state === "consumed" && plan.historicalBrowserProof &&
        await hasHistoricalBatchTermProof(tx, row.id, subject, plan.historicalBrowserProof, row.expiresAt, now)) {
      return { ...result, settledBrowserProof: true };
    }
    return result;
  } catch (error) {
    if (error instanceof BusinessActionConfirmationError && error.code === "state_conflict") return null;
    throw error;
  }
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

const consumptionProofSelect = {
  method: true, confirmedAt: true, confirmedSessionId: true, passwordVerifiedAt: true, passwordSetAt: true,
} as const satisfies Prisma.BusinessActionConfirmationSelect;

type ConsumptionTicket = WebsiteTicket & Prisma.BusinessActionConfirmationGetPayload<{ select: typeof consumptionProofSelect }>;

async function consumptionDeadline(
  tx: Prisma.TransactionClient, row: ConsumptionTicket, actor: ConfirmationActor, surface?: Surface,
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

async function lockConsumptionTicket(
  tx: Prisma.TransactionClient, actor: ConfirmationActor, ref: string, intent: ConfirmationIntent, surface?: Surface,
) {
  requireSurface(actor, surface);
  const family = isInternal(surface) ? surface[internalSurface] : undefined;
  const renewal = family === "case_term_renewal";
  const row = renewal || family === "contact_block_review"
    ? {
      ...await findTicket(tx, actor, ref, true, true),
      ...await tx.businessActionConfirmation.findUniqueOrThrow({ where: { id: ref }, select: consumptionProofSelect }),
    }
    : await findTicket(tx, actor, ref, true, surface);
  requireSurface(row, surface);
  if (isDedicated(surface) && !ticketIntent.safeParse(intent).success) {
    throw new BusinessActionConfirmationError("binding_mismatch");
  }
  // Protected owner actions check standing before returning a binding mismatch.
  const originalDeadline = isInternal(surface) && surface[internalSurface] !== "call_quality_draw"
    ? await consumptionDeadline(tx, row, actor, surface)
    : undefined;
  const inputDigest = bindIntent(actor, intent);
  if (row.route !== actor.route || row.capability !== actor.capability || row.inputDigest !== inputDigest) {
    throw new BusinessActionConfirmationError("binding_mismatch");
  }
  if (isDedicated(surface)) await requireTicketRequester(tx, actor, intent.approval);
  return { row, inputDigest, renewal, deadline: originalDeadline ?? await consumptionDeadline(tx, row, actor, surface) };
}

function renewalConsumptionProof(row: ConsumptionTicket, inputDigest: string): RenewalConsumptionProof {
  if (!row.confirmedSessionId || !row.confirmedAt) throw new BusinessActionConfirmationError("not_found");
  return {
    confirmationRef: row.id, userId: row.userId, workspaceId: row.workspaceId, connectionId: row.connectionId,
    grantId: row.grantId, authSessionId: row.confirmedSessionId, confirmedAt: row.confirmedAt, inputDigest,
  };
}

async function consumeConfirmation(
  tx: Prisma.TransactionClient, actor: ConfirmationActor, ref: string, intent: ConfirmationIntent, surface?: Surface,
  beforeConsume?: BeforeConsume, verifyRenewalProof?: VerifyRenewalConsumption,
) {
  const { row, inputDigest, renewal, deadline: initialDeadline } = await lockConsumptionTicket(tx, actor, ref, intent, surface);
  let deadline = initialDeadline;
  if (renewal) {
    if (!verifyRenewalProof || !await verifyRenewalProof(tx, renewalConsumptionProof(row, inputDigest))) {
      throw new BusinessActionConfirmationError("not_found");
    }
    deadline = await consumptionDeadline(tx, row, actor, surface);
  }
  await beforeConsume?.(tx, row.id);
  if (isInternal(surface) && surface[internalSurface] === "call_quality_draw") {
    // A host write may have waited. Keep the same ticket lock and revalidate current standing and session.
    qcDrawSurface();
    if (bindIntent(actor, intent) !== inputDigest) throw new BusinessActionConfirmationError("binding_mismatch");
    deadline = await consumptionDeadline(tx, row, actor, surface);
  }
  if (isDedicated(surface)) await audit(tx, row, "CONSUMED", surface);
  requireOne(await tx.$executeRaw`UPDATE BusinessActionConfirmation SET status = 'consumed'
    WHERE id = ${ref} AND status = 'confirmed' AND expiresAt > UTC_TIMESTAMP(3) AND ${deadline} > UTC_TIMESTAMP(3)`);
  return { confirmationRef: row.id, confirmedAt: row.confirmedAt!.toISOString(), method: "website" as const };
}
