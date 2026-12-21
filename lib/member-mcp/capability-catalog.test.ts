import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SHARED_APPROVED, SHARED_REQUESTED, readOfferedSharedScopes } from "@/lib/ai-device/access-contract";
import { ACTION_APPROVED, ACTION_REQUESTED, BUSINESS_ACTION_EXTERNAL_APPROVAL_SCHEMA } from "@/lib/ai-device/business-action-contract";
import {
  __resetPackRegistryForTest, registerPackContributions, type BusinessCapabilityLabelMember,
} from "@/lib/extensions/registry-contract";
import { listMyCapabilityCatalog } from "./connection-service";

const findMany = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db", () => ({ db: { memberAgentConnection: { findMany } } }));

const now = new Date("2026-12-16T00:00:00Z");
const member = {
  workspaceId: "fixture-workspace", userId: "fixture-user", id: "fixture-membership", joinedAt: now,
  role: "ADMIN", status: "ACTIVE", accessScope: null,
  workspace: { id: "fixture-workspace", status: "ACTIVE" },
} as const;

beforeEach(() => findMany.mockReset());
afterEach(() => __resetPackRegistryForTest());

describe("confirmed memory status capability catalog", () => {
  it("lists only configured capabilities with localized names and personal approval states", async () => {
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

describe("Core business capability catalog", () => {
  it("labels the configured CLI capabilities and uses only current personal approval records", async () => {
    const expected = [
      { id: "platform.blocker.references", label: "查看阻碍引用", state: "approved" },
      { id: "platform.commitment.references", label: "查看承诺引用", state: "pending" },
      { id: "platform.ai-access.session-receipt", label: "查看本人会话结束回执", state: "unapproved" },
      { id: "platform.runtime-problem-space.brief-generate", label: "生成或刷新问题空间简报", state: "unapproved" },
      { id: "platform.runtime-problem-space.brief-generation-result", label: "查看问题空间简报操作结果", state: "approved" },
    ];
    const [blockers, commitments, sessionReceipt, briefGenerate, briefResult] = expected.map(({ id }) => id);
    const approval = (scopes: unknown, status: string = ACTION_APPROVED, claimDeadlineAt = new Date("2026-12-16T01:00:00Z")) => ({
      resourceType: "business_action", clientType: "operator_cli", destinationPolicyRef: null,
      scopesJson: JSON.stringify(scopes), claimDeadlineAt, expiresAt: null, status,
    });
    findMany.mockResolvedValue([
      approval([blockers, briefResult]),
      approval([commitments, briefResult], ACTION_REQUESTED),
      approval([sessionReceipt], ACTION_APPROVED, now),
      approval({
        schema: BUSINESS_ACTION_EXTERNAL_APPROVAL_SCHEMA,
        externalScope: "fixture-external",
        capabilities: [briefGenerate],
      }),
      approval(["platform.ai-access.list"]),
    ]);

    const { business } = await listMyCapabilityCatalog(member, [
      blockers, commitments, sessionReceipt, briefGenerate, briefResult, "fixture.unlabeled",
    ], {}, now);
    expect(business).toEqual(expected);
    expect(findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: {
        workspaceId: member.workspaceId, userId: member.userId, membershipId: member.id,
        OR: [
          { status: { in: expect.arrayContaining([ACTION_REQUESTED]) }, requestedAt: { gte: member.joinedAt } },
          { status: { in: expect.arrayContaining([ACTION_APPROVED]) }, decidedAt: { gte: member.joinedAt } },
        ],
      },
    }));
    expect(await listMyCapabilityCatalog(member, [commitments], {}, now)).toEqual({
      business: [{ id: commitments, label: "查看承诺引用", state: "pending" }], shared: [],
    });
  });
});

describe("shared read capability catalog", () => {
  it("labels the five gateway scopes and reflects only matching destination approvals", async () => {
    const destinations = { codex: "fixture.managed.v1" };
    expect(await listMyCapabilityCatalog(member, [], {}, now)).toEqual({ business: [], shared: [] });
    expect(await listMyCapabilityCatalog(member, [], destinations, now)).toEqual({ business: [], shared: [] });
    expect(findMany).not.toHaveBeenCalled();

    const connection = (id: string, status: string, destinationPolicyRef = "fixture.managed.v1") => ({
      resourceType: "shared_business_read", clientType: "codex", destinationPolicyRef,
      scopesJson: JSON.stringify([id]), claimDeadlineAt: new Date("2026-12-16T01:00:00Z"), expiresAt: null, status,
    });
    findMany.mockResolvedValue([
      connection("ops.lines.read", SHARED_APPROVED),
      connection("cases.assigned-counts.read", SHARED_REQUESTED),
      connection("finance.wallet-summary.read", SHARED_APPROVED, "fixture.retired.v1"),
    ]);

    const offered = readOfferedSharedScopes(JSON.stringify({
      sharedBusinessAiAccess: true, sharedBusinessAiDestinationPolicies: destinations,
    }));
    const { shared } = await listMyCapabilityCatalog(member, [], destinations, now, offered);
    expect(shared).toHaveLength(9);
    expect(shared.slice(4)).toEqual([
      { id: "ops.lines.read", label: "查询线路外呼提交量", state: "approved" },
      { id: "cases.assigned-counts.read", label: "查看本人分派案件数", state: "pending" },
      { id: "finance.wallet-summary.read", label: "查看计费钱包余额", state: "unapproved" },
      { id: "bd.my-opportunities.read", label: "查看本人商机", state: "unapproved" },
      { id: "seat.dial-status.read", label: "查看坐席拨号状态", state: "unapproved" },
    ]);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ workspaceId: member.workspaceId, userId: member.userId, membershipId: member.id }),
    }));
  });
});

describe("pack business capability catalog", () => {
  const capability = "fixture.record.read";
  const label = "查看示例记录";
  const empty = { business: [], shared: [] };

  it("resolves only offered entries for the active internal member of the registered workspace", async () => {
    const getAccess = vi.fn((subject: BusinessCapabilityLabelMember) => subject.role === "ADMIN");
    registerPackContributions("fixture-pack", {
      businessCapabilityLabels: [{ workspaceIds: [member.workspaceId], labels: [{ id: capability, label }], getAccess }],
    });
    expect(await listMyCapabilityCatalog(member, [], {}, now)).toEqual(empty);
    expect(await listMyCapabilityCatalog({ ...member, accessScope: "unregistered-surface" }, [capability], {}, now)).toEqual(empty);
    expect(await listMyCapabilityCatalog({ ...member, status: "INACTIVE" }, [capability], {}, now)).toEqual(empty);
    expect(await listMyCapabilityCatalog({ ...member, workspace: { ...member.workspace, status: "SUSPENDED" } },
      [capability], {}, now)).toEqual(empty);
    expect(await listMyCapabilityCatalog({ ...member, workspace: { ...member.workspace, id: "fixture-other-workspace" } },
      [capability], {}, now)).toEqual(empty);
    expect(await listMyCapabilityCatalog({
      ...member, workspaceId: "fixture-other-workspace", workspace: { id: "fixture-other-workspace", status: "ACTIVE" },
    }, [capability], {}, now)).toEqual(empty);
    expect(getAccess).not.toHaveBeenCalled();
    expect(findMany).not.toHaveBeenCalled();

    findMany.mockResolvedValueOnce([{
      resourceType: "business_action", clientType: "operator_cli", destinationPolicyRef: null,
      scopesJson: JSON.stringify([capability]), status: ACTION_REQUESTED, claimDeadlineAt: null, expiresAt: null,
    }]).mockResolvedValueOnce([]);
    expect(await listMyCapabilityCatalog(member, [capability], {}, now)).toEqual({
      business: [{ id: capability, label, state: "pending" }], shared: [],
    });
    const otherMember = { ...member, userId: "fixture-other-user", id: "fixture-other-membership" };
    expect(await listMyCapabilityCatalog(otherMember, [capability], {}, now)).toEqual({
      business: [{ id: capability, label, state: "unapproved" }], shared: [],
    });
    expect(findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        workspaceId: otherMember.workspaceId, userId: otherMember.userId, membershipId: otherMember.id,
      }),
    }));
    expect(await listMyCapabilityCatalog({ ...otherMember, role: "MEMBER" }, [capability], {}, now)).toEqual(empty);
    expect(await listMyCapabilityCatalog({
      ...member, workspaceId: "fixture-other-workspace", workspace: { id: "fixture-other-workspace", status: "ACTIVE" },
    }, [capability], {}, now)).toEqual(empty);
    expect(findMany).toHaveBeenCalledTimes(2);
    expect(getAccess).toHaveBeenCalledTimes(3);
    expect(getAccess).toHaveBeenLastCalledWith({
      id: otherMember.id, userId: otherMember.userId, workspaceId: otherMember.workspaceId, role: "MEMBER",
      status: "ACTIVE", accessScope: null,
    }, capability);
  });

  it("omits a label when its member check fails while preserving the existing Core entries", async () => {
    registerPackContributions("fixture-pack", {
      businessCapabilityLabels: [{
        workspaceIds: [member.workspaceId], labels: [{ id: capability, label }],
        getAccess: async () => { throw new Error("Fixture unavailable"); },
      }],
    });
    findMany.mockResolvedValue([]);
    expect(await listMyCapabilityCatalog(member, [capability, "platform.blocker.references", "fixture.unknown"], {}, now)).toEqual({
      business: [{ id: "platform.blocker.references", label: "查看阻碍引用", state: "unapproved" }], shared: [],
    });
  });

  it("offers shared read capabilities only as the workspace policy lists them", async () => {
    findMany.mockResolvedValue([{
      resourceType: "shared_business_read", clientType: "codex", destinationPolicyRef: "fixture.managed.v1",
      scopesJson: JSON.stringify(["identity.read", "diag.production.read"]), claimDeadlineAt: new Date("2026-12-17T00:00:00Z"),
      expiresAt: null, status: "shared_approved",
    }]);
    const destinations = { codex: "fixture.managed.v1" };
    const { shared } = await listMyCapabilityCatalog(member, [], destinations, now,
      ["identity.read", "principal.read", "diag.production.read", "unregistered.scope.read"]);
    expect(shared).toEqual([
      { id: "identity.read", label: "查看接入身份", state: "approved" },
      { id: "principal.read", label: "查询本金", state: "unapproved" },
      { id: "diag.production.read", label: "生产诊断读取（绑定时必须输入登录密码）", state: "approved" },
    ]);
    expect((await listMyCapabilityCatalog(member, [], destinations, now)).shared).toEqual([]);
  });
});
