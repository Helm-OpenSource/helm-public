import { afterEach, expect, it, vi } from "vitest";
import { syncAndInviteDingTalkDirectory } from "./dingtalk-directory-invite";

const mocks = vi.hoisted(() => ({
  workspace: vi.fn(), user: vi.fn(), update: vi.fn(), upsert: vi.fn(), config: vi.fn(),
  explicit: vi.fn(), membership: vi.fn(), transaction: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ db: {
  auditLog: { create: vi.fn() },
  workspace: { findUnique: mocks.workspace },
  user: { findUnique: mocks.user, update: mocks.update },
  membership: { upsert: mocks.upsert },
  $transaction: mocks.transaction,
} }));
vi.mock("@/lib/auth/workspace-invitations", () => ({ explicitInvitationsEnabled: mocks.explicit }));
vi.mock("@/lib/connectors/dingtalk", () => ({
  getDingTalkAppMessageConfig: mocks.config,
  fetchDingTalkAppAccessToken: async () => ({ accessToken: "fake" }),
}));
const request = {
  workspaceId: "ws", operator: "tester", targetUserIds: ["employee"],
  confirmation: { confirmedByUserId: "operator", confirmedAt: new Date(), sourcePage: "/settings" },
};
afterEach(() => { vi.resetAllMocks(); vi.unstubAllGlobals(); });

it.each([true, false])("rejects personal directory sync before discovery (dryRun %s)", async dryRun => {
  mocks.workspace.mockResolvedValue({ id: "ws", personalOwnerUserId: "owner" });
  await expect(syncAndInviteDingTalkDirectory({ ...request, dryRun })).rejects.toThrow("Personal workspaces");
  expect(mocks.config).not.toHaveBeenCalled();
});
it.each(["phone", "email"])("requires acceptance for a directory match by %s", async match => {
  mocks.explicit.mockReturnValue(true);
  mocks.workspace.mockResolvedValue({ id: "ws", personalOwnerUserId: null });
  mocks.config.mockReturnValue({ agentId: "fake" });
  if (match === "email") mocks.user.mockResolvedValueOnce(null);
  mocks.user.mockResolvedValue({ id: "existing", phone: null });
  const fetchDetail = vi.fn().mockResolvedValue(Response.json({
    errcode: 0, result: { name: "Test", mobile: "13800000000" },
  }));
  vi.stubGlobal("fetch", fetchDetail);
  const result = await syncAndInviteDingTalkDirectory({ ...request, dryRun: false });
  expect(result.errors[0]).toContain("explicit invitation required");
  expect(result.skipped).toBe(1);
  expect(mocks.update).not.toHaveBeenCalled();
  expect(mocks.upsert).not.toHaveBeenCalled();
  expect(fetchDetail).toHaveBeenCalledTimes(1);
});

it.each([
  ["OPERATOR", "ADMIN", false], ["ADMIN", "OWNER", false], ["OPERATOR", "REVIEWER", true], ["OWNER", "ADMIN", true],
] as const)("%s syncing an existing %s member writes: %s", async (operatorRole, role, written) => {
  mocks.explicit.mockReturnValue(false);
  mocks.workspace.mockResolvedValue({ id: "ws", personalOwnerUserId: null });
  mocks.config.mockReturnValue({ agentId: "fake" });
  mocks.user.mockResolvedValueOnce(null).mockResolvedValue({ id: "existing", phone: null, title: null });
  mocks.membership.mockImplementation(async ({ where }) => where.workspaceId_userId.userId === "operator"
    ? { userId: "operator", role: operatorRole, status: "ACTIVE" } : { userId: "existing", role, status: "INACTIVE" });
  mocks.transaction.mockImplementation(work => work({
    accountHold: { findFirst: async () => null }, user: { update: mocks.update },
    membership: { findUnique: mocks.membership, upsert: mocks.upsert },
  }));
  vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => Response.json({
    errcode: 0, result: { name: "Test", mobile: "13800000000", title: "Agent" },
  })));
  const { details } = await syncAndInviteDingTalkDirectory({ ...request, dryRun: false });
  expect(mocks.upsert).toHaveBeenCalledTimes(written ? 1 : 0);
  expect(mocks.update).toHaveBeenCalledTimes(written ? 2 : 0);
  expect(details[0].note === "操作人无权更新该成员").toBe(!written);
  expect(details[0].membershipStatus).toBe(written ? "INVITED_UPSERTED" : "SKIPPED");
});
