import { afterEach, expect, it, vi } from "vitest";
import { syncAndInviteDingTalkDirectory } from "./dingtalk-directory-invite";

const mocks = vi.hoisted(() => ({
  workspace: vi.fn(), user: vi.fn(), update: vi.fn(), upsert: vi.fn(), config: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ db: {
  auditLog: { create: vi.fn() },
  workspace: { findUnique: mocks.workspace },
  user: { findUnique: mocks.user, update: mocks.update },
  membership: { upsert: mocks.upsert },
} }));
vi.mock("@/lib/auth/workspace-invitations", () => ({ explicitInvitationsEnabled: () => true }));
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
