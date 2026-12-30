import type { WorkspaceRole } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/audit", () => ({ writeAuditLog: vi.fn() }));
vi.mock("./deployment-entry", () => ({ isWorkspaceAllowedForDeployment: () => true }));
import { answerInvitation, inviteExisting, registerExplicitInvitations } from "./workspace-invitations";

registerExplicitInvitations();
const tx = {
  $queryRaw: vi.fn(), $executeRaw: vi.fn(),
  membership: { findUnique: vi.fn(), create: vi.fn() },
  workspaceJoinInvitation: { upsert: vi.fn(), findFirst: vi.fn() },
};
const inviter = (role: WorkspaceRole) => [{ role, slug: "test", systemKey: null, configuration: null }];
const details = { workspaceId: "ws", inviterId: "inviter", userId: "invited", persona: "Test", rolePresetKey: "GENERAL_OPERATOR", definitionJson: "{}" };
const issue = (role: WorkspaceRole) => inviteExisting(tx as never, { ...details, contact: "invited@example.test", role });

describe("invitations follow the role hierarchy", () => {
  beforeEach(() => {
    vi.clearAllMocks(); tx.$queryRaw.mockReset();
    tx.membership.findUnique.mockResolvedValue(null);
    tx.$executeRaw.mockResolvedValue(1);
  });

  it("offers a role up to the inviter's own", async () => {
    tx.$queryRaw.mockResolvedValueOnce(inviter("BILLING_ADMIN"));
    await expect(issue("ADMIN")).rejects.toThrow("Invitation unavailable");
    expect(tx.workspaceJoinInvitation.upsert).not.toHaveBeenCalled();
    tx.$queryRaw.mockResolvedValueOnce(inviter("BILLING_ADMIN")).mockResolvedValueOnce([{ id: "invited" }]);
    await issue("BILLING_ADMIN");
    expect(tx.workspaceJoinInvitation.upsert).toHaveBeenCalledOnce();
  });

  it("checks the inviter's current role again on acceptance", async () => {
    tx.workspaceJoinInvitation.findFirst.mockResolvedValue({ ...details, id: "offer", role: "ADMIN" });
    const recipient = [{ userId: "invited", slug: "test", systemKey: null, email: "invited@example.test", phone: null }];
    tx.$queryRaw.mockResolvedValueOnce(recipient).mockResolvedValueOnce(inviter("BILLING_ADMIN"));
    expect(await answerInvitation(tx as never, "session", "offer", true)).toBe(false);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(tx.membership.create).not.toHaveBeenCalled();
    tx.$queryRaw.mockResolvedValueOnce(recipient).mockResolvedValueOnce(inviter("ADMIN"));
    expect(await answerInvitation(tx as never, "session", "offer", true)).toBe(true);
    expect(tx.membership.create).toHaveBeenCalledOnce();
  });
});
