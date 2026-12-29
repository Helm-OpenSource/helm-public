import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const findUnique = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db", () => ({ db: { membership: { findUnique } } }));
import { __resetPackRegistryForTest, registerPackContributions } from "@/lib/extensions/registry-contract";
import { describeCapabilities, describeCapabilityForUser } from "./capability-names";

const workspace = { id: "fixture-workspace", status: "ACTIVE" as const };
const member = {
  id: "fixture-membership", workspaceId: workspace.id, userId: "fixture-user",
  role: "MEMBER" as const, status: "ACTIVE" as const, accessScope: null,
};
const labels = [
  { id: "fixture.record.read", label: "查看示例记录" }, { id: "fixture.plain.read", label: "查看普通记录" },
];

afterEach(() => { __resetPackRegistryForTest(); findUnique.mockReset(); });

describe("capability names shown to people", () => {
  it("joins Core and pack names with registered descriptions, and leaves an unnamed capability out", async () => {
    registerPackContributions("fixture-pack", {
      businessCapabilityLabels: [{ workspaceIds: [workspace.id], labels }],
      businessCapabilityDescriptions: [
        { id: "fixture.record.read", description: "不修改数据。" },
        { id: "identity.read", description: "只核对本次接入。" },
        { id: "fixture.unnamed.read", description: "没有名称的说明。" },
      ],
    });
    expect(await describeCapabilities(member, workspace, [
      "identity.read", "platform.blocker.list", "fixture.record.read", "fixture.plain.read", "fixture.unnamed.read", "fixture.record.read",
    ])).toEqual({
      "identity.read": { label: "查看接入身份", description: "只核对本次接入。" },
      "platform.blocker.list": { label: "查看阻碍" },
      "fixture.record.read": { label: "查看示例记录", description: "不修改数据。" },
      "fixture.plain.read": { label: "查看普通记录" },
    });
  });

  it("keeps the registry's own viewer checks, description included", async () => {
    registerPackContributions("fixture-pack", {
      businessCapabilityLabels: [{ workspaceIds: [workspace.id], labels, getAccess: (viewer) => viewer.role === "ADMIN" }],
      businessCapabilityDescriptions: [{ id: "fixture.record.read", description: "不修改数据。" }],
    });
    const ids = ["fixture.record.read"];
    expect(await describeCapabilities(member, workspace, ids)).toEqual({});
    expect(await describeCapabilities({ ...member, role: "ADMIN", accessScope: "fixture-surface" }, workspace, ids)).toEqual({});
    expect(await describeCapabilities({ ...member, role: "ADMIN" }, workspace, ids)).toHaveProperty(["fixture.record.read", "label"], "查看示例记录");
  });

  it("reads the membership for a page that holds only its session ids", async () => {
    findUnique.mockResolvedValueOnce({ ...member, workspace }).mockResolvedValueOnce(null);
    expect(await describeCapabilityForUser(workspace.id, member.userId, "platform.blocker.list")).toEqual({ label: "查看阻碍" });
    expect(await describeCapabilityForUser(workspace.id, member.userId, "platform.blocker.list")).toBeUndefined();
  });
});
