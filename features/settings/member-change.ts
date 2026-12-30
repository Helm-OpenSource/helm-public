import type { Membership, Prisma, WorkspaceRole } from "@prisma/client";
import { db } from "@/lib/db";
import { allowsMemberChange } from "@/lib/auth/member-rank";
import { canManageWorkspaceMembers } from "@/lib/auth/settings-governance";

class MemberChangeRefused extends Error {}

/** Reads the caller's current role in the writing transaction; `target` must come from the same transaction. */
export async function requireMemberChange(tx: Prisma.TransactionClient, actor: { workspaceId: string; userId: string },
  target: Pick<Membership, "userId" | "role"> | null, nextRole?: WorkspaceRole) {
  const me = await tx.membership.findUnique({ where: { workspaceId_userId: actor } });
  if (!me || me.status !== "ACTIVE" || me.accessScope || !canManageWorkspaceMembers(me.role) ||
      !allowsMemberChange(me, target, nextRole)) throw new MemberChangeRefused();
}

/** The same check for a member that already exists, returning the row it was made on. */
export async function requireManageableMember(tx: Prisma.TransactionClient, actor: { workspaceId: string; userId: string },
  membershipId: string, nextRole?: WorkspaceRole) {
  const target = await tx.membership.findUniqueOrThrow({ where: { id: membershipId, workspaceId: actor.workspaceId } });
  await requireMemberChange(tx, actor, target, nextRole);
  return target;
}

/** Serializable keeps the roles checked inside `work` locked until its writes commit. */
export async function changeMember<T>(english: boolean, work: (tx: Prisma.TransactionClient) => Promise<T>) {
  try {
    return { ok: true as const, value: await db.$transaction(work, { isolationLevel: "Serializable" }) };
  } catch (error) {
    if (error instanceof MemberChangeRefused) {
      return { ok: false as const, error: english
        ? "You cannot change your own role, or manage or assign a role above your own."
        : "不能修改自己的角色，也不能管理或授予高于自己的角色。" };
    }
    if (error && typeof error === "object" && "code" in error && error.code === "P2034") {
      return { ok: false as const, error: english ? "Member details changed. Refresh and retry." : "成员资料已变化，请刷新后重试。" };
    }
    throw error;
  }
}
