import { expect, it, vi } from "vitest";

const gate = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth/session", () => ({
  getCurrentWorkspaceSession: async () => ({
    user: { id: "person" },
    membership: { role: "OWNER" },
    workspace: { id: "personal", personalOwnerUserId: "person", defaultLocale: "zh-CN" },
  }),
}));
vi.mock("@/lib/billing/foundation", () => ({ ensureWorkspaceProcessingAllowed: gate }));
import { inviteDingTalkDirectoryUsersAction, syncAndInviteDingTalkDirectoryAction } from "./actions";

it("denies both directory invite entry points before connector work for personal owners", async () => {
  expect(await syncAndInviteDingTalkDirectoryAction({ dryRun: true })).toMatchObject({ ok: false });
  expect(await inviteDingTalkDirectoryUsersAction({ dingtalkUserIds: [] })).toMatchObject({ ok: false });
  expect(gate).not.toHaveBeenCalled();
});
