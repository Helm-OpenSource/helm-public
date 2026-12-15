import "server-only";

import { MembershipStatus, type Prisma } from "@prisma/client";
import { isWorkspaceAllowedForDeployment } from "@/lib/auth/deployment-entry";
import { externalScopeOf } from "@/lib/auth/external-member-scope";
import { readMemberMcpWorkspaceFlags, type MemberMcpClientType } from "@/lib/member-mcp/contract";
import { SHARED_BUSINESS_READ_RESOURCE, readSharedBusinessAccessPolicy, readStoredSharedBusinessScopes, sharedApprovalInMembership } from "./access-contract";
import type { AiDeviceIdentity } from "./device-contract";

export const sharedDeviceStandingSelect = {
  id: true, workspaceId: true, userId: true, membershipId: true,
  clientType: true, resourceType: true, destinationPolicyRef: true, scopesJson: true, decidedAt: true,
} as const satisfies Prisma.MemberAgentConnectionSelect;

type StandingConnection = Prisma.MemberAgentConnectionGetPayload<{ select: typeof sharedDeviceStandingSelect }>;

// The member side of every device credential: a live deployment workspace, the
// same active internal membership, and the password and membership generations
// a grant must still match. Uses only the caller's client.
export async function readDeviceMemberStanding(
  tx: Prisma.TransactionClient, row: Pick<StandingConnection, "workspaceId" | "membershipId" | "userId">,
) {
  const [workspace, membership, user] = await Promise.all([
    tx.workspace.findUnique({ where: { id: row.workspaceId }, select: { status: true, slug: true, systemKey: true, featureFlagsJson: true } }),
    tx.membership.findUnique({
      where: { id: row.membershipId },
      select: { userId: true, workspaceId: true, status: true, accessScope: true, joinedAt: true },
    }),
    tx.user.findUnique({ where: { id: row.userId }, select: { passwordSetAt: true } }),
  ]);
  if (!user || workspace?.status !== "ACTIVE" || !isWorkspaceAllowedForDeployment(workspace) || membership?.status !== MembershipStatus.ACTIVE
    || membership.userId !== row.userId || membership.workspaceId !== row.workspaceId || externalScopeOf(membership) !== null) return null;
  return {
    featureFlagsJson: workspace.featureFlagsJson,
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
  const scopes = readStoredSharedBusinessScopes(row.scopesJson);
  if (!flags.enabled || !flags.approvedClients.includes(client) || !policy ||
    policy.destinations[client] !== row.destinationPolicyRef || scopes.length === 0 ||
    (policy.notAfter && policy.notAfter <= now)) return null;
  const identity: AiDeviceIdentity = {
    subjectId: row.userId, workspaceId: row.workspaceId, membershipId: row.membershipId,
    connectionId: row.id, audience, scopes, destinationPolicyRef: row.destinationPolicyRef,
  };
  return {
    identity, notAfter: policy.notAfter?.getTime() ?? Number.POSITIVE_INFINITY,
    generations: member.generations,
  };
}
