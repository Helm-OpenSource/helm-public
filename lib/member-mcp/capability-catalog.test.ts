import { describe, expect, it, vi } from "vitest";
import { listMyCapabilityCatalog } from "./connection-service";

const findMany = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db", () => ({ db: { memberAgentConnection: { findMany } } }));

describe("confirmed memory status capability catalog", () => {
  it("lists only configured capabilities with localized names and personal approval states", async () => {
    const now = new Date("2026-12-16T00:00:00Z");
    const member = {
      workspaceId: "fixture-workspace", userId: "fixture-user", id: "fixture-membership", joinedAt: now,
    };
    const connection = (id: string, status: string) => ({
      resourceType: "business_action", clientType: "operator_cli", destinationPolicyRef: null,
      scopesJson: JSON.stringify([id]), claimDeadlineAt: new Date("2026-12-16T01:00:00Z"), expiresAt: null, status,
    });
    findMany.mockResolvedValue([
      connection("platform.blocker.status-read", "action_approved"),
      connection("platform.blocker.change-status", "action_requested"),
      connection("platform.blocker.resolve", "action_approved"),
    ]);
    const configured = [
      "platform.blocker.status-read", "platform.blocker.change-status",
      "platform.commitment.status-read", "platform.commitment.change-status",
    ];
    const projected = await listMyCapabilityCatalog(member, configured, {}, now);
    expect(projected).toEqual({
      business: [
        { id: "platform.blocker.status-read", label: "查询阻碍状态", state: "approved" },
        { id: "platform.blocker.change-status", label: "更改阻碍状态", state: "pending" },
        { id: "platform.commitment.status-read", label: "查询承诺状态", state: "unapproved" },
        { id: "platform.commitment.change-status", label: "更改承诺状态", state: "unapproved" },
      ],
      shared: [],
    });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ workspaceId: member.workspaceId, userId: member.userId, membershipId: member.id }),
    }));
    const configuredResolve = await listMyCapabilityCatalog(member, ["platform.blocker.resolve"], {}, now);
    expect(configuredResolve.business).toEqual([
      { id: "platform.blocker.resolve", label: "解决阻碍", state: "approved" },
    ]);
  });
});
