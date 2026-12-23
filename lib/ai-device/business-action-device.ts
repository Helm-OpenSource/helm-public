import "server-only";

import { Prisma } from "@prisma/client";
import { writeAuditLog } from "@/lib/audit";
import { db } from "@/lib/db";
import { runWithWriteConflictRetry } from "@/lib/db/conflict-aware-write";
import { getRegisteredExternalMemberSurface } from "@/lib/extensions/registry-contract";
import { OPERATOR_CLI_CLIENT_TYPE } from "@/lib/member-mcp/client-types";
import { decideDevicePairing, lookupDevicePairing, type PairingAccessCheck, type PairingFamily } from "./binding";
import {
  ACTION_APPROVED,
  ACTION_REQUESTED,
  BUSINESS_ACTION_ACCESS_TTL,
  BUSINESS_ACTION_RESOURCE,
  businessSessionEnd,
  readBusinessActionSessionLimits,
  type BusinessActionSessionLimits,
  businessActionDeviceSchemas,
  grantedBusinessCapabilities,
  mintBusinessActionSecret,
  readBusinessActionConfig,
  readBusinessActionPolicy,
  readStoredBusinessActionApproval,
  type BusinessActionPolicy,
} from "./business-action-contract";
import {
  AI_DEVICE_POLL_INTERVAL, digestAiDeviceSecret, storageAnswer, storageClassNotAfter, type AiDeviceStorageAnswer,
  type AiDeviceStorageClass,
} from "./device-contract";
import { aiDeviceNow } from "./device-clock";
import { findRefreshGrant, rotateDeviceGrant, sameGenerations } from "./grants";
import { AiDeviceError, createDevicePairing } from "./pairing";
import { readDeviceMemberStanding } from "./shared-device-standing";

const TX = { isolationLevel: Prisma.TransactionIsolationLevel.Serializable } as const;
const retries = { maxAttempts: 8, retryDelayMs: 50 } as const;
type ConnectionRow = Prisma.MemberAgentConnectionGetPayload<object>;
type Grant = Prisma.AiDeviceGrantGetPayload<object>;

export const businessActionStandingColumns = {
  id: true, userId: true, membershipId: true, workspaceId: true, clientType: true,
  resourceType: true, scopesJson: true, status: true, claimDeadlineAt: true, decidedAt: true,
} as const satisfies Prisma.MemberAgentConnectionSelect;
type StandingConnection = Prisma.MemberAgentConnectionGetPayload<{ select: typeof businessActionStandingColumns }>;

export type BusinessActionIdentity = {
  subjectId: string;
  membershipId: string;
  workspaceId: string;
  connectionId: string;
  audience: string;
  scopes: readonly string[];
};

// Pairing does not consume an approval. A decision made before the member
// rejoined is no longer current, including when ending a session on the website.
export async function resolveBusinessActionApprovalStanding(
  row: StandingConnection, now: Date,
  readMember: (scope: string | null) => ReturnType<typeof readDeviceMemberStanding> | Awaited<ReturnType<typeof readDeviceMemberStanding>>,
  expectedScope?: string | null,
) {
  if (row.resourceType !== BUSINESS_ACTION_RESOURCE || row.clientType !== OPERATOR_CLI_CLIENT_TYPE
    || row.status !== ACTION_APPROVED || !row.claimDeadlineAt || row.claimDeadlineAt <= now) return null;
  const approval = readStoredBusinessActionApproval(row.scopesJson);
  if (!approval || (expectedScope !== undefined && approval.externalScope !== expectedScope)) return null;
  const member = await readMember(approval.externalScope);
  if (!member || !row.decidedAt || row.decidedAt < member.generations.membershipJoinedAt) return null;
  return { member, approval, notAfter: row.claimDeadlineAt.getTime() };
}

export function readBusinessActionApprovalStanding(
  tx: Prisma.TransactionClient, row: StandingConnection, now: Date, expectedScope?: string | null,
) {
  return resolveBusinessActionApprovalStanding(row, now, (scope) => readDeviceMemberStanding(tx, row, scope), expectedScope);
}

export function readLiveBusinessActionApprovalScopes(
  { approval, member }: NonNullable<Awaited<ReturnType<typeof resolveBusinessActionApprovalStanding>>>,
  policy: BusinessActionPolicy,
) {
  const scopes = grantedBusinessCapabilities(approval.capabilities, policy);
  if (member.externalScope === null) return scopes;
  const offered = getRegisteredExternalMemberSurface(member.externalScope)?.businessActionCapabilities;
  return offered ? scopes.filter((id) => offered.includes(id)) : [];
}

// Credentials also require a live intersection of the granted capabilities.
// The credential lifecycle reads the persisted scope without choosing a business surface.
async function readBusinessActionCredentialStanding(
  tx: Prisma.TransactionClient, row: StandingConnection, audience: string, now: Date, expectedScope?: string | null,
) {
  const standing = await readBusinessActionApprovalStanding(tx, row, now, expectedScope);
  if (!standing) return null;
  const { member, notAfter } = standing;
  const policy = readBusinessActionPolicy(member.featureFlagsJson);
  if (!policy) return null;
  const scopes = readLiveBusinessActionApprovalScopes(standing, policy);
  if (scopes.length === 0) return null;
  const identity: BusinessActionIdentity = {
    subjectId: row.userId, membershipId: row.membershipId, workspaceId: row.workspaceId,
    connectionId: row.id, audience, scopes,
  };
  return { identity, externalScope: member.externalScope, notAfter, generations: member.generations };
}

async function readBusinessActionIssuanceStanding(
  tx: Prisma.TransactionClient, row: StandingConnection, audience: string, now: Date,
) {
  const standing = await readBusinessActionCredentialStanding(tx, row, audience, now);
  if (!standing || standing.externalScope === null) return standing;
  const check = getRegisteredExternalMemberSurface(standing.externalScope)?.guardedBusinessActionCredential?.check;
  if (check && await check(tx, { userId: row.userId, workspaceId: row.workspaceId, membershipId: row.membershipId }) !== true) return null;
  return standing;
}

// The public service boundary still defaults to internal standing. Only an
// extension's server composition can opt in by naming its registered surface.
export function readBusinessActionStanding(
  tx: Prisma.TransactionClient, row: StandingConnection, audience: string, now: Date, externalMemberSurface?: string,
) {
  return readBusinessActionCredentialStanding(tx, row, audience, now, externalMemberSurface ?? null);
}

export async function requestBusinessActionPairing(input: {
  deviceLabel: string; source: string | null; storageClass?: AiDeviceStorageClass; now?: Date;
}) {
  const config = readBusinessActionConfig();
  if (!config) throw new AiDeviceError("disabled");
  return createDevicePairing(config, () => mintBusinessActionSecret("poll"), { ...input, clientType: OPERATOR_CLI_CLIENT_TYPE });
}

export const BUSINESS_ACTION: PairingFamily = {
  config: readBusinessActionConfig,
  async approved(tx, row, audience, now) {
    const standing = await readBusinessActionCredentialStanding(tx, row, audience, now);
    return standing && { ...standing, approvalDeadline: new Date(standing.notAfter) };
  },
  // The business site reads these credentials in process; no introspection peer.
  bindReady: () => true,
  audit: {
    bound: "BUSINESS_ACTION_DEVICE_BOUND", rejected: "BUSINESS_ACTION_DEVICE_REJECTED",
    boundSummary: "确认业务操作终端配对", rejectedSummary: "拒绝业务操作终端配对",
  },
};

type BindingInput = Parameters<typeof lookupDevicePairing>[1];

/** Lets a deployed extension require support before opening its pairing surface. */
export const BUSINESS_ACTION_TRANSACTION_ACCESS_CHECK = true;

export function lookupBusinessActionPairing(input: BindingInput, checkAccess?: PairingAccessCheck) {
  return lookupDevicePairing(BUSINESS_ACTION, input, checkAccess);
}

export function bindBusinessActionPairing(input: BindingInput & { pairingId: string; password: string }, checkAccess?: PairingAccessCheck) {
  return decideDevicePairing(BUSINESS_ACTION, input, { kind: "bind", password: input.password }, checkAccess);
}

export function rejectBusinessActionPairing(input: BindingInput & { pairingId: string }, checkAccess?: PairingAccessCheck) {
  return decideDevicePairing(BUSINESS_ACTION, input, { kind: "reject" }, checkAccess);
}

export type BusinessActionGrantAnswer = {
  status: "claimed";
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  identity: BusinessActionIdentity;
} & AiDeviceStorageAnswer;

export type BusinessClaim = BusinessActionGrantAnswer | { status: "pending" | "expired" | "cancelled" };

// One live session per approval. The approval is not consumed: once a session
// has ended (expired, logged out, or invalidated by a password change or
// membership re-entry) a new password-confirmed pairing replaces its grant row,
// and the ended session's tokens can never match again.
export async function claimBusinessActionDevice(pollSecret: string, fixtureTime?: Date): Promise<BusinessClaim> {
  const config = readBusinessActionConfig();
  if (!config) throw new AiDeviceError("disabled");
  return runWithWriteConflictRetry(() => db.$transaction(async (tx): Promise<BusinessClaim> => {
    const pair = await tx.aiDevicePairing.findUnique({ where: { pollDigest: digestAiDeviceSecret(pollSecret) } });
    const now = await aiDeviceNow(tx, fixtureTime);
    if (!pair || pair.expiresAt <= now || pair.audience !== config.audience || pair.status === "claimed") return { status: "expired" };
    if (pair.status === "cancelled") return { status: "cancelled" };
    const delay = pair.lastPollAt ? AI_DEVICE_POLL_INTERVAL * 1000 - (now.getTime() - pair.lastPollAt.getTime()) : 0;
    if (delay > 0) throw new AiDeviceError("rate_limited", Math.ceil(delay / 1000));
    if (pair.status === "pending") {
      const changed = await tx.aiDevicePairing.updateMany({
        where: { id: pair.id, status: "pending", version: pair.version },
        data: { lastPollAt: now, version: { increment: 1 } },
      });
      if (changed.count !== 1) throw new AiDeviceError("state_conflict");
      return { status: "pending" };
    }
    return claimBoundBusinessActionPairInTx(tx, pair, config, now, fixtureTime);
  }, TX), retries);
}

// Issues the session for a pairing already bound on the website. Callers hold
// a Serializable transaction and have already checked the poll.
export async function claimBoundBusinessActionPairInTx(
  tx: Prisma.TransactionClient, pair: Prisma.AiDevicePairingGetPayload<object>,
  config: { audience: string } & BusinessActionSessionLimits, now: Date, fixtureTime?: Date,
): Promise<BusinessClaim> {
    if (pair.status !== "bound" || !pair.boundConnectionId) return { status: "expired" };
    const connection = await tx.memberAgentConnection.findUnique({ where: { id: pair.boundConnectionId } });
    const standing = connection && connection.version === pair.boundVersion && connection.clientType === pair.clientType
      ? await readBusinessActionIssuanceStanding(tx, connection, config.audience, now) : null;
    if (!connection || !standing || !sameGenerations(pair, standing.generations)) return { status: "expired" };
    const previous = await tx.aiDeviceGrant.findUnique({ where: { connectionId: connection.id } });
    // An idle session has ended even though its absolute limit is still ahead.
    const previousLive = previous && !previous.revokedAt && businessSessionEnd(previous, config) > now &&
      sameGenerations(previous, standing.generations);
    if (previousLive) throw new AiDeviceError("state_conflict");
    // The earliest of the configured absolute limit, the approval's end and a
    // declared Linux store's 24 hours; the idle limit applies on use.
    const expiresAt = new Date(Math.min(pair.createdAt.getTime() + config.sessionSeconds * 1000, standing.notAfter,
      storageClassNotAfter(pair.storageClass, pair.createdAt)));
    const expiresIn = Math.min(BUSINESS_ACTION_ACCESS_TTL, Math.floor((expiresAt.getTime() - now.getTime()) / 1000));
    if (expiresIn < 1) return { status: "expired" };
    const claimDeadline = Math.min(pair.expiresAt.getTime(), standing.notAfter);
    const writeTime = await aiDeviceNow(tx, fixtureTime);
    if (writeTime.getTime() >= claimDeadline) return { status: "expired" };
    // The conditional-update guard cannot see the caller's transaction, so this
    // is one statement whose own WHERE carries the pre-state.
    const paired = await tx.$executeRaw`UPDATE AiDevicePairing
      SET status = 'claimed', lastPollAt = ${now}, version = version + 1
      WHERE id = ${pair.id} AND status = 'bound' AND version = ${pair.version} AND expiresAt > ${writeTime}`;
    if (paired !== 1) throw new AiDeviceError("state_conflict");
    // Its retired refresh digests go with it (cascade).
    if (previous) await tx.aiDeviceGrant.delete({ where: { id: previous.id, version: previous.version } });
    const access = mintBusinessActionSecret("access");
    const refresh = mintBusinessActionSecret("refresh");
    await tx.aiDeviceGrant.create({ data: {
      connectionId: connection.id, connectionVersion: connection.version, audience: config.audience,
      accessDigest: access.digest, refreshDigest: refresh.digest, issuedAt: now, expiresAt,
      accessExpiresAt: new Date(now.getTime() + expiresIn * 1000), ...standing.generations,
    } });
    const { identity } = standing;
    await writeAuditLog({
      workspaceId: identity.workspaceId, userId: identity.subjectId, actor: "Operator terminal", actorType: "USER",
      actionType: "BUSINESS_ACTION_DEVICE_CLAIMED", targetType: "MemberAgentConnection", targetId: identity.connectionId,
      summary: "领取业务操作终端凭据",
      payload: { scopes: identity.scopes, replacedEndedSession: previous !== null, ...(pair.storageClass && { storageClass: pair.storageClass }) },
    }, { client: tx });
    // A write that waited on another transaction must not commit a claim
    // that expired while it was waiting.
    if ((await aiDeviceNow(tx, fixtureTime)).getTime() >= claimDeadline) throw new AiDeviceError("state_conflict");
    return {
      status: "claimed", accessToken: access.value, refreshToken: refresh.value, expiresIn, identity,
      ...storageAnswer(pair.storageClass, expiresAt),
    };
}

type BusinessRevokeReason = "device_logout" | "session_ended" | "refresh_reuse" | "membership_inactive";
// Only these also end the approval; the rest end the device session alone.
const APPROVAL_REVOKING: ReadonlySet<BusinessRevokeReason> = new Set(["refresh_reuse", "membership_inactive"]);

// Logging out on the device, or ending the session on the website, ends this
// device session only: the approval stays and the member pairs again with their
// password. A replayed refresh credential is treated as theft and also revokes
// the approval, as does the member leaving ACTIVE.
// A session whose grant is not revoked here stops at its next request, since
// every use re-reads the connection's status and version.
export async function endBusinessActionInTx(
  tx: Prisma.TransactionClient,
  row: ConnectionRow,
  input: { now: Date; reason: BusinessRevokeReason; by: { userId: string; name: string }; grant?: Grant; selfSessionRef?: string },
) {
  const { now, reason, by, grant } = input;
  if (grant) {
    await tx.aiDeviceGrant.update({
      where: { id: grant.id, version: grant.version, revokedAt: null },
      data: { revokedAt: now, version: { increment: 1 } },
    });
  }
  const approvalRevoked = APPROVAL_REVOKING.has(reason) && (row.status === ACTION_REQUESTED || row.status === ACTION_APPROVED);
  if (approvalRevoked) {
    await tx.memberAgentConnection.update({
      where: { id: row.id, status: row.status, version: row.version },
      data: { status: "revoked", revokedAt: now, revokedByUserId: by.userId, version: { increment: 1 } },
    });
  }
  return writeAuditLog({
    workspaceId: row.workspaceId, userId: by.userId, actor: by.name, actorType: "USER",
    actionType: "BUSINESS_ACTION_DEVICE_REVOKED", targetType: "MemberAgentConnection", targetId: row.id,
    summary: "撤销业务操作终端凭据", payload: { reason, approvalRevoked, ...(input.selfSessionRef && { selfSessionRef: input.selfSessionRef }) },
  }, { client: tx });
}

// Grants of another family are untouched.
async function revokeBusinessGrantInTx(tx: Prisma.TransactionClient, grant: Grant, now: Date, reason: "device_logout" | "refresh_reuse") {
  if (grant.revokedAt) return;
  const row = await tx.memberAgentConnection.findUnique({ where: { id: grant.connectionId } });
  if (row?.resourceType !== BUSINESS_ACTION_RESOURCE) return;
  await endBusinessActionInTx(tx, row, { now, reason, by: { userId: row.userId, name: "Operator terminal" }, grant });
}

// Runs in the transaction that takes the member out of ACTIVE. Pairing does
// not consume an approval, so without this a re-activated member (perhaps in
// another role) would pair again on it without anyone deciding again.
export async function revokeBusinessActionsOfDepartedMemberInTx(
  tx: Prisma.TransactionClient,
  input: { workspaceId: string; userId: string; by: { userId: string; name: string }; now: Date },
) {
  const rows = await tx.memberAgentConnection.findMany({ where: {
    workspaceId: input.workspaceId, userId: input.userId, resourceType: BUSINESS_ACTION_RESOURCE,
    status: { in: [ACTION_REQUESTED, ACTION_APPROVED] },
  } });
  for (const row of rows) await endBusinessActionInTx(tx, row, { now: input.now, reason: "membership_inactive", by: input.by });
  return rows.length;
}

// Live device sessions by connection, for the connection list.
export async function readLiveBusinessSessions(connectionIds: readonly string[], now: Date) {
  const limits = readBusinessActionSessionLimits();
  if (connectionIds.length === 0 || !limits) return {};
  const activeSince = new Date(now.getTime() - limits.idleSeconds * 1000);
  const issuedSince = new Date(now.getTime() - limits.sessionSeconds * 1000);
  // The settings list can predate a connection revocation. Read both states together.
  const grants = await db.$queryRaw<Pick<Grant, "connectionId" | "expiresAt" | "issuedAt" | "lastRefreshAt">[]>`
    SELECT deviceGrant.connectionId, deviceGrant.expiresAt, deviceGrant.issuedAt, deviceGrant.lastRefreshAt
    FROM AiDeviceGrant AS deviceGrant
    JOIN MemberAgentConnection AS connection ON connection.id = deviceGrant.connectionId
    WHERE deviceGrant.connectionId IN (${Prisma.join(connectionIds)})
      AND deviceGrant.revokedAt IS NULL AND deviceGrant.expiresAt > ${now}
      AND COALESCE(deviceGrant.lastRefreshAt, deviceGrant.issuedAt) > ${activeSince}
      AND deviceGrant.issuedAt > ${issuedSince}
      AND connection.resourceType = ${BUSINESS_ACTION_RESOURCE} AND connection.status = ${ACTION_APPROVED}
  `;
  // Shown as when the session ends if left alone: absolute end or idle cut-off, whichever is first.
  return Object.fromEntries(grants.map((grant) => [grant.connectionId, businessSessionEnd(grant, limits).toISOString()]));
}

export async function refreshBusinessActionDevice(token: string, fixtureTime?: Date): Promise<BusinessActionGrantAnswer | null> {
  const config = readBusinessActionConfig();
  if (!config) return null;
  return rotateDeviceGrant<BusinessActionIdentity>({
    audience: config.audience,
    standing: (tx, row, now) => readBusinessActionIssuanceStanding(tx, row, config.audience, now),
    ready: () => true,
    mint: mintBusinessActionSecret,
    accessTtl: BUSINESS_ACTION_ACCESS_TTL,
    idleSeconds: config.idleSeconds,
    sessionSeconds: config.sessionSeconds,
    revoke: revokeBusinessGrantInTx,
  }, token, fixtureTime);
}

export async function revokeBusinessActionDevice(token: string, now = new Date()) {
  await runWithWriteConflictRetry(() => db.$transaction(async (tx) => {
    const hit = await findRefreshGrant(tx, digestAiDeviceSecret(token));
    if (hit) await revokeBusinessGrantInTx(tx, hit.grant, now, "device_logout");
  }, TX), retries);
}

export type BusinessActionCaller = {
  userId: string;
  membershipId: string;
  workspaceId: string;
  connectionId: string;
  grantId: string;
  accessDigest: string;
  // A caller must explicitly authorize this registered surface before use.
  externalScope: string | null;
  // Capabilities approved for this connection and still offered, read now.
  scopes: readonly string[];
  expiresAt: Date;
};

export type BusinessActionAccessClassification =
  | ({ ok: true } & BusinessActionCaller)
  | { ok: false; code: "channel_disabled" | "token_invalid" | "token_expired" | "credential_revoked" | "standing_lost" };

// Says which member and connection an access credential belongs to, and what
// it may do right now. Read-only: it never writes. Pass the caller's business
// transaction as `client` so this decision and the action read one snapshot.
// Every call re-reads the grant, the connection (status, version, scopes), the
// membership, the password and membership generations and the workspace
// policy, so a revocation refuses the very next request. The caller must
// supply its own registered surface to accept an external approval.
export async function classifyBusinessActionAccessToken(
  accessToken: string,
  options: { client?: Prisma.TransactionClient; now?: Date; externalScope?: string } = {},
): Promise<BusinessActionAccessClassification> {
  const config = readBusinessActionConfig();
  if (!config) return { ok: false, code: "channel_disabled" };
  if (!businessActionDeviceSchemas.accessToken.safeParse(accessToken).success) return { ok: false, code: "token_invalid" };
  const reader: Prisma.TransactionClient = options.client ?? db;
  const accessDigest = digestAiDeviceSecret(accessToken);
  const grant = await reader.aiDeviceGrant.findUnique({
    where: { accessDigest },
    select: { id: true, audience: true, revokedAt: true, expiresAt: true, accessExpiresAt: true, issuedAt: true,
      lastRefreshAt: true, connectionId: true, connectionVersion: true, passwordSetAt: true, membershipJoinedAt: true },
  });
  if (!grant || grant.audience !== config.audience) return { ok: false, code: "token_invalid" };
  if (grant.revokedAt) return { ok: false, code: "credential_revoked" };
  const now = await aiDeviceNow(reader, options.now);
  // Today's limits apply to a session issued under longer ones.
  if (businessSessionEnd(grant, config) <= now || grant.accessExpiresAt <= now) return { ok: false, code: "token_expired" };
  const row = await reader.memberAgentConnection.findUnique({
    where: { id: grant.connectionId }, select: { ...businessActionStandingColumns, version: true },
  });
  if (!row || row.version !== grant.connectionVersion || row.status !== ACTION_APPROVED) return { ok: false, code: "credential_revoked" };
  const standing = await readBusinessActionCredentialStanding(reader, row, config.audience, now, options.externalScope ?? null);
  if (!standing || !sameGenerations(grant, standing.generations)) return { ok: false, code: "standing_lost" };
  const { identity } = standing;
  return {
    ok: true, userId: identity.subjectId, membershipId: identity.membershipId, workspaceId: identity.workspaceId,
    connectionId: identity.connectionId, grantId: grant.id, accessDigest,
    externalScope: standing.externalScope, scopes: identity.scopes,
    expiresAt: new Date(Math.min(grant.accessExpiresAt.getTime(), standing.notAfter)),
  };
}
