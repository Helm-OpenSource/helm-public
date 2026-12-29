import { MembershipStatus } from "@prisma/client";
import { z } from "zod";
import {
  SHARED_BUSINESS_READ_RESOURCE,
  aiAccessRequestSchema,
  readOfferedSharedScopes,
  readSharedBusinessDestinationPolicies,
} from "@/lib/ai-device/access-contract";
import {
  BUSINESS_ACTION_RESOURCE,
  businessActionRequestSchema,
  readBusinessActionConfig,
  readBusinessActionPolicy,
} from "@/lib/ai-device/business-action-contract";
import { readLiveBusinessSessions } from "@/lib/ai-device/business-action-device";
import { readAiDeviceConfig } from "@/lib/ai-device/device-contract";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import { resolveTrustedPublicOrigin } from "@/lib/auth/trusted-public-origin";
import { db } from "@/lib/db";
import { describeCapabilities } from "@/lib/member-mcp/capability-names";
import { listMemberResponsesNeedingHuman } from "@/lib/member-mcp/needs-human";
import {
  MemberAgentConnectionError,
  claimMemberAgentConnection,
  decideMemberAgentConnection,
  endBusinessActionSession,
  endOwnBusinessActionSession,
  grantMemberApprover,
  listApprovableMemberAgentConnections,
  listMemberApproverGrants,
  listMyCapabilityCatalog,
  listMyMemberAgentConnections,
  listOwnBusinessSessionRefs,
  listOwnBusinessSessionReceipts,
  requestMemberAgentConnection,
  revokeMemberAgentConnection,
  revokeMemberApproverGrant,
  type MemberMcpActor,
} from "@/lib/member-mcp/connection-service";
import {
  MEMBER_MCP_ENDPOINT_PATH,
  canManageMemberApproverGrants,
  readMemberMcpWorkspaceFlags,
} from "@/lib/member-mcp/contract";

const id = z.string().min(3).max(191);

const actionSchema = z.union([aiAccessRequestSchema, businessActionRequestSchema, z.discriminatedUnion("action", [
  z.object({ action: z.literal("approve"), connectionId: id, reason: z.string().max(200).optional() }).strict(),
  z.object({ action: z.literal("reject"), connectionId: id, reason: z.string().max(200).optional() }).strict(),
  z.object({ action: z.literal("claim"), connectionId: id }).strict(),
  z.object({ action: z.literal("revoke"), connectionId: id }).strict(),
  z.object({ action: z.literal("end_session"), connectionId: id }).strict(),
  z.object({ action: z.literal("end_own_session"), connectionId: id, sessionRef: z.string().regex(/^[a-f0-9]{64}$/u) }).strict(),
  z.object({ action: z.literal("grant_approver"), approverUserId: id, groupTag: z.string().min(1).max(60) }).strict(),
  z.object({ action: z.literal("revoke_approver"), grantId: id }).strict(),
])]);

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

async function currentActor() {
  const { authSessionId, user, membership, workspace } = await getCurrentWorkspaceSession();
  const actor: MemberMcpActor = {
    userId: user.id,
    name: user.name,
    role: membership.role,
    membershipActive: membership.status === MembershipStatus.ACTIVE,
  };
  return { authSessionId, actor, membership, user, workspace };
}

// The whole management API is absent while the deployment switch is off, the
// same as the page and the MCP route.
function runtimeOff() {
  return process.env.HELM_MEMBER_MCP_ENABLED !== "true";
}

export async function GET() {
  if (runtimeOff()) return jsonError("RUNTIME_DISABLED", 404);
  const { actor, membership, user, workspace } = await currentActor();
  const now = new Date();
  const flags = readMemberMcpWorkspaceFlags(workspace.featureFlagsJson);
  const sharedPolicies = readSharedBusinessDestinationPolicies(workspace.featureFlagsJson);
  const sharedApprovedClients = flags.enabled ? flags.approvedClients.filter((client) => sharedPolicies[client]) : [];
  const sharedDestinations = Object.fromEntries(sharedApprovedClients.map((client) => [client, sharedPolicies[client]]));
  // The operator terminal is offered only while its channel and the workspace policy are on.
  const businessPolicy = readBusinessActionConfig() ? readBusinessActionPolicy(workspace.featureFlagsJson) : null;
  const manager = actor.membershipActive && canManageMemberApproverGrants(actor.role);
  const [mine, approvable, grants, groupTags, members, needsHuman, capabilityCatalog] = await Promise.all([
    listMyMemberAgentConnections(workspace.id, actor.userId, now),
    listApprovableMemberAgentConnections(workspace.id, actor, now),
    manager ? listMemberApproverGrants(workspace.id) : Promise.resolve(null),
    manager ? listGroupTags(workspace.id) : Promise.resolve(null),
    manager ? listActiveMembers(workspace.id) : Promise.resolve(null),
    // Owners and admins only: protected-response reasons are shown here.
    manager ? listMemberResponsesNeedingHuman(workspace.id) : Promise.resolve(null),
    actor.membershipActive
      ? listMyCapabilityCatalog({ ...membership, workspace }, businessPolicy?.capabilities ?? [], sharedDestinations, now,
        readOfferedSharedScopes(workspace.featureFlagsJson))
      : Promise.resolve({ business: [], shared: [] }),
  ]);
  const businessIds = businessPolicy
    ? [...mine, ...approvable.connections]
      .filter((row) => row.resourceType === BUSINESS_ACTION_RESOURCE && row.status === "approved").map((row) => row.id)
    : [];
  const [businessSessions, ownBusinessSessionRefs, ownBusinessSessionReceipts, capabilityDisplays] = await Promise.all([
    readLiveBusinessSessions(businessIds, now),
    actor.membershipActive && ownSessionWebsiteOrigin()
      ? listOwnBusinessSessionRefs(workspace, membership, user, now) : Promise.resolve({}),
    actor.membershipActive ? listOwnBusinessSessionReceipts(workspace.id, actor.userId) : Promise.resolve([]),
    describeCapabilities(membership, workspace, [
      ...(businessPolicy?.capabilities ?? []), ...capabilityCatalog.shared.map((entry) => entry.id),
      ...[...mine, ...approvable.connections].flatMap((row) => row.scopes),
    ]),
  ]);
  return Response.json(
    {
      runtimeEnabled: flags.enabled,
      approvedClients: flags.approvedClients,
      writeEnabled: flags.writeEnabled,
      sharedApprovedClients,
      capabilityCatalog,
      capabilityDisplays,
      sharedDevicePairingAvailable: flags.enabled && readAiDeviceConfig() !== null,
      endpointPath: MEMBER_MCP_ENDPOINT_PATH,
      viewerUserId: actor.userId,
      businessAction: businessPolicy && { capabilities: businessPolicy.capabilities },
      businessSessions,
      ownBusinessSessionRefs,
      ownBusinessSessionReceipts,
      mine,
      approvable,
      canManageApprovers: manager,
      grants,
      groupTags,
      members,
      needsHuman,
    },
    { headers: NO_STORE_HEADERS },
  );
}

async function listActiveMembers(workspaceId: string) {
  const rows = await db.membership.findMany({
    where: { workspaceId, status: MembershipStatus.ACTIVE },
    select: { userId: true, title: true, user: { select: { name: true, email: true } } },
    orderBy: { joinedAt: "asc" },
    take: 500,
  });
  return rows.map((row) => ({ userId: row.userId, name: row.user.name, email: row.user.email, title: row.title }));
}

async function listGroupTags(workspaceId: string) {
  const rows = await db.membership.groupBy({
    by: ["groupTag"],
    where: { workspaceId, status: MembershipStatus.ACTIVE, groupTag: { not: null } },
    _count: { _all: true },
  });
  return rows
    .filter((row): row is typeof row & { groupTag: string } => Boolean(row.groupTag?.trim()))
    .map((row) => ({ groupTag: row.groupTag, members: row._count._all }));
}

export async function POST(request: Request) {
  if (runtimeOff()) return jsonError("RUNTIME_DISABLED", 404);
  const { authSessionId, actor, membership, workspace } = await currentActor();
  const parsed = actionSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return jsonError("INVALID_INPUT", 400);
  const body = parsed.data;
  try {
    switch (body.action) {
      case "request":
        return ok(await requestMemberAgentConnection({
          workspaceId: workspace.id,
          membershipId: membership.id,
          actor,
          clientType: body.clientType,
          deviceLabel: body.deviceLabel,
          resourceType: body.resourceType,
          ...(body.resourceType === SHARED_BUSINESS_READ_RESOURCE || body.resourceType === BUSINESS_ACTION_RESOURCE
            ? { scopeIds: body.scopeIds }
            : { includeWrite: body.includeWrite, includeTasks: body.includeTasks }),
        }), 201);
      case "approve":
      case "reject":
        return ok(await decideMemberAgentConnection({
          workspaceId: workspace.id,
          connectionId: body.connectionId,
          actor,
          decision: body.action,
          reason: body.reason ?? null,
        }));
      case "claim": {
        const result = await claimMemberAgentConnection({ workspaceId: workspace.id, connectionId: body.connectionId, actor });
        return ok({ ...result, tokenShownOnce: true, endpointPath: MEMBER_MCP_ENDPOINT_PATH });
      }
      case "revoke":
        return ok(await revokeMemberAgentConnection({ workspaceId: workspace.id, connectionId: body.connectionId, actor }));
      case "end_session":
        return ok(await endBusinessActionSession({ workspaceId: workspace.id, connectionId: body.connectionId, actor, managementOnly: true }));
      case "end_own_session": {
        if (!isOwnSessionEndFromWebsite(request)) return jsonError("FORBIDDEN", 403);
        return ok(await endOwnBusinessActionSession({
          workspaceId: workspace.id, connectionId: body.connectionId, sessionRef: body.sessionRef, authSessionId, actor,
        }));
      }
      case "grant_approver":
        return ok(await grantMemberApprover({
          workspaceId: workspace.id,
          actor,
          approverUserId: body.approverUserId,
          groupTag: body.groupTag,
        }), 201);
      case "revoke_approver":
        return ok(await revokeMemberApproverGrant({ workspaceId: workspace.id, actor, grantId: body.grantId }));
    }
  } catch (error) {
    if (error instanceof MemberAgentConnectionError) {
      const status =
        error.code === "NOT_FOUND" ? 404
          : error.code === "FORBIDDEN" ? 403
            : error.code === "STATE_CONFLICT" || error.code === "TOO_MANY_OPEN" ? 409
              : error.code === "RUNTIME_DISABLED" ? 404
                : 400;
      return jsonError(error.code, status);
    }
    throw error;
  }
}

function isOwnSessionEndFromWebsite(request: Request) {
  if (request.headers.has("authorization") || request.headers.get("sec-fetch-site") !== "same-origin") return false;
  const origin = ownSessionWebsiteOrigin();
  return origin !== null && request.headers.get("origin") === origin;
}

function ownSessionWebsiteOrigin() {
  try {
    return resolveTrustedPublicOrigin(process.env);
  } catch {
    return null;
  }
}

function ok(data: unknown, status = 200) {
  return Response.json(data, { status, headers: NO_STORE_HEADERS });
}

function jsonError(code: string, status: number) {
  return Response.json({ error: code }, { status, headers: NO_STORE_HEADERS });
}
