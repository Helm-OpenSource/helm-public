import { ActorType, MembershipStatus, WorkspaceRole, type Prisma, type Membership } from "@prisma/client";
import { validateOwnershipTransfer } from "@/lib/auth/membership-lifecycle";
import { writeAuditLog } from "@/lib/audit";
import { isSeatDeviceAuthDeploymentEnabled } from "@/lib/seat-device/contract";
import { isSeatDeviceRevocationObserved, type SeatDeviceRevocationNotice } from "@/lib/seat-device/revocation-observer";
import { revokeSeatDevicesInTx } from "@/lib/seat-device/store-tokens";
import { isMemberMailEnabled } from "@/lib/feature-flags";
import { revokeBusinessActionsOfDepartedMemberInTx } from "@/lib/ai-device/business-action-device";
import { disconnectMailboxesForDepartedMember } from "@/lib/mail/connect";

type Actor = {id:string; name:string};
export async function changeStatusInTx(tx: Prisma.TransactionClient, workspace:{id:string}, user:Actor,
  targetMembership: Pick<Membership,"id"|"joinedAt"|"status"|"userId">, nextStatus:MembershipStatus) {
  const current = await tx.membership.findUniqueOrThrow({where:{id:targetMembership.id}});
  if (current.workspaceId !== workspace.id || current.userId !== targetMembership.userId ||
      current.status !== targetMembership.status) throw new Error("membership_changed");
  if (current.role === WorkspaceRole.OWNER && current.status === MembershipStatus.ACTIVE &&
      nextStatus !== MembershipStatus.ACTIVE) {
    const remaining = await tx.membership.count({where:{
      workspaceId:workspace.id, role:WorkspaceRole.OWNER, status:MembershipStatus.ACTIVE,
      accessScope:null, userId:{not:current.userId},
    }});
    if (!remaining) throw new Error("last_owner");
  }
  if (nextStatus !== MembershipStatus.INACTIVE && await tx.accountHold.findFirst({where:{held:true,userId:targetMembership.userId}})) {
    throw new Error("account_unavailable");
  }
  const nextJoinedAt =
    nextStatus === MembershipStatus.ACTIVE && targetMembership.status !== MembershipStatus.ACTIVE
      ? new Date()
      : targetMembership.joinedAt;

  // A member leaving ACTIVE loses every seat desktop device in the same
  // transaction (design D1 §4.6): otherwise a device not used while the
  // member was inactive would work again once they are re-activated. Only
  // while the deployment switch is on: until then the device table may not
  // be readable by this process, and no device can be used anyway.
    const revoked: SeatDeviceRevocationNotice[] = [];
    const updated = await tx.membership.update({
      where: { id: targetMembership.id },
      data: {
        status: nextStatus,
        joinedAt: nextJoinedAt,
      },
    });
    if (updated.status !== MembershipStatus.ACTIVE && isSeatDeviceAuthDeploymentEnabled()) {
      await revokeSeatDevicesInTx(tx, {
        workspaceId: workspace.id,
        membershipId: targetMembership.id,
        reason: "membership_inactive",
        actor: { userId: user.id, name: user.name },
        // Collected only for a registered observer: the pin read it may take
        // is then skipped for every deployment without one.
        onRevoked: isSeatDeviceRevocationObserved() ? (notice) => revoked.push(notice) : undefined,
      });
    }
    // Leaving the workspace disconnects the member's personal mailbox in the
    // same transaction, exactly as if they had disconnected it. Only while member mail is
    // on, for the same reason as the seat devices: until then this process
    // may hold no grant on the mail tables.
    if (updated.status !== MembershipStatus.ACTIVE && isMemberMailEnabled()) {
      await disconnectMailboxesForDepartedMember(tx, {
        workspaceId: workspace.id,
        userId: targetMembership.userId,
        now: new Date(),
      });
    }
    // Leaving also ends the member's business-action approvals, which pairing
    // does not consume: a re-activated member must request again and be
    // approved by someone else. Only while member connections are on, for the
    // same reason as above.
    if (updated.status !== MembershipStatus.ACTIVE && process.env.HELM_MEMBER_MCP_ENABLED === "true") {
      await revokeBusinessActionsOfDepartedMemberInTx(tx, {
        workspaceId: workspace.id,
        userId: targetMembership.userId,
        by: { userId: user.id, name: user.name },
        now: new Date(),
      });
    }
    return { updated, revokedDevices: revoked };
  }

function getOwnershipTransferGuardMessage(
  code: "OWNER_REQUIRED" | "TARGET_ALREADY_OWNER" | "TARGET_MUST_BE_ACTIVE" | "SELF_TRANSFER_NOT_ALLOWED",
  english: boolean,
) {
  switch (code) {
    case "OWNER_REQUIRED":
      return english
        ? "Only the current owner can transfer ownership."
        : "只有当前所有者可以转让组织所有权。";
    case "SELF_TRANSFER_NOT_ALLOWED":
      return english ? "Choose another active member as the next owner." : "请选择另一位活跃成员作为新负责人。";
    case "TARGET_ALREADY_OWNER":
      return english ? "This member is already an owner." : "该成员已经是负责人。";
    case "TARGET_MUST_BE_ACTIVE":
      return english
        ? "Ownership can only be transferred to an active member."
        : "组织所有权只能转移给活跃成员。";
  }
}

export async function transferOwnerInTx(tx: Prisma.TransactionClient, workspaceId:string, user:Actor,
  data:{membershipId:string; ownerId:string}, english:boolean) {
  const invalid = { ok:false as const, error:english ? "Check the current owner and target." : "请刷新核对当前负责人和接任人。" };
    const actor = await tx.membership.findUnique({ where: { workspaceId_userId: {workspaceId, userId:user.id} } });
    if (!actor || actor.status !== "ACTIVE" || actor.accessScope !== null || actor.role !== "OWNER" || actor.id !== data.ownerId) return invalid;
    const target = await tx.membership.findFirst({
      where: { workspaceId, id:data.membershipId, accessScope:null },
      include: { user: { select: {id:true} } },
    });
    if (!target?.user) return invalid;
    const guard = validateOwnershipTransfer({
      actorRole:actor.role, actorUserId:user.id, targetRole:target.role, targetStatus:target.status, targetUserId:target.userId,
    });
    if (!guard.ok) return { ok:false as const, error:getOwnershipTransferGuardMessage(guard.code, english) };
    const owners = await tx.membership.findMany({ where:{ workspaceId, role:"OWNER", status:"ACTIVE" }, take:2 });
    if (owners.length !== 1 || owners[0].id !== data.ownerId) return invalid;
    const owner = owners[0];
    await tx.membership.update({ where:{id:owner.id}, data:{role:"ADMIN"} });
    await tx.membership.update({ where:{id:target.id}, data:{role:"OWNER"} });
    await writeAuditLog({
      workspaceId, userId:user.id, actor:user.name, actorType:ActorType.USER,
      actionType:"ORGANIZATION_OWNERSHIP_TRANSFERRED", targetType:"Membership", targetId:target.id,
      summary: english ? "Transferred ownership" : "已转移组织所有权",
      payload:{previousOwnerUserId:owner.userId, nextOwnerUserId:target.userId, previousOwnerRoleAfterTransfer:WorkspaceRole.ADMIN},
      sourcePage:"/settings",
    }, { client:tx });
    return {ok:true as const};
}
