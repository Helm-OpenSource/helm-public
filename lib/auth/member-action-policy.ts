import type { Membership } from "@prisma/client";
import { canManageWorkspaceMembers } from "./settings-governance";

export const memberWriteScopes = Object.freeze({
  "members.add": "account.member.add",
  "members.edit": "account.member.update-basics",
  "members.change-role": "account.member.change-role",
  "members.update-group-tag": "account.member.update-group-tag",
  "members.deactivate": "account.member.deactivate",
  "members.reactivate": "account.member.reactivate",
  "members.transfer-ownership": "account.organization.transfer-ownership",
  "members.reset-password": "account.member.reset-password",
  "members.issue-activation": "account.member-activation.issue",
});

const scopes = new Set<string>(Object.values(memberWriteScopes));
export function isMemberWriteScope(scope: string) {
  return scopes.has(scope);
}

// The same role gate protects the terminal, the website preview and the decision transaction.
export function allowsMemberAction(
  member: Pick<Membership, "role" | "status" | "accessScope"> | null,
  scope: string,
) {
  if (!isMemberWriteScope(scope) || member?.status !== "ACTIVE" || member.accessScope !== null ||
      !canManageWorkspaceMembers(member.role)) return false;
  if (scope === memberWriteScopes["members.transfer-ownership"]) return member.role === "ADMIN";
  if (scope === memberWriteScopes["members.reset-password"] || scope === memberWriteScopes["members.issue-activation"]) {
    return member.role === "ADMIN" || member.role === "OWNER";
  }
  return true;
}
