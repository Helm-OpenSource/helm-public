import type { Membership, WorkspaceRole } from "@prisma/client";

const memberRank: Record<WorkspaceRole, number> = {
  OWNER: 5, ADMIN: 4, BILLING_ADMIN: 3, OPERATOR: 2, REVIEWER: 2, MEMBER: 1,
};
const within = (role: WorkspaceRole, limit: WorkspaceRole) => memberRank[role] <= memberRank[limit];

/**
 * The role hierarchy every member change follows, on the website and in the terminal: nobody changes their own
 * role, changes a member above their own role, or assigns a role above it. Equal roles manage each other.
 * It narrows who may be managed; whether the caller manages members at all, direct OWNER assignment and
 * ownership transfer keep their own checks. Callers pass roles read by the transaction that writes.
 */
export function allowsMemberChange(
  actor: Pick<Membership, "userId" | "role">,
  target: Pick<Membership, "userId" | "role"> | null,
  nextRole?: WorkspaceRole,
) {
  if (target && !within(target.role, actor.role)) return false;
  if (nextRole === undefined || nextRole === target?.role) return true;
  return target?.userId !== actor.userId && within(nextRole, actor.role);
}
