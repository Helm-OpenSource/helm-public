import "server-only";

import { MembershipStatus, type Prisma } from "@prisma/client";
import { isWorkspaceAllowedForDeployment } from "@/lib/auth/deployment-entry";
import { externalScopeOf } from "@/lib/auth/external-member-scope";
import { readMemberMcpWorkspaceFlags, type MemberMcpClientType } from "@/lib/member-mcp/contract";
import { readSharedBusinessAccessPolicy, SHARED_APPROVED, SHARED_BUSINESS_READ_RESOURCE } from "./access-contract";
import { readSharedDeviceStanding, sharedDeviceStandingSelect } from "./shared-device-standing";

// Caller establishes the authoritative subject and workspace. No browser-session or write access here.
type ApprovalIdentity = {
  subjectId: string; workspaceId: string; resource: string; clientType: MemberMcpClientType;
};

export async function readApprovalMembership(
  tx: Prisma.TransactionClient, { subjectId, workspaceId }: Pick<ApprovalIdentity, "subjectId" | "workspaceId">,
) {
  const [member, workspace] = await Promise.all([
    tx.membership.findUnique({
      where: { workspaceId_userId: { workspaceId, userId: subjectId } },
      select: { id: true, status: true, accessScope: true, joinedAt: true },
    }),
    tx.workspace.findUnique({
      where: { id: workspaceId },
      select: { status: true, slug: true, systemKey: true, featureFlagsJson: true },
    }),
  ]);
  if (member?.status !== MembershipStatus.ACTIVE || externalScopeOf(member) !== null
    || workspace?.status !== "ACTIVE" || !isWorkspaceAllowedForDeployment(workspace)) return null;
  return { membershipId: member.id, joinedAt: member.joinedAt, featureFlagsJson: workspace.featureFlagsJson };
}

export async function readApprovalProjection(
  tx: Prisma.TransactionClient, identity: ApprovalIdentity,
  { membershipId, joinedAt, featureFlagsJson }: NonNullable<Awaited<ReturnType<typeof readApprovalMembership>>>, now: Date,
) {
  const { subjectId, workspaceId, resource, clientType } = identity;
  const flags = readMemberMcpWorkspaceFlags(featureFlagsJson);
  const policy = readSharedBusinessAccessPolicy(featureFlagsJson);
  if (!flags.enabled || !flags.approvedClients.includes(clientType) || !policy?.destinations[clientType]
    || (policy.notAfter && policy.notAfter <= now)) return { ...identity, state: "disabled" as const };
  const approved = await tx.memberAgentConnection.findMany({
    where: { workspaceId, userId: subjectId, membershipId, clientType,
      resourceType: SHARED_BUSINESS_READ_RESOURCE, status: SHARED_APPROVED,
      decidedAt: { gte: joinedAt }, claimDeadlineAt: { gt: now } },
    select: { ...sharedDeviceStandingSelect, claimDeadlineAt: true },
    take: 2,
  });
  if (approved.length === 0) return { ...identity, state: "unapproved" as const };
  const [row] = approved;
  if (approved.length !== 1 || !row?.claimDeadlineAt) return { ...identity, state: "unknown" as const };
  const standing = await readSharedDeviceStanding(tx, row, resource, now);
  if (!standing) return { ...identity, state: "unknown" as const };
  return { ...identity, state: "approved" as const, scopeIds: standing.identity.scopes,
    expiresAt: new Date(Math.min(row.claimDeadlineAt.getTime(), standing.notAfter)).toISOString() };
}
