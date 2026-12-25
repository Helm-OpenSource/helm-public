import "server-only";

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { ActorType, MembershipStatus, Prisma, type AiDeviceGrant, type MemberAgentConnection, type Workspace, type WorkspaceRole } from "@prisma/client";
import { isWorkspaceAllowedForDeployment } from "@/lib/auth/deployment-entry";
import { externalScopeOf } from "@/lib/auth/external-member-scope";
import { writeAuditLog } from "@/lib/audit";
import { db } from "@/lib/db";
import { jsonStringify } from "@/lib/utils";
import {
  getRegisteredExternalMemberSurface,
  readRegisteredBusinessCapabilityLabel,
  type BusinessCapabilityLabelMember,
} from "@/lib/extensions/registry-contract";
import type { MemberObjectClassification } from "@/lib/member-gateway/types";
import { runWithWriteConflictRetry } from "@/lib/db/conflict-aware-write";
import {
  MEMBER_COLLABORATION_RESOURCE,
  SHARED_ACTIVE,
  SHARED_APPROVED,
  SHARED_BUSINESS_READ_RESOURCE,
  SHARED_REQUESTED,
  readOfferedSharedScopes,
  readSharedBusinessDestinationPolicies,
  readStoredSharedBusinessScopes,
  sharedApprovalInMembership,
  sharedScopeAllowedForRole,
  sharedScopesSchema,
} from "@/lib/ai-device/access-contract";
import {
  ACTION_APPROVED,
  ACTION_REQUESTED,
  BUSINESS_ACTION_APPROVAL_DAYS,
  BUSINESS_ACTION_EXTERNAL_APPROVAL_SCHEMA,
  BUSINESS_ACTION_RESOURCE,
  readBusinessActionAudience,
  readBusinessActionSessionLimits,
  readBusinessActionConfig,
  readBusinessActionPolicy,
  readStoredBusinessActionApproval,
  readStoredBusinessActionScopes,
  requestedCapabilitiesSchema,
} from "@/lib/ai-device/business-action-contract";
import {
  endBusinessActionInTx,
  readBusinessActionApprovalStanding,
  readLiveBusinessActionApprovalScopes,
  resolveBusinessActionApprovalStanding,
} from "@/lib/ai-device/business-action-device";
import { sameGenerations } from "@/lib/ai-device/grants";
import { aiDeviceNow } from "@/lib/ai-device/device-clock";
import { projectDeviceMemberStanding } from "@/lib/ai-device/shared-device-standing";
import { BUSINESS_CAPABILITY_LABELS, SHARED_CAPABILITY_LABELS, type CapabilityCatalogEntry } from "@/lib/member-mcp/capability-catalog";
import { OPERATOR_CLI_CLIENT_TYPE, type OperatorCliClientType } from "@/lib/member-mcp/client-types";
import {
  MEMBER_MCP_CLAIM_WINDOW_DAYS,
  MEMBER_MCP_MAX_OPEN_CONNECTIONS_PER_MEMBER,
  MEMBER_MCP_RATE_LIMIT_PER_MINUTE,
  MEMBER_MCP_TOKEN_PREFIX,
  MEMBER_MCP_TOKEN_TTL_DAYS,
  canManageMemberApproverGrants,
  decideMemberConnectionApproval,
  effectiveMemberConnectionStatus,
  isOpenMemberConnectionStatus,
  memberMcpScopesForRequest,
  normalizeDeviceLabel,
  normalizeGroupTag,
  parseStoredMemberMcpScopes,
  readMemberMcpWorkspaceFlags,
  servedMemberMcpScopes,
  type MemberMcpClientType,
  type MemberMcpScope,
} from "@/lib/member-mcp/contract";

const DAY_MS = 24 * 60 * 60 * 1000;
const SOURCE_PAGE = "/settings/ai-access";

export class MemberAgentConnectionError extends Error {
  readonly code:
    | "RUNTIME_DISABLED"
    | "CLIENT_NOT_APPROVED"
    | "WRITE_NOT_ENABLED"
    | "INVALID_INPUT"
    | "TOO_MANY_OPEN"
    | "NOT_FOUND"
    | "FORBIDDEN"
    | "STATE_CONFLICT"
    | "UNAUTHENTICATED"
    | "EXPIRED"
    | "RATE_LIMITED";

  constructor(code: MemberAgentConnectionError["code"], message: string) {
    super(message);
    this.name = "MemberAgentConnectionError";
    this.code = code;
  }
}

export type MemberMcpActor = {
  userId: string;
  name: string;
  role: WorkspaceRole;
  membershipActive: boolean;
};

type ConnectionRow = Prisma.MemberAgentConnectionGetPayload<object>;

export function hashMemberMcpToken(token: string) {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function mintToken() {
  const token = `${MEMBER_MCP_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  return { token, tokenHash: hashMemberMcpToken(token), tokenPrefix: token.slice(0, 12) };
}

function connectionScopes(row: ConnectionRow) {
  if (row.resourceType === SHARED_BUSINESS_READ_RESOURCE) return readStoredSharedBusinessScopes(row.scopesJson);
  if (row.resourceType === BUSINESS_ACTION_RESOURCE) return readStoredBusinessActionScopes(row.scopesJson);
  return row.resourceType === MEMBER_COLLABORATION_RESOURCE ? parseStoredMemberMcpScopes(row.scopesJson) : [];
}

function resourceStatus(row: Pick<ConnectionRow, "resourceType" | "status" | "claimDeadlineAt" | "expiresAt">, now: Date) {
  if (row.resourceType === MEMBER_COLLABORATION_RESOURCE) return effectiveMemberConnectionStatus(row, now);
  if (row.resourceType === BUSINESS_ACTION_RESOURCE) return businessActionApprovalState(row, now);
  if (row.resourceType !== SHARED_BUSINESS_READ_RESOURCE) return null;
  switch (row.status) {
    case SHARED_REQUESTED: return "requested";
    case SHARED_APPROVED: return effectiveMemberConnectionStatus({ ...row, status: "approved" }, now);
    case SHARED_ACTIVE: return effectiveMemberConnectionStatus({ ...row, status: "active" }, now);
    case "revoked":
    case "rejected": return row.status;
    default: return null;
  }
}

export function businessActionApprovalState(
  row: Pick<ConnectionRow, "status" | "claimDeadlineAt">,
  now: Date,
) {
  if (row.status === ACTION_REQUESTED) return "requested";
  // A device claim does not consume its approval. The grant has its own lifetime.
  if (row.status === ACTION_APPROVED) return row.claimDeadlineAt && row.claimDeadlineAt > now ? "approved" : "claim_expired";
  return row.status === "revoked" || row.status === "rejected" ? row.status : null;
}

export function serializeMemberAgentConnection(row: ConnectionRow, now: Date) {
  return {
    id: row.id,
    userId: row.userId,
    clientType: row.clientType,
    deviceLabel: row.deviceLabel,
    resourceType: row.resourceType,
    destinationPolicyRef: row.destinationPolicyRef,
    scopes: connectionScopes(row),
    status: resourceStatus(row, now),
    requestedAt: row.requestedAt.toISOString(),
    decidedAt: row.decidedAt?.toISOString() ?? null,
    decidedByUserId: row.decidedByUserId,
    decisionReason: row.decisionReason,
    claimDeadlineAt: row.claimDeadlineAt?.toISOString() ?? null,
    tokenPrefix: row.tokenPrefix,
    issuedAt: row.issuedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    lastClientName: row.lastClientName,
    lastClientVersion: row.lastClientVersion,
    lastFailureCode: row.lastFailureCode,
  };
}

export type SerializedMemberAgentConnection = ReturnType<typeof serializeMemberAgentConnection>;

async function loadWorkspaceFlags(workspaceId: string, reader: Prisma.TransactionClient = db) {
  const workspace = await reader.workspace.findUnique({
    where: { id: workspaceId },
    select: { featureFlagsJson: true, status: true, slug: true, systemKey: true },
  });
  return {
    workspace,
    ...readMemberMcpWorkspaceFlags(workspace?.featureFlagsJson),
    sharedDestinationPolicies: readSharedBusinessDestinationPolicies(workspace?.featureFlagsJson),
    sharedOfferedScopes: readOfferedSharedScopes(workspace?.featureFlagsJson),
    businessActionPolicy: readBusinessActionPolicy(workspace?.featureFlagsJson),
  };
}

// A workspace-gated read scope must be on the workspace policy when it is asked for and when it is approved.
function requireOfferedSharedScopes(flags: Awaited<ReturnType<typeof loadWorkspaceFlags>>, scopes: readonly string[], role: WorkspaceRole | null) {
  if (scopes.some((scope) => !flags.sharedOfferedScopes.includes(scope as (typeof flags.sharedOfferedScopes)[number])
    || !sharedScopeAllowedForRole(scope, role))) {
    throw new MemberAgentConnectionError("FORBIDDEN", "The workspace does not offer every requested read-only capability");
  }
}

function requireOfferedBusinessCapabilities(
  flags: Awaited<ReturnType<typeof loadWorkspaceFlags>>, capabilities: readonly string[], externalScope: string | null,
) {
  const offered = flags.businessActionPolicy?.capabilities;
  if (!readBusinessActionConfig() || !offered) {
    throw new MemberAgentConnectionError("RUNTIME_DISABLED", "Business actions are disabled");
  }
  if (!capabilities.length || capabilities.some((id) => !offered.includes(id))) {
    throw new MemberAgentConnectionError("FORBIDDEN", "The workspace does not offer every requested capability");
  }
  if (externalScope !== null) {
    const surface = externalScope === "unknown" ? null : getRegisteredExternalMemberSurface(externalScope);
    const surfaceCapabilities = surface?.businessActionCapabilities;
    if (flags.workspace?.status !== "ACTIVE" || !isWorkspaceAllowedForDeployment(flags.workspace)
      || !surfaceCapabilities || capabilities.some((id) => !surfaceCapabilities.includes(id))) {
      throw new MemberAgentConnectionError("FORBIDDEN", "The external member surface does not offer every requested capability");
    }
  }
}

async function activeGrantTags(workspaceId: string, userId: string, reader: Prisma.TransactionClient = db) {
  const grants = await reader.memberAgentApproverGrant.findMany({
    where: { workspaceId, approverUserId: userId, revokedAt: null },
    select: { groupTag: true },
  });
  return grants.map((grant) => grant.groupTag);
}

async function loadTargetMembership(workspaceId: string, userId: string, reader: Prisma.TransactionClient) {
  const membership = await reader.membership.findUnique({
    where: { workspaceId_userId: { workspaceId, userId } },
    select: { id: true, status: true, groupTag: true, role: true, accessScope: true, joinedAt: true },
  });
  return {
    userId,
    groupTag: membership?.groupTag ?? null,
    membershipActive: membership?.status === MembershipStatus.ACTIVE,
    role: membership?.role ?? null,
    membershipId: membership?.id,
    joinedAt: membership?.joinedAt,
    externalScope: externalScopeOf(membership),
  };
}

function requestedExternalScope(row: Pick<ConnectionRow, "resourceType" | "scopesJson">) {
  return row.resourceType === BUSINESS_ACTION_RESOURCE ? readStoredBusinessActionApproval(row.scopesJson)?.externalScope ?? null : null;
}

async function judgeApproval(
  workspaceId: string,
  actor: MemberMcpActor,
  row: Pick<ConnectionRow, "userId" | "resourceType" | "scopesJson">,
  purpose: "approve" | "close",
  reader: Prisma.TransactionClient = db,
  ownRequest: "owner_exception" | "refused" = "owner_exception",
) {
  const target = await loadTargetMembership(workspaceId, row.userId, reader);
  // Keep workspace-only authority even if an external applicant later changes standing.
  const grantedGroupTags = target.externalScope !== null || requestedExternalScope(row) !== null
    ? [] : await activeGrantTags(workspaceId, actor.userId, reader);
  const approval = decideMemberConnectionApproval(
    {
      userId: actor.userId,
      role: actor.role,
      membershipActive: actor.membershipActive,
      grantedGroupTags,
    },
    target,
    purpose,
    ownRequest,
  );
  return { approval, target };
}

// Lifecycle writes are version-checked updates inside a Serializable
// transaction opened in the same function (conditional-update CAS guard); a
// serialization failure is retried, a lost race surfaces as STATE_CONFLICT.
const WRITE_RETRY_OPTIONS = { maxAttempts: 8, retryDelayMs: 50 } as const;

function conflict(): never {
  throw new MemberAgentConnectionError("STATE_CONFLICT", "Connection changed concurrently");
}

const accessLabel = (resourceType: string) => resourceType === BUSINESS_ACTION_RESOURCE ? "业务操作终端接入" : " AI 工具接入";

async function audit(
  tx: Prisma.TransactionClient,
  input: {
    workspaceId: string;
    actor: MemberMcpActor;
    actionType: string;
    connection: ConnectionRow;
    summary: string;
    payload?: Record<string, unknown>;
  },
) {
  await writeAuditLog(
    {
      workspaceId: input.workspaceId,
      userId: input.actor.userId,
      actor: input.actor.name,
      actorType: ActorType.USER,
      actionType: input.actionType,
      targetType: "MemberAgentConnection",
      targetId: input.connection.id,
      summary: input.summary,
      payload: {
        memberUserId: input.connection.userId,
        clientType: input.connection.clientType,
        resourceType: input.connection.resourceType,
        destinationPolicyRef: input.connection.destinationPolicyRef,
        scopes: connectionScopes(input.connection),
        ...input.payload,
      },
      sourcePage: SOURCE_PAGE,
    },
    { client: tx },
  );
}

export async function requestMemberAgentConnection(input: {
  workspaceId: string;
  membershipId: string;
  actor: MemberMcpActor;
  clientType: MemberMcpClientType | OperatorCliClientType;
  deviceLabel: string;
  // Candidate-write scopes (work signals, field reports) are only issued
  // when the member asks for them; the approver sees the scopes.
  includeWrite?: boolean;
  // Assigned-task read and self-reported receipts (P2); separate opt-in.
  includeTasks?: boolean;
  resourceType?: string;
  scopeIds?: readonly string[];
  // Trusted server input from a surface that has already authenticated the member.
  externalMemberSurface?: string;
  now?: Date;
}, checkExternalAccess?: (tx: Prisma.TransactionClient) => Promise<boolean>) {
  const now = input.now ?? new Date();
  const resourceType = input.resourceType ?? MEMBER_COLLABORATION_RESOURCE;
  const business = resourceType === BUSINESS_ACTION_RESOURCE;
  const shared = resourceType === SHARED_BUSINESS_READ_RESOURCE;
  const deviceLabel = normalizeDeviceLabel(input.deviceLabel);
  if (!deviceLabel) throw new MemberAgentConnectionError("INVALID_INPUT", "Device label must be 2-80 printable characters");
  if ((shared || business) && (input.includeWrite !== undefined || input.includeTasks !== undefined)) {
    throw new MemberAgentConnectionError("INVALID_INPUT", "Capability requests cannot include collaboration options");
  }
  return runWithWriteConflictRetry(() => db.$transaction(async (tx) => {
    const [flags, applicant] = await Promise.all([
      loadWorkspaceFlags(input.workspaceId, tx), loadTargetMembership(input.workspaceId, input.actor.userId, tx),
    ]);
    if (!input.actor.membershipActive || !applicant.membershipActive || applicant.membershipId !== input.membershipId) {
      throw new MemberAgentConnectionError("FORBIDDEN", "Membership is not active");
    }
    const externalScope = applicant.externalScope;
    if (externalScope !== (input.externalMemberSurface ?? null)
      || (externalScope !== null && (!business || externalScope === "unknown"))) {
      throw new MemberAgentConnectionError("FORBIDDEN", "The connection must be requested on the member's registered surface");
    }
    let destinationPolicyRef: string | null = null;
    let scopes: readonly string[];
    if (business) {
      if (input.clientType !== OPERATOR_CLI_CLIENT_TYPE) {
        throw new MemberAgentConnectionError("CLIENT_NOT_APPROVED", "Only the operator terminal can request business actions");
      }
      const parsed = requestedCapabilitiesSchema.safeParse(input.scopeIds);
      if (!parsed.success) throw new MemberAgentConnectionError("INVALID_INPUT", "Invalid business capabilities");
      requireOfferedBusinessCapabilities(flags, parsed.data, externalScope);
      // A registered surface can require additional live standing in this same
      // transaction. Core capability approval and membership checks still apply.
      if (checkExternalAccess && (!externalScope || !(await checkExternalAccess(tx)))) {
        throw new MemberAgentConnectionError("FORBIDDEN", "The member is no longer eligible on the registered surface");
      }
      scopes = parsed.data;
    } else {
      if (!flags.enabled) throw new MemberAgentConnectionError("RUNTIME_DISABLED", "Member MCP is disabled");
      const client = input.clientType as MemberMcpClientType;
      if (!flags.approvedClients.includes(client)) {
        throw new MemberAgentConnectionError("CLIENT_NOT_APPROVED", "Client type is not approved for this workspace");
      }
      if (shared) {
        const parsed = sharedScopesSchema.safeParse(input.scopeIds);
        if (!parsed.success) throw new MemberAgentConnectionError("INVALID_INPUT", "Invalid read-only capabilities");
        destinationPolicyRef = flags.sharedDestinationPolicies[client] ?? null;
        if (!destinationPolicyRef) throw new MemberAgentConnectionError("RUNTIME_DISABLED", "Shared access is not enabled for this client");
        requireOfferedSharedScopes(flags, parsed.data, applicant.role);
        scopes = parsed.data;
      } else {
        if (resourceType !== MEMBER_COLLABORATION_RESOURCE || input.scopeIds !== undefined) {
          throw new MemberAgentConnectionError("INVALID_INPUT", "Invalid collaboration request");
        }
        if (input.includeWrite === true && !flags.writeEnabled) {
          throw new MemberAgentConnectionError("WRITE_NOT_ENABLED", "Write access is not enabled for this workspace");
        }
        // Asking for tasks alone still works; it is then issued without the report scope.
        scopes = servedMemberMcpScopes(memberMcpScopesForRequest(input.includeWrite === true, input.includeTasks === true), flags.writeEnabled);
      }
    }
    // Counted inside the Serializable transaction so concurrent requests from
    // the same member cannot each see room under the cap.
    const existing = await tx.memberAgentConnection.findMany({
      where: {
        workspaceId: input.workspaceId, userId: input.actor.userId, resourceType,
        status: {
          in: business ? [ACTION_REQUESTED, ACTION_APPROVED]
            : shared ? [SHARED_REQUESTED, SHARED_APPROVED, SHARED_ACTIVE] : ["requested", "approved", "active"],
        },
      },
      select: { resourceType: true, status: true, claimDeadlineAt: true, expiresAt: true },
    });
    const open = existing.filter((row) => isOpenMemberConnectionStatus(resourceStatus(row, now)));
    if (open.length >= MEMBER_MCP_MAX_OPEN_CONNECTIONS_PER_MEMBER) {
      throw new MemberAgentConnectionError("TOO_MANY_OPEN", "Too many open connections for this member");
    }
    const row = await tx.memberAgentConnection.create({
      data: {
        workspaceId: input.workspaceId,
        userId: input.actor.userId,
        membershipId: input.membershipId,
        clientType: input.clientType,
        deviceLabel,
        deviceRef: `device:${randomUUID()}`,
        resourceType,
        destinationPolicyRef,
        scopesJson: JSON.stringify(externalScope === null ? scopes : {
          schema: BUSINESS_ACTION_EXTERNAL_APPROVAL_SCHEMA, externalScope, capabilities: scopes,
        }),
        status: business ? ACTION_REQUESTED : shared ? SHARED_REQUESTED : "requested",
        requestedAt: now,
      },
    });
    await audit(tx, {
      workspaceId: input.workspaceId,
      actor: input.actor,
      actionType: "MEMBER_AGENT_CONNECTION_REQUESTED",
      connection: row,
      summary: externalScope === null ? `申请${accessLabel(resourceType)}：${deviceLabel}` : "Requested external operator terminal access",
      ...(externalScope === null ? {} : { payload: { externalMemberScope: externalScope } }),
    });
    return serializeMemberAgentConnection(row, now);
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }), WRITE_RETRY_OPTIONS);
}

export async function decideMemberAgentConnection(input: {
  workspaceId: string;
  connectionId: string;
  actor: MemberMcpActor;
  decision: "approve" | "reject";
  reason?: string | null;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  const reason = input.reason?.trim().slice(0, 200) || null;
  return runWithWriteConflictRetry(() => db.$transaction(async (tx) => {
    const row = await tx.memberAgentConnection.findFirst({
      where: { id: input.connectionId, workspaceId: input.workspaceId },
    });
    if (!row) throw new MemberAgentConnectionError("NOT_FOUND", "Connection not found");
    // Role, group grant, target membership and workspace configuration are
    // authority inputs to this write, not claims cached in a browser session.
    const standing = await tx.membership.findUnique({
      where: { workspaceId_userId: { workspaceId: input.workspaceId, userId: input.actor.userId } },
      select: { role: true, status: true, accessScope: true },
    });
    if (!input.actor.membershipActive || standing?.status !== MembershipStatus.ACTIVE || externalScopeOf(standing) !== null) {
      throw new MemberAgentConnectionError("FORBIDDEN", "Approver is not active");
    }
    const business = row.resourceType === BUSINESS_ACTION_RESOURCE;
    const { approval, target } = await judgeApproval(
      input.workspaceId, { ...input.actor, role: standing.role }, row,
      input.decision === "approve" ? "approve" : "close", tx, business ? "refused" : "owner_exception",
    );
    if (!approval.allowed) throw new MemberAgentConnectionError("FORBIDDEN", approval.reason);
    if (resourceStatus(row, now) !== "requested") throw new MemberAgentConnectionError("STATE_CONFLICT", "Connection is not awaiting a decision");
    const shared = row.resourceType === SHARED_BUSINESS_READ_RESOURCE;
    if (input.decision === "approve") {
      // Rejecting stays possible so a switched-off workspace can clean up.
      const flags = await loadWorkspaceFlags(input.workspaceId, tx);
      if (business) {
        if (row.clientType !== OPERATOR_CLI_CLIENT_TYPE) throw new MemberAgentConnectionError("CLIENT_NOT_APPROVED", "Only the operator terminal can hold business actions");
        const requested = readStoredBusinessActionApproval(row.scopesJson);
        if (!requested || target.membershipId !== row.membershipId || requested.externalScope !== target.externalScope
          || (target.externalScope !== null && (!target.joinedAt || row.requestedAt < target.joinedAt))) {
          throw new MemberAgentConnectionError("FORBIDDEN", "The applicant's membership no longer matches the request");
        }
        requireOfferedBusinessCapabilities(flags, requested.capabilities, target.externalScope);
      } else {
        if (target.externalScope !== null) throw new MemberAgentConnectionError("FORBIDDEN", "The connection family is internal only");
        const client = row.clientType as MemberMcpClientType;
        if (!flags.enabled) throw new MemberAgentConnectionError("RUNTIME_DISABLED", "Member MCP is disabled");
        if (!flags.approvedClients.includes(client)) throw new MemberAgentConnectionError("CLIENT_NOT_APPROVED", "Client type is no longer approved");
        if (shared && (!row.destinationPolicyRef || flags.sharedDestinationPolicies[client] !== row.destinationPolicyRef || !connectionScopes(row).length)) {
          throw new MemberAgentConnectionError("FORBIDDEN", "The shared access policy no longer matches the request");
        }
        if (shared) requireOfferedSharedScopes(flags, connectionScopes(row), target.role);
        else {
          // Whoever approves (owner, admin or a designated group approver) cannot grant what the workspace has not opened.
          const requested = parseStoredMemberMcpScopes(row.scopesJson);
          if (servedMemberMcpScopes(requested, flags.writeEnabled).length !== requested.length) {
            throw new MemberAgentConnectionError("WRITE_NOT_ENABLED", "Write access is not enabled for this workspace");
          }
        }
      }
    }
    const result = await tx.memberAgentConnection.updateMany({
      where: { id: row.id, resourceType: row.resourceType, status: row.status, version: row.version },
      data: {
        status: input.decision === "approve" ? (business ? ACTION_APPROVED : shared ? SHARED_APPROVED : "approved") : "rejected",
        decidedAt: now,
        decidedByUserId: input.actor.userId,
        decisionReason: reason,
        claimDeadlineAt: input.decision === "approve"
          ? new Date(now.getTime() + (business ? BUSINESS_ACTION_APPROVAL_DAYS : MEMBER_MCP_CLAIM_WINDOW_DAYS) * DAY_MS)
          : null,
        version: { increment: 1 },
      },
    });
    if (result.count !== 1) conflict();
    const updated = await tx.memberAgentConnection.findUniqueOrThrow({ where: { id: row.id } });
    const externalMemberScope = requestedExternalScope(row) ?? target.externalScope;
    await audit(tx, {
      workspaceId: input.workspaceId,
      actor: input.actor,
      actionType: input.decision === "approve" ? "MEMBER_AGENT_CONNECTION_APPROVED" : "MEMBER_AGENT_CONNECTION_REJECTED",
      connection: updated,
      summary: externalMemberScope === null
        ? `${input.decision === "approve" ? "批准" : "驳回"}${accessLabel(row.resourceType)}：${row.deviceLabel}`
        : input.decision === "approve" ? "Approved external operator terminal access" : "Rejected external member access",
      payload: { basis: approval.basis, reasonPresent: Boolean(reason), ...(externalMemberScope === null ? {} : { externalMemberScope }) },
    });
    return serializeMemberAgentConnection(updated, now);
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }), WRITE_RETRY_OPTIONS);
}

// Only the member themself can claim; the plaintext token is returned once
// and never stored.
export async function claimMemberAgentConnection(input: {
  workspaceId: string;
  connectionId: string;
  actor: MemberMcpActor;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  const row = await db.memberAgentConnection.findFirst({
    where: {
      id: input.connectionId, workspaceId: input.workspaceId, userId: input.actor.userId,
      resourceType: MEMBER_COLLABORATION_RESOURCE,
    },
  });
  if (!row || row.resourceType !== MEMBER_COLLABORATION_RESOURCE) {
    throw new MemberAgentConnectionError("NOT_FOUND", "Connection not found");
  }
  if (!input.actor.membershipActive) throw new MemberAgentConnectionError("FORBIDDEN", "Membership is not active");
  if (effectiveMemberConnectionStatus(row, now) !== "approved") {
    throw new MemberAgentConnectionError("STATE_CONFLICT", "Connection is not claimable");
  }
  const flags = await loadWorkspaceFlags(input.workspaceId);
  if (!flags.enabled) throw new MemberAgentConnectionError("RUNTIME_DISABLED", "Member MCP is disabled");
  const secret = mintToken();
  return runWithWriteConflictRetry(() => db.$transaction(async (tx) => {
    // The claim deadline is part of the predicate: a lapsed approval cannot be
    // claimed even if the check above raced the clock.
    const result = await tx.memberAgentConnection.updateMany({
      where: {
        id: row.id, resourceType: MEMBER_COLLABORATION_RESOURCE,
        status: "approved", version: row.version, claimDeadlineAt: { gt: now },
      },
      data: {
        status: "active",
        tokenHash: secret.tokenHash,
        tokenPrefix: secret.tokenPrefix,
        issuedAt: now,
        expiresAt: new Date(now.getTime() + MEMBER_MCP_TOKEN_TTL_DAYS * DAY_MS),
        rateWindowStartedAt: now,
        rateWindowRequestCount: 0,
        version: { increment: 1 },
      },
    });
    if (result.count !== 1) conflict();
    const updated = await tx.memberAgentConnection.findUniqueOrThrow({ where: { id: row.id } });
    await audit(tx, {
      workspaceId: input.workspaceId,
      actor: input.actor,
      actionType: "MEMBER_AGENT_CONNECTION_CLAIMED",
      connection: updated,
      summary: `领取 AI 工具接入令牌：${row.deviceLabel}`,
      payload: { tokenStoredAsHashOnly: true, expiresAt: updated.expiresAt?.toISOString() ?? null },
    });
    return { connection: serializeMemberAgentConnection(updated, now), token: secret.token };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }), WRITE_RETRY_OPTIONS);
}

// The member can revoke their own connection; approvers can revoke what they
// could approve. Revocation applies to requested/approved/active rows.
export async function revokeMemberAgentConnection(input: {
  workspaceId: string;
  connectionId: string;
  actor: MemberMcpActor;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  const row = await db.memberAgentConnection.findFirst({
    where: { id: input.connectionId, workspaceId: input.workspaceId },
  });
  if (!row) throw new MemberAgentConnectionError("NOT_FOUND", "Connection not found");
  const own = row.userId === input.actor.userId;
  if (!own) {
    const { approval } = await judgeApproval(input.workspaceId, input.actor, row, "close");
    if (!approval.allowed) throw new MemberAgentConnectionError("FORBIDDEN", approval.reason);
  }
  if (!["requested", "approved", "active", SHARED_REQUESTED, SHARED_APPROVED, SHARED_ACTIVE, ACTION_REQUESTED, ACTION_APPROVED].includes(row.status)) {
    throw new MemberAgentConnectionError("STATE_CONFLICT", "Connection is already closed");
  }
  return runWithWriteConflictRetry(() => db.$transaction(async (tx) => {
    const result = await tx.memberAgentConnection.updateMany({
      where: { id: row.id, status: row.status, version: row.version },
      data: { status: "revoked", revokedAt: now, revokedByUserId: input.actor.userId, version: { increment: 1 } },
    });
    if (result.count !== 1) conflict();
    const updated = await tx.memberAgentConnection.findUniqueOrThrow({ where: { id: row.id } });
    await audit(tx, {
      workspaceId: input.workspaceId,
      actor: input.actor,
      actionType: "MEMBER_AGENT_CONNECTION_REVOKED",
      connection: updated,
      summary: `吊销${accessLabel(row.resourceType)}：${row.deviceLabel}`,
      payload: { revokedBySelf: own, previousStatus: row.status },
    });
    return serializeMemberAgentConnection(updated, now);
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }), WRITE_RETRY_OPTIONS);
}

// Ends the live device session of a business-action connection and keeps the
// approval: the member pairs again with their password. The member may end
// their own; anyone else needs the same right as to revoke the connection.
// Without a live session under a current approval there is nothing to end
// (STATE_CONFLICT, no audit).
export async function endBusinessActionSession(input: {
  workspaceId: string;
  connectionId: string;
  actor: MemberMcpActor;
  now?: Date;
  managementOnly?: boolean;
}) {
  const now = input.now ?? new Date();
  const row = await db.memberAgentConnection.findFirst({
    where: { id: input.connectionId, workspaceId: input.workspaceId, resourceType: BUSINESS_ACTION_RESOURCE },
  });
  if (!row) throw new MemberAgentConnectionError("NOT_FOUND", "Connection not found");
  if (input.managementOnly && row.userId === input.actor.userId) conflict();
  if (row.userId !== input.actor.userId) {
    const { approval } = await judgeApproval(input.workspaceId, input.actor, row, "close");
    if (!approval.allowed) throw new MemberAgentConnectionError("FORBIDDEN", approval.reason);
  }
  return runWithWriteConflictRetry(() => db.$transaction(async (tx) => {
    const current = await tx.memberAgentConnection.findUniqueOrThrow({ where: { id: row.id } });
    const grant = await tx.aiDeviceGrant.findUnique({ where: { connectionId: row.id } });
    if (current.status !== ACTION_APPROVED || !grant || grant.revokedAt || grant.expiresAt <= now) conflict();
    await endBusinessActionInTx(tx, current, {
      now, reason: "session_ended", by: { userId: input.actor.userId, name: input.actor.name }, grant,
    });
    return serializeMemberAgentConnection(current, now);
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }), WRITE_RETRY_OPTIONS);
}

const selfSessionAudit = { actionType: "BUSINESS_ACTION_DEVICE_REVOKED", targetType: "MemberAgentConnection" } as const;

function selfSessionRef(connectionId: string, grantId: string) {
  return createHash("sha256").update(JSON.stringify(["self-session/v1", connectionId, grantId])).digest("hex");
}

function projectSelfSessionReceipt(row: { id: string; createdAt: Date }) {
  return { receiptRef: row.id, state: "ended", endedAt: row.createdAt.toISOString(), approvalRetained: true } as const;
}

function selfSessionReceiptPayload(sessionRef: string) {
  return { reason: "session_ended", approvalRevoked: false, selfSessionRef: sessionRef };
}

function ownSessionEndConfig() {
  const configuredResource = process.env.HELM_BUSINESS_ACTION_RESOURCE;
  const audience = readBusinessActionAudience(configuredResource);
  if (configuredResource && !audience) return null;
  return { audience, channelEnabled: audience !== null && process.env.HELM_BUSINESS_ACTION_ENABLED === "true" };
}

type OwnSessionGrant = Pick<AiDeviceGrant, "audience" | "connectionVersion" | "passwordSetAt" | "membershipJoinedAt">;

function matchesOwnSessionGrant(
  standing: Awaited<ReturnType<typeof resolveBusinessActionApprovalStanding>>,
  version: number, grant: OwnSessionGrant, config: NonNullable<ReturnType<typeof ownSessionEndConfig>>,
) {
  if (!standing || grant.connectionVersion !== version || (config.audience !== null && grant.audience !== config.audience) ||
      !sameGenerations(grant, standing.member.generations)) return false;
  const policy = config.channelEnabled ? readBusinessActionPolicy(standing.member.featureFlagsJson) : null;
  return !policy || readLiveBusinessActionApprovalScopes(standing, policy).length > 0;
}

type OwnSessionCandidate = Pick<MemberAgentConnection, "id" | "userId" | "membershipId" | "workspaceId" |
  "clientType" | "resourceType" | "scopesJson" | "status" | "claimDeadlineAt" | "decidedAt" | "version"> &
  OwnSessionGrant & { grantId: string };

type CurrentMemberRecords = Parameters<typeof projectDeviceMemberStanding>;

export async function listOwnBusinessSessionRefs(
  workspace: NonNullable<CurrentMemberRecords[2]> & { id: string },
  membership: NonNullable<CurrentMemberRecords[3]> & { id: string },
  user: NonNullable<CurrentMemberRecords[4]> & { id: string },
  now: Date,
) {
  const config = ownSessionEndConfig();
  if (!config) return {};
  // A session past today's idle or absolute limit has ended and is not offered
  // as a live session to end. With the limits misconfigured (the channel is
  // then off) every unrevoked, unexpired session is listed so it can be ended.
  const limits = readBusinessActionSessionLimits();
  const ended = limits ? Prisma.sql`
      AND COALESCE(deviceGrant.lastRefreshAt, deviceGrant.issuedAt)>${new Date(now.getTime() - limits.idleSeconds * 1000)}
      AND deviceGrant.issuedAt>${new Date(now.getTime() - limits.sessionSeconds * 1000)}` : Prisma.empty;
  const candidates = await db.$queryRaw<OwnSessionCandidate[]>`
    SELECT connection.id, connection.userId, connection.membershipId, connection.workspaceId, connection.clientType,
      connection.resourceType, connection.scopesJson, connection.status, connection.claimDeadlineAt,
      connection.decidedAt, connection.version, deviceGrant.id AS grantId, deviceGrant.connectionVersion,
      deviceGrant.audience, deviceGrant.passwordSetAt, deviceGrant.membershipJoinedAt
    FROM AiDeviceGrant AS deviceGrant
    JOIN MemberAgentConnection AS connection ON connection.id=deviceGrant.connectionId
    WHERE connection.workspaceId=${workspace.id} AND connection.userId=${user.id} AND connection.membershipId=${membership.id}
      AND connection.clientType=${OPERATOR_CLI_CLIENT_TYPE}
      AND connection.resourceType=${BUSINESS_ACTION_RESOURCE} AND connection.status=${ACTION_APPROVED}
      AND connection.version=deviceGrant.connectionVersion AND connection.claimDeadlineAt>${now}
      AND deviceGrant.revokedAt IS NULL AND deviceGrant.expiresAt>${now}${ended}
    ORDER BY connection.requestedAt DESC, connection.id
    LIMIT 50
  `;
  const refs = await Promise.all(candidates.map(async (row) => {
    const standing = await resolveBusinessActionApprovalStanding(row, now,
      (scope) => projectDeviceMemberStanding(row, scope, workspace, membership, user));
    return matchesOwnSessionGrant(standing, row.version, row, config) ? [row.id, selfSessionRef(row.id, row.grantId)] as const : null;
  }));
  return Object.fromEntries(refs.filter((ref) => ref !== null));
}

async function readOwnBusinessSessionReceipts(client: Prisma.TransactionClient, workspaceId: string, userId: string, receiptRef?: string) {
  const rows = await client.$queryRaw<{ id: string; createdAt: Date }[]>`
    SELECT audit.id,audit.createdAt
    FROM AuditLog audit
    JOIN MemberAgentConnection connection ON connection.id=audit.targetId AND connection.userId=audit.userId
      AND connection.workspaceId=audit.workspaceId
    WHERE audit.workspaceId=${workspaceId} AND audit.userId=${userId}
      ${receiptRef === undefined ? Prisma.empty : Prisma.sql`AND audit.id=${receiptRef}`}
      AND audit.actionType=${selfSessionAudit.actionType} AND audit.targetType=${selfSessionAudit.targetType}
      AND connection.resourceType=${BUSINESS_ACTION_RESOURCE} AND connection.clientType=${OPERATOR_CLI_CLIENT_TYPE}
      AND CASE WHEN JSON_VALID(audit.payload) THEN
        JSON_UNQUOTE(JSON_EXTRACT(audit.payload,'$.reason'))='session_ended'
        AND JSON_EXTRACT(audit.payload,'$.approvalRevoked')=CAST('false' AS JSON)
        AND REGEXP_LIKE(JSON_UNQUOTE(JSON_EXTRACT(audit.payload,'$.selfSessionRef')),'^[a-f0-9]{64}$','c')
      ELSE FALSE END
    ORDER BY audit.createdAt DESC,audit.id DESC LIMIT 20
  `;
  return rows.map(projectSelfSessionReceipt);
}

export function listOwnBusinessSessionReceipts(workspaceId: string, userId: string) {
  return readOwnBusinessSessionReceipts(db, workspaceId, userId);
}

export async function readOwnBusinessSessionReceipt(
  client: Prisma.TransactionClient, workspaceId: string, userId: string, receiptRef: string,
) {
  const [receipt] = await readOwnBusinessSessionReceipts(client, workspaceId, userId, receiptRef);
  return receipt ?? null;
}

export async function endOwnBusinessActionSession(input: {
  workspaceId: string;
  connectionId: string;
  actor: MemberMcpActor;
  sessionRef: string;
  authSessionId: string;
  now?: Date;
}) {
  const config = ownSessionEndConfig();
  if (!input.actor.membershipActive || !config) conflict();
  return runWithWriteConflictRetry(() => db.$transaction(async (tx) => {
    const now = await aiDeviceNow(tx, input.now);
    const session = await tx.authSession.findFirst({ where: {
      id: input.authSessionId, userId: input.actor.userId, activeWorkspaceId: input.workspaceId,
      revokedAt: null, expiresAt: { gt: now },
    }, select: { id: true } });
    if (!session) throw new MemberAgentConnectionError("FORBIDDEN", "The active website session is required");
    const row = await tx.memberAgentConnection.findFirst({ where: {
      id: input.connectionId, userId: input.actor.userId, workspaceId: input.workspaceId,
      resourceType: BUSINESS_ACTION_RESOURCE, clientType: OPERATOR_CLI_CLIENT_TYPE,
    } });
    if (!row) throw new MemberAgentConnectionError("NOT_FOUND", "Connection not found");
    const standing = await readBusinessActionApprovalStanding(tx, row, now);
    const grant = await tx.aiDeviceGrant.findUnique({ where: { connectionId: row.id } });
    if (!grant || !matchesOwnSessionGrant(standing, row.version, grant, config) ||
        input.sessionRef !== selfSessionRef(row.id, grant.id)) conflict();
    if (grant.revokedAt) {
      const saved = await tx.auditLog.findFirst({
        where: { ...selfSessionAudit, targetId: row.id, workspaceId: row.workspaceId, userId: row.userId,
          payload: jsonStringify(selfSessionReceiptPayload(input.sessionRef)) },
        select: { id: true, createdAt: true },
      });
      if (!saved) conflict();
      return projectSelfSessionReceipt(saved);
    }
    if (grant.expiresAt <= now) conflict();
    const audit = await endBusinessActionInTx(tx, row, {
      now, reason: "session_ended", by: { userId: row.userId, name: input.actor.name }, grant, selfSessionRef: input.sessionRef,
    });
    return projectSelfSessionReceipt(audit);
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }), WRITE_RETRY_OPTIONS);
}

export async function listMyMemberAgentConnections(workspaceId: string, userId: string, now = new Date()) {
  const [rows, member] = await Promise.all([
    db.memberAgentConnection.findMany({
      where: { workspaceId, userId },
      orderBy: { requestedAt: "desc" },
      take: 50,
    }),
    db.membership.findUnique({
      where: { workspaceId_userId: { workspaceId, userId } },
      select: { id: true, status: true, accessScope: true, joinedAt: true },
    }),
  ]);
  return rows.map((row) => {
    const connection = serializeMemberAgentConnection(row, now);
    if (row.resourceType === SHARED_BUSINESS_READ_RESOURCE &&
        (connection.status === "approved" || connection.status === "active") &&
        (member?.status !== MembershipStatus.ACTIVE || member.id !== row.membershipId ||
         externalScopeOf(member) !== null || !sharedApprovalInMembership(row.decidedAt, member.joinedAt))) {
      return { ...connection, status: "membership_changed" };
    }
    return connection;
  });
}

export async function listMyCapabilityCatalog(
  member: BusinessCapabilityLabelMember & { joinedAt: Date; workspace: Pick<Workspace, "id" | "status"> },
  offeredBusiness: readonly string[],
  sharedDestinations: ReturnType<typeof readSharedBusinessDestinationPolicies>,
  now: Date,
  sharedOffered: readonly string[] = [],
) {
  const business = (await Promise.all(offeredBusiness.map(async (id): Promise<CapabilityCatalogEntry | null> => {
    const label = Object.hasOwn(BUSINESS_CAPABILITY_LABELS, id)
      ? BUSINESS_CAPABILITY_LABELS[id]
      : await readRegisteredBusinessCapabilityLabel(member, member.workspace, id);
    return label === undefined ? null : { id, label, state: "unapproved" };
  }))).filter((entry) => entry !== null);
  const sharedRole = member.status === MembershipStatus.ACTIVE && member.workspace.status === "ACTIVE"
    && member.workspace.id === member.workspaceId && externalScopeOf(member) === null ? member.role : null;
  const shared = Object.keys(sharedDestinations).length
    ? sharedOffered.filter((id) => Object.hasOwn(SHARED_CAPABILITY_LABELS, id) && sharedScopeAllowedForRole(id, sharedRole))
      .map((id) => ({ id, label: SHARED_CAPABILITY_LABELS[id as keyof typeof SHARED_CAPABILITY_LABELS], state: "unapproved" as CapabilityCatalogEntry["state"] }))
    : [];
  if (business.length === 0 && shared.length === 0) return { business, shared };

  const rows = await db.memberAgentConnection.findMany({
    where: {
      workspaceId: member.workspaceId, userId: member.userId, membershipId: member.id,
      OR: [
        { status: { in: [ACTION_REQUESTED, SHARED_REQUESTED] }, requestedAt: { gte: member.joinedAt } },
        { status: { in: [ACTION_APPROVED, SHARED_APPROVED, SHARED_ACTIVE] }, decidedAt: { gte: member.joinedAt } },
      ],
    },
    select: { resourceType: true, clientType: true, destinationPolicyRef: true, scopesJson: true,
      status: true, claimDeadlineAt: true, expiresAt: true },
  });

  const businessById = new Map(business.map((entry) => [entry.id, entry] as const));
  const sharedById = new Map<string, CapabilityCatalogEntry>(shared.map((entry) => [entry.id, entry]));
  for (const row of rows) {
    const status = resourceStatus(row, now);
    if (status !== "requested" && status !== "approved" && status !== "active") continue;
    const state = status === "requested" ? "pending" : "approved";
    if (row.resourceType === BUSINESS_ACTION_RESOURCE && row.clientType === OPERATOR_CLI_CLIENT_TYPE) {
      const approval = readStoredBusinessActionApproval(row.scopesJson);
      if (!approval || approval.externalScope !== null) continue;
      for (const id of approval.capabilities) {
        const entry = businessById.get(id);
        if (entry && entry.state !== "approved") entry.state = state;
      }
    } else if (row.resourceType === SHARED_BUSINESS_READ_RESOURCE && row.destinationPolicyRef &&
        sharedDestinations[row.clientType as MemberMcpClientType] === row.destinationPolicyRef) {
      for (const id of readStoredSharedBusinessScopes(row.scopesJson)) {
        const entry = sharedById.get(id);
        if (entry && entry.state !== "approved") entry.state = state;
      }
    }
  }
  return { business, shared };
}

// What an approver may see: everything for workspace-capability holders,
// otherwise only internal members whose groupTag the approver holds a grant for.
export async function listApprovableMemberAgentConnections(
  workspaceId: string,
  actor: MemberMcpActor,
  now = new Date(),
) {
  const standing = await loadTargetMembership(workspaceId, actor.userId, db);
  if (!actor.membershipActive || !standing.membershipActive || standing.externalScope !== null || !standing.role) {
    return { scope: "none" as const, connections: [] };
  }
  let userFilter: string[] | null = null;
  if (!canManageMemberApproverGrants(standing.role)) {
    const tags = await activeGrantTags(workspaceId, actor.userId);
    if (tags.length === 0) return { scope: "none" as const, connections: [] };
    const members = await db.membership.findMany({
      where: { workspaceId, groupTag: { in: tags }, OR: [{ accessScope: null }, { accessScope: "" }] },
      select: { userId: true },
    });
    userFilter = members.map((member) => member.userId).filter((id) => id !== actor.userId);
  }
  const listed = await db.memberAgentConnection.findMany({
    where: { workspaceId, ...(userFilter ? { userId: { in: userFilter } } : {}) },
    orderBy: { requestedAt: "desc" },
    take: 200,
  });
  const userIds = [...new Set(listed.map((row) => row.userId))];
  const [users, memberships] = await Promise.all([
    db.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, email: true } }),
    db.membership.findMany({ where: { workspaceId, userId: { in: userIds } }, select: { userId: true, accessScope: true } }),
  ]);
  const byId = new Map(users.map((user) => [user.id, user]));
  const scopeByUser = new Map(memberships.map((member) => [member.userId, externalScopeOf(member)]));
  const rows = listed.map((row) => ({ row, externalMemberScope: requestedExternalScope(row) ?? scopeByUser.get(row.userId) ?? null }));
  return {
    scope: userFilter ? ("group" as const) : ("workspace" as const),
    connections: rows.filter(({ externalMemberScope }) => !userFilter || externalMemberScope === null).map(({ row, externalMemberScope }) => ({
      ...serializeMemberAgentConnection(row, now),
      memberName: byId.get(row.userId)?.name ?? null,
      memberEmail: byId.get(row.userId)?.email ?? null,
      externalMemberScope,
    })),
  };
}

export async function listMemberApproverGrants(workspaceId: string) {
  const grants = await db.memberAgentApproverGrant.findMany({
    where: { workspaceId, revokedAt: null },
    orderBy: { grantedAt: "desc" },
  });
  const users = await db.user.findMany({
    where: { id: { in: [...new Set(grants.map((grant) => grant.approverUserId))] } },
    select: { id: true, name: true, email: true },
  });
  const byId = new Map(users.map((user) => [user.id, user]));
  return grants.map((grant) => ({
    id: grant.id,
    approverUserId: grant.approverUserId,
    approverName: byId.get(grant.approverUserId)?.name ?? null,
    approverEmail: byId.get(grant.approverUserId)?.email ?? null,
    groupTag: grant.groupTag,
    grantedAt: grant.grantedAt.toISOString(),
    grantedByUserId: grant.grantedByUserId,
  }));
}

export async function grantMemberApprover(input: {
  workspaceId: string;
  actor: MemberMcpActor;
  approverUserId: string;
  groupTag: string;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  if (!input.actor.membershipActive || !canManageMemberApproverGrants(input.actor.role)) {
    throw new MemberAgentConnectionError("FORBIDDEN", "Only owners and admins designate approvers");
  }
  if (!(await loadWorkspaceFlags(input.workspaceId)).enabled) {
    throw new MemberAgentConnectionError("RUNTIME_DISABLED", "Member MCP is disabled");
  }
  const groupTag = normalizeGroupTag(input.groupTag);
  if (!groupTag) throw new MemberAgentConnectionError("INVALID_INPUT", "Group tag must be 1-60 characters");
  const approver = await db.membership.findUnique({
    where: { workspaceId_userId: { workspaceId: input.workspaceId, userId: input.approverUserId } },
    select: { status: true },
  });
  if (approver?.status !== MembershipStatus.ACTIVE) {
    throw new MemberAgentConnectionError("INVALID_INPUT", "Approver must be an active member");
  }
  const tagged = await db.membership.count({ where: { workspaceId: input.workspaceId, groupTag } });
  if (tagged === 0) throw new MemberAgentConnectionError("INVALID_INPUT", "No member carries this group tag");
  return runWithWriteConflictRetry(() => db.$transaction(async (tx) => {
    const duplicate = await tx.memberAgentApproverGrant.findFirst({
      where: { workspaceId: input.workspaceId, approverUserId: input.approverUserId, groupTag, revokedAt: null },
    });
    if (duplicate) throw new MemberAgentConnectionError("STATE_CONFLICT", "Grant already exists");
    const grant = await tx.memberAgentApproverGrant.create({
      data: {
        workspaceId: input.workspaceId,
        approverUserId: input.approverUserId,
        groupTag,
        grantedByUserId: input.actor.userId,
        grantedAt: now,
      },
    });
    await writeAuditLog(
      {
        workspaceId: input.workspaceId,
        userId: input.actor.userId,
        actor: input.actor.name,
        actorType: ActorType.USER,
        actionType: "MEMBER_AGENT_APPROVER_GRANTED",
        targetType: "MemberAgentApproverGrant",
        targetId: grant.id,
        summary: `指定 AI 工具接入审批人（分组 ${groupTag}）`,
        payload: { approverUserId: input.approverUserId, groupTag },
        sourcePage: SOURCE_PAGE,
      },
      { client: tx },
    );
    return { id: grant.id };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }), WRITE_RETRY_OPTIONS);
}

export async function revokeMemberApproverGrant(input: {
  workspaceId: string;
  actor: MemberMcpActor;
  grantId: string;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  if (!input.actor.membershipActive || !canManageMemberApproverGrants(input.actor.role)) {
    throw new MemberAgentConnectionError("FORBIDDEN", "Only owners and admins designate approvers");
  }
  return runWithWriteConflictRetry(() => db.$transaction(async (tx) => {
    const result = await tx.memberAgentApproverGrant.updateMany({
      where: { id: input.grantId, workspaceId: input.workspaceId, revokedAt: null },
      data: { revokedAt: now, revokedByUserId: input.actor.userId },
    });
    if (result.count !== 1) throw new MemberAgentConnectionError("NOT_FOUND", "Grant not found");
    await writeAuditLog(
      {
        workspaceId: input.workspaceId,
        userId: input.actor.userId,
        actor: input.actor.name,
        actorType: ActorType.USER,
        actionType: "MEMBER_AGENT_APPROVER_REVOKED",
        targetType: "MemberAgentApproverGrant",
        targetId: input.grantId,
        summary: "撤销 AI 工具接入审批人",
        sourcePage: SOURCE_PAGE,
      },
      { client: tx },
    );
    return { id: input.grantId };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }), WRITE_RETRY_OPTIONS);
}

export type MemberMcpAuthContext = {
  connectionId: string;
  workspaceId: string;
  userId: string;
  membershipId: string;
  deviceRef: string;
  clientType: string;
  deviceLabel: string;
  scopes: readonly MemberMcpScope[];
  expiresAt: Date;
  approvedClients: readonly MemberMcpClientType[];
  fieldReportMetricKeys: readonly string[];
  contentClassification: MemberObjectClassification | null;
};

// Every call re-checks: runtime switches, token state and expiry, and that the
// member is still an ACTIVE member of the workspace (live membership).
export async function authenticateMemberMcpToken(token: string, now = new Date()): Promise<MemberMcpAuthContext> {
  const row = await db.memberAgentConnection.findUnique({ where: { tokenHash: hashMemberMcpToken(token) } });
  if (!row || row.resourceType !== MEMBER_COLLABORATION_RESOURCE || row.status !== "active") {
    throw new MemberAgentConnectionError("UNAUTHENTICATED", "Unknown or inactive credential");
  }
  const [workspace, membership] = await Promise.all([
    db.workspace.findUnique({ where: { id: row.workspaceId }, select: { featureFlagsJson: true } }),
    db.membership.findUnique({
      where: { workspaceId_userId: { workspaceId: row.workspaceId, userId: row.userId } },
      select: { status: true, accessScope: true },
    }),
  ]);
  const flags = readMemberMcpWorkspaceFlags(workspace?.featureFlagsJson);
  if (!flags.enabled) throw new MemberAgentConnectionError("RUNTIME_DISABLED", "Member MCP is disabled");
  if (!row.expiresAt || row.expiresAt.getTime() <= now.getTime()) {
    await recordFailure(row.id, "EXPIRED");
    throw new MemberAgentConnectionError("EXPIRED", "Credential expired");
  }
  if (membership?.status !== MembershipStatus.ACTIVE) {
    await recordFailure(row.id, "MEMBERSHIP_INACTIVE");
    throw new MemberAgentConnectionError("UNAUTHENTICATED", "Membership is not active");
  }
  // An external member (lib/auth/external-member-scope.ts) never reads Core data over MCP, even with a connection
  // approved before the scope was written.
  if (externalScopeOf(membership) !== null) {
    await recordFailure(row.id, "MEMBERSHIP_INACTIVE");
    throw new MemberAgentConnectionError("UNAUTHENTICATED", "Membership is not active");
  }
  await claimRateLimit(row.id, now);
  await db.memberAgentConnection.update({
    where: { id: row.id },
    data: { lastUsedAt: now, lastFailureCode: null },
  });
  return {
    connectionId: row.id,
    workspaceId: row.workspaceId,
    userId: row.userId,
    membershipId: row.membershipId,
    deviceRef: row.deviceRef,
    clientType: row.clientType,
    deviceLabel: row.deviceLabel,
    // Withdrawing the opt-in takes effect on the next call, also for connections approved earlier.
    scopes: servedMemberMcpScopes(parseStoredMemberMcpScopes(row.scopesJson), flags.writeEnabled),
    expiresAt: row.expiresAt,
    approvedClients: flags.approvedClients,
    fieldReportMetricKeys: flags.fieldReportMetricKeys,
    contentClassification: flags.contentClassification,
  };
}

export async function recordMemberMcpClientInfo(input: {
  connectionId: string;
  clientName: string;
  clientVersion: string;
}) {
  const clientName = normalizeClientInfo(input.clientName);
  const clientVersion = normalizeClientInfo(input.clientVersion);
  if (!clientName || !clientVersion) return;
  await db.memberAgentConnection.update({
    where: { id: input.connectionId },
    data: { lastClientName: clientName, lastClientVersion: clientVersion },
  });
}

function normalizeClientInfo(value: string) {
  const normalized = value.trim();
  return normalized.length > 0 && normalized.length <= 80 && /^[A-Za-z0-9 ._+()/-]+$/.test(normalized)
    ? normalized
    : null;
}

async function claimRateLimit(connectionId: string, now: Date) {
  const cutoff = new Date(now.getTime() - 60_000);
  const allowed = await runWithWriteConflictRetry(() => db.$transaction(async (tx) => {
    const reset = await tx.memberAgentConnection.updateMany({
      where: {
        id: connectionId,
        OR: [{ rateWindowStartedAt: null }, { rateWindowStartedAt: { lte: cutoff } }],
      },
      data: { rateWindowStartedAt: now, rateWindowRequestCount: 1 },
    });
    if (reset.count === 1) return true;
    const incremented = await tx.memberAgentConnection.updateMany({
      where: {
        id: connectionId,
        rateWindowStartedAt: { gt: cutoff },
        rateWindowRequestCount: { lt: MEMBER_MCP_RATE_LIMIT_PER_MINUTE },
      },
      data: { rateWindowRequestCount: { increment: 1 } },
    });
    return incremented.count === 1;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }), WRITE_RETRY_OPTIONS);
  if (!allowed) {
    await recordFailure(connectionId, "RATE_LIMITED");
    throw new MemberAgentConnectionError("RATE_LIMITED", "Rate limit exceeded");
  }
}

async function recordFailure(connectionId: string, code: string) {
  await db.memberAgentConnection.update({ where: { id: connectionId }, data: { lastFailureCode: code } });
}
