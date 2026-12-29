// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ session: vi.fn(), ticket: vi.fn(), locale: vi.fn(), findUnique: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: { membership: { findUnique: mocks.findUnique } } }));
vi.mock("@/lib/auth/session", () => ({ getCurrentBusinessActionConfirmationSessionOrNull: mocks.session }));
vi.mock("@/lib/ai-device/business-action-contract", async (original) => ({
  ...await original<typeof import("@/lib/ai-device/business-action-contract")>(), readBusinessActionConfig: () => ({}),
}));
vi.mock("@/lib/ai-device/business-action-confirmation", () => ({
  BusinessActionConfirmationError: class extends Error {}, readBusinessActionConfirmationForWebsite: mocks.ticket,
}));
vi.mock("@/lib/ai-device/business-action-confirmation-paths", () => ({ isBusinessActionConfirmationRef: () => true }));
vi.mock("@/lib/i18n/request-locale.server", () => ({ resolveRequestUiLocale: mocks.locale }));
vi.mock("@/features/settings/member-credential.client", () => ({ MemberCredential: () => null }));
vi.mock("./business-action-confirmation-actions", () => ({ BusinessActionConfirmationActions: () => null }));
import { __resetPackRegistryForTest, registerPackContributions } from "@/lib/extensions/registry-contract";
import ConfirmationPage from "@/app/operator-device/confirmations/[confirmationRef]/page";

const workspaceId = "fixture-workspace";
const member = {
  id: "fixture-membership", workspaceId, userId: "fixture-user", role: "MEMBER", status: "ACTIVE", accessScope: null as string | null,
  workspace: { id: workspaceId, status: "ACTIVE" },
};
async function shown(capability: string) {
  mocks.ticket.mockResolvedValue({ capability, summary: "示例摘要", deviceLabel: "示例终端",
    createdAt: "2026-12-10T08:00:00.000Z", confirmationRef: "fixture-ref", state: "pending", reauth: false });
  const holder = document.createElement("div");
  holder.innerHTML = renderToStaticMarkup(await ConfirmationPage({ params: Promise.resolve({ confirmationRef: "fixture-ref" }) }));
  return holder.querySelector("dd")!.textContent;
}

beforeEach(() => {
  mocks.session.mockResolvedValue({ workspaceId, userId: member.userId });
  mocks.locale.mockResolvedValue("zh-CN");
  mocks.findUnique.mockResolvedValue(member);
  registerPackContributions("fixture-pack", {
    businessCapabilityLabels: [{ workspaceIds: [workspaceId], labels: [{ id: "fixture.record.approve", label: "批准示例记录" }] }],
    businessCapabilityDescriptions: [{ workspaceIds: [workspaceId], descriptions: [{ id: "fixture.record.approve", description: "会改变记录状态。" }] }],
  });
});
afterEach(() => { __resetPackRegistryForTest(); vi.resetAllMocks(); });

describe("terminal action confirmation page", () => {
  it("shows the registered name, the ID and the description", async () => {
    expect(await shown("fixture.record.approve")).toBe("批准示例记录 fixture.record.approve会改变记录状态。");
  });

  it.each([
    ["accept", "接受"], ["approve", "批准"], ["reject", "驳回"], ["issue", "签发"], ["submit", "提交"], ["update", "更新"], ["revoke", "撤销"],
  ])("words an unnamed %s action in Chinese and adds the ID", async (action, verb) => {
    expect(await shown(`fixture.case-note.${action}`)).toBe(`${verb} fixture · case note fixture.case-note.${action}`);
  });

  it("keeps the derived wording for any other unnamed action", async () => {
    expect(await shown("fixture.case-note.read")).toBe("fixture · case note · read fixture.case-note.read");
  });

  it.each([
    ["account.member-activation.issue", "签发成员激活凭证"], ["account.member.reset-password", "重置成员登录密码"],
  ])("names the member credential action %s", async (id, label) => {
    expect(await shown(id)).toBe(`${label} ${id}`);
  });

  it("gives an external member the derived wording, without the pack's name or description", async () => {
    mocks.findUnique.mockResolvedValue({ ...member, accessScope: "fixture-surface" });
    expect(await shown("fixture.record.approve")).toBe("批准 fixture · record fixture.record.approve");
  });

  it("still renders when the name lookup fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mocks.findUnique.mockRejectedValue(new Error("private detail"));
    expect(await shown("fixture.record.approve")).toBe("批准 fixture · record fixture.record.approve");
  });

  it("keeps the English wording and reads no membership", async () => {
    mocks.locale.mockResolvedValue("en-US");
    expect(await shown("fixture.record.approve")).toBe("Approve fixture · record fixture.record.approve");
    expect(mocks.findUnique).not.toHaveBeenCalled();
  });
});
