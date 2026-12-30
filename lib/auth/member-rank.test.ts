import { WorkspaceRole } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { canResetMember } from "./managed-reset";
import { activationTargetRoles } from "./member-activation-policy";
import { allowsMemberChange } from "./member-rank";

const roles = Object.values(WorkspaceRole);
// Every role each actor may manage or assign, written out so a changed rank shows up here.
const reach: Record<WorkspaceRole, WorkspaceRole[]> = {
  OWNER: ["OWNER", "ADMIN", "BILLING_ADMIN", "OPERATOR", "REVIEWER", "MEMBER"],
  ADMIN: ["ADMIN", "BILLING_ADMIN", "OPERATOR", "REVIEWER", "MEMBER"],
  BILLING_ADMIN: ["BILLING_ADMIN", "OPERATOR", "REVIEWER", "MEMBER"],
  OPERATOR: ["OPERATOR", "REVIEWER", "MEMBER"],
  REVIEWER: ["OPERATOR", "REVIEWER", "MEMBER"],
  MEMBER: ["MEMBER"],
};
const actor = (role: WorkspaceRole) => ({ userId: "actor", role });
const other = (role: WorkspaceRole) => ({ userId: "other", role });

describe("member role hierarchy", () => {
  it.each(roles)("%s manages and adds equal or lower roles only", role => {
    expect(roles.filter(target => allowsMemberChange(actor(role), other(target))).sort()).toEqual([...reach[role]].sort());
    expect(roles.filter(next => allowsMemberChange(actor(role), null, next)).sort()).toEqual([...reach[role]].sort());
  });

  it.each(roles.flatMap(role => roles.map(target => [role, target] as const)))(
    "%s changing the role of %s needs both roles within reach", (role, target) => {
      for (const next of roles) {
        expect(allowsMemberChange(actor(role), other(target), next), `to ${next}`)
          .toBe(reach[role].includes(target) && reach[role].includes(next));
      }
    });

  it.each(roles)("%s edits their own details but never their own role", role => {
    expect(allowsMemberChange(actor(role), actor(role))).toBe(true);
    for (const next of roles) expect(allowsMemberChange(actor(role), actor(role), next), `to ${next}`).toBe(next === role);
  });

  it("refuses a role it does not know", () => {
    const unknown = "UNKNOWN" as WorkspaceRole;
    expect(allowsMemberChange(actor(unknown), other("MEMBER"))).toBe(false);
    expect(allowsMemberChange(actor("OWNER"), other(unknown))).toBe(false);
    expect(allowsMemberChange(actor("OWNER"), null, unknown)).toBe(false);
  });

  // These two keep their own, narrower lists.
  it.each(roles)("password reset and activation by %s stay within the hierarchy", role => {
    for (const target of roles) {
      if (canResetMember(role, target)) expect(allowsMemberChange(actor(role), other(target)), `reset ${target}`).toBe(true);
    }
    for (const target of activationTargetRoles(role)) {
      expect(allowsMemberChange(actor(role), other(target)), `activate ${target}`).toBe(true);
    }
  });
});
