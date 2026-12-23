import "server-only";

import { MembershipStatus, type Prisma } from "@prisma/client";
import { isWorkspaceAllowedForDeployment } from "@/lib/auth/deployment-entry";
import { externalScopeOf } from "@/lib/auth/external-member-scope";
import { readMemberMcpWorkspaceFlags, type MemberMcpClientType } from "@/lib/member-mcp/contract";
import {
  SHARED_BUSINESS_READ_RESOURCE, effectiveSharedScopes, readSharedBusinessAccessPolicy, readStoredSharedBusinessScopes,
  sharedApprovalInMembership, sharedScopeAllowedForRole, sharedScopeRequiresSupervisor,
} from "./access-contract";
import type { AiDeviceIdentity } from "./device-contract";

export const sharedDeviceStandingSelect = {
  id: true, workspaceId: true, userId: true, membershipId: true,
  clientType: true, resourceType: true, destinationPolicyRef: true, scopesJson: true, decidedAt: true,
} as const satisfies Prisma.MemberAgentConnectionSelect;

type StandingConnection = Prisma.MemberAgentConnectionGetPayload<{ select: typeof sharedDeviceStandingSelect }>;

// Every device grant requires live workspace and membership standing. Only
// business actions can supply an approval bound to an external member scope.
// The shared-read family uses the default internal-only check.
export async function readDeviceMemberStanding(
  tx: Prisma.TransactionClient, row: Pick<StandingConnection, "workspaceId" | "membershipId" | "userId">,
  approvedExternalScope: string | null = null,
) {
  const [workspace, membership, user] = await Promise.all([
    tx.workspace.findUnique({ where: { id: row.workspaceId }, select: { status: true, slug: true, systemKey: true, featureFlagsJson: true } }),
    tx.membership.findUnique({
      where: { id: row.membershipId },
      select: { userId: true, workspaceId: true, status: true, accessScope: true, joinedAt: true },
    }),
    tx.user.findUnique({ where: { id: row.userId }, select: { passwordSetAt: true } }),
  ]);
  return projectDeviceMemberStanding(row, approvedExternalScope, workspace, membership, user);
}

export function projectDeviceMemberStanding(
  row: Pick<StandingConnection, "workspaceId" | "userId">,
  approvedExternalScope: string | null,
  workspace: { status: string; slug: string; systemKey: string | null; featureFlagsJson: string | null } | null,
  membership: { userId: string; workspaceId: string; status: string; accessScope: string | null; joinedAt: Date } | null,
  user: { passwordSetAt: Date | null } | null,
) {
  const externalScope = externalScopeOf(membership);
  if (!user || workspace?.status !== "ACTIVE" || !isWorkspaceAllowedForDeployment(workspace) || membership?.status !== MembershipStatus.ACTIVE
    || membership.userId !== row.userId || membership.workspaceId !== row.workspaceId || externalScope === "unknown" || externalScope !== approvedExternalScope) return null;
  return {
    featureFlagsJson: workspace.featureFlagsJson,
    externalScope,
    generations: { passwordSetAt: user.passwordSetAt, membershipJoinedAt: membership.joinedAt },
  };
}

// This shared check only uses the caller's transaction; it does not instantiate a database client.
export async function readSharedDeviceStanding(tx: Prisma.TransactionClient, row: StandingConnection, audience: string, now: Date) {
  if (row.resourceType !== SHARED_BUSINESS_READ_RESOURCE || !row.destinationPolicyRef) return null;
  const member = await readDeviceMemberStanding(tx, row);
  if (!member || !sharedApprovalInMembership(row.decidedAt, member.generations.membershipJoinedAt)) return null;
  const flags = readMemberMcpWorkspaceFlags(member.featureFlagsJson);
  const policy = readSharedBusinessAccessPolicy(member.featureFlagsJson);
  const client = row.clientType as MemberMcpClientType;
  // Approved scopes the workspace no longer offers drop out here, so every
  // claim, refresh and introspection sees the narrowed set at once.
  const scopes = policy ? effectiveSharedScopes(readStoredSharedBusinessScopes(row.scopesJson), policy.offeredScopes) : [];
  if (!flags.enabled || !flags.approvedClients.includes(client) || !policy ||
    policy.destinations[client] !== row.destinationPolicyRef || scopes.length === 0 ||
    (policy.notAfter && policy.notAfter <= now)) return null;
  // Only role-restricted scopes need another membership column read.
  const membership = scopes.some(sharedScopeRequiresSupervisor)
    ? await tx.membership.findUnique({ where: { id: row.membershipId }, select: { role: true } }) : null;
  const liveScopes = scopes.filter((scope) => sharedScopeAllowedForRole(scope, membership?.role ?? null));
  if (liveScopes.length === 0) return null;
  const identity: AiDeviceIdentity = {
    subjectId: row.userId, workspaceId: row.workspaceId, membershipId: row.membershipId,
    connectionId: row.id, audience, scopes: liveScopes, destinationPolicyRef: row.destinationPolicyRef,
  };
  return {
    identity, notAfter: policy.notAfter?.getTime() ?? Number.POSITIVE_INFINITY,
    generations: member.generations,
  };
}
