import type { Membership, WorkspaceRole } from "@prisma/client";
import { allowsMemberChange } from "@/lib/auth/member-rank";
import { canManageWorkspaceMembers } from "@/lib/auth/settings-governance";

/** Whether the caller, as the writing transaction reads them, manages members at all and this one in particular. */
export function mayManageMember(
  me: Pick<Membership, "userId" | "role" | "status" | "accessScope"> | null | undefined,
  target: Pick<Membership, "userId" | "role"> | null,
  nextRole?: WorkspaceRole,
) {
  return !!me && me.status === "ACTIVE" && !me.accessScope && canManageWorkspaceMembers(me.role) &&
    allowsMemberChange(me, target, nextRole);
}
