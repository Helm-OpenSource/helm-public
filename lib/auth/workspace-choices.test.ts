import { afterEach, describe, expect, it, vi } from "vitest";
import { getWorkspaceChoices, groupLoginWorkspaceChoices, labelLoginWorkspaceChoices } from "./workspace-choices";
import { __resetPackRegistryForTest, getLoginWorkspaceLabels, registerPackContributions } from "@/lib/extensions/registry-contract";

const member = (workspaceId: string, name: string, status = "ACTIVE") => ({
  workspaceId, role: "MEMBER" as const, status,
  workspace: { name, slug: workspaceId },
});
afterEach(() => vi.unstubAllEnvs());
describe("workspace choices", () => {
  it("lists active memberships before invitations and excludes revoked or unknown statuses", () => {
    const rows = [member("invite", "A", "INVITED"), member("b", "B"), member("a", "A"), member("revoked", "Revoked", "INACTIVE"), member("unknown", "Unknown", "OTHER")];
    const result = getWorkspaceChoices(rows, "en-US");
    expect(result.map((choice) => choice.workspaceId)).toEqual(["a", "b", "invite"]);
    expect(rows[0].workspaceId).toBe("invite");
    expect(result[0]).toEqual({ workspaceId: "a", workspaceName: "A", roleLabel: "Member", status: "ACTIVE" });
  });
  it("excludes memberships outside the deployment allowlist", () => {
    vi.stubEnv("HELM_DEPLOYMENT_ENTRY_PROFILE", "tenant");
    vi.stubEnv("HELM_DEPLOYMENT_ENTRY_HOME_PATH", "/workspace");
    vi.stubEnv("HELM_DEPLOYMENT_ALLOWED_WORKSPACE_SLUGS", "allowed");
    const result = getWorkspaceChoices([member("allowed", "Allowed"), member("other", "Other")], "zh-CN");
    expect(result).toEqual([{ workspaceId: "allowed", workspaceName: "Allowed", roleLabel: "成员", status: "ACTIVE" }]);
  });
  it("does not expose membership details beyond the choice fields", () => {
    const row = { ...member("a", "A"), privateNotes: "internal", user: { email: "member@example.com" } };
    expect(Object.keys(getWorkspaceChoices([row], "zh-CN")[0]).sort()).toEqual(["roleLabel", "status", "workspaceId", "workspaceName"]);
  });

  it("labels only offered memberships and keeps the selected workspace ID, role and status", async () => {
    const choices = getWorkspaceChoices([member("a", "Unit"), member("b", "Unit"), member("c", "Direct", "INVITED"), member("d", "Removed", "INACTIVE")], "en-US");
    const labels = vi.fn().mockResolvedValue([
      { workspaceId: "b", title: "East", detail: "Unit B" },
      { workspaceId: "a", title: "West", detail: "Unit A" },
      { workspaceId: "d", title: "Hidden", detail: "Hidden" },
    ]);
    const result = await labelLoginWorkspaceChoices(choices, "user", "en-US", labels);
    expect(labels).toHaveBeenCalledExactlyOnceWith({ userId: "user", workspaceIds: ["a", "b", "c"], locale: "en-US" });
    expect(result).toEqual([
      { ...choices[1], workspaceName: "East", detailLabel: "Unit B" },
      { ...choices[0], workspaceName: "West", detailLabel: "Unit A" },
      choices[2],
    ]);
  });

  it("groups only labeled organization IDs and retains every offered workspace", async () => {
    const choices = getWorkspaceChoices([
      member("direct", "Direct"),
      member("agency-a", "Unit A"),
      member("agency-b", "Unit B", "INVITED"),
      member("other", "Unit C"),
      member("unmapped", "Same name"),
    ], "en-US");
    const labeled = await labelLoginWorkspaceChoices(choices, "user", "en-US", async () => [
      { workspaceId: "direct", title: "Same name", organizationKey: "one" },
      { workspaceId: "agency-a", title: "Same name", detail: "Unit A", organizationKey: "one" },
      { workspaceId: "agency-b", title: "Same name", detail: "Unit B", organizationKey: "one" },
      { workspaceId: "other", title: "Same name", organizationKey: "two" },
      { workspaceId: "forbidden", title: "Same name", organizationKey: "one" },
    ]);
    const groups = groupLoginWorkspaceChoices(labeled);
    expect(groups.map(group => group.name)).toEqual(["Same name", "Same name", "Same name"]);
    expect(groups.map(group => group.workspaces.map(workspace => workspace.workspaceId))).toEqual([
      ["direct", "agency-a", "agency-b"], ["unmapped"], ["other"],
    ]);
    expect(groups[0].workspaces[2].status).toBe("INVITED");
  });

  it("uses a detail supplied by a later member of a same-named organization", () => {
    const [a, b, c] = getWorkspaceChoices(
      [member("a", "Same name"), member("b", "Same name"), member("c", "Same name")], "en-US",
    );
    expect(groupLoginWorkspaceChoices([
      { ...a, organizationKey: "one" },
      { ...b, organizationKey: "one", organizationDetail: "First company" },
      { ...c, organizationKey: "two" },
    ])).toEqual([
      { name: "Same name", detail: "First company", workspaces: [a, b] },
      { name: "Same name", workspaces: [c] },
    ]);
  });

  it("distinguishes individually listed same-named workspaces using provider details", async () => {
    const choices = getWorkspaceChoices([member("a", "Unit A"), member("b", "Unit B"), member("c", "Unit C")], "en-US");
    const labeled = await labelLoginWorkspaceChoices(choices, "user", "en-US", async () => [
      { workspaceId: "a", title: "Same name", organizationDetail: "First" },
      { workspaceId: "b", title: "Same name", organizationDetail: "Second" },
      { workspaceId: "c", title: "Unique name", organizationDetail: "Not needed" },
    ]);
    expect(groupLoginWorkspaceChoices(labeled).map(({ detail, workspaces }) => [detail, workspaces.map(workspace => workspace.workspaceId)]))
      .toEqual([["First", ["a"]], ["Second", ["b"]], [undefined, ["c"]]]);
  });

  it("keeps original choices if there is no provider or its read fails", async () => {
    const choices = getWorkspaceChoices([member("a", "Unit")], "en-US");
    expect(await labelLoginWorkspaceChoices(choices, "user", "en-US")).toBe(choices);
    expect(await labelLoginWorkspaceChoices(choices, "user", "en-US", async () => { throw Error(); })).toBe(choices);
  });

  it("accepts a title without a secondary label", async () => {
    const choices = getWorkspaceChoices([member("a", "Unit")], "en-US");
    const result = await labelLoginWorkspaceChoices(choices, "user", "en-US", async () => [
      { workspaceId: "a", title: "Organization" },
    ]);
    expect(result).toEqual([{ ...choices[0], workspaceName: "Organization" }]);
  });

  it("keeps the first label provider and reports a second registration", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    __resetPackRegistryForTest();
    try {
      const first = async () => [];
      registerPackContributions("unit-a", { loginWorkspaceLabels: first });
      registerPackContributions("unit-b", { loginWorkspaceLabels: async () => [] });
      expect(getLoginWorkspaceLabels()).toBe(first);
      expect(warn).toHaveBeenCalledExactlyOnceWith("login_workspace_labels_duplicate_provider");
    } finally {
      __resetPackRegistryForTest();
      warn.mockRestore();
    }
  });

  it("returns the original choices when a provider never settles", async () => {
    vi.useFakeTimers();
    try {
      const choices = getWorkspaceChoices([member("a", "Unit")], "en-US");
      const result = labelLoginWorkspaceChoices(choices, "user", "en-US", () => new Promise(() => {}));
      await vi.advanceTimersByTimeAsync(1500);
      expect(await result).toBe(choices);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

it("keeps separate organizations with identical names and never fabricates primary access", async () => {
  const choices = getWorkspaceChoices([member("a", "A"), member("b", "B"), member("c", "C")], "en-US");
  const labeled = await labelLoginWorkspaceChoices(choices, "user", "en-US", async () => [
    { workspaceId: "hidden", title: "Shared", organizationKey: "one", organizationEntry: "primary" },
    ...choices.map(({ workspaceId }) => ({
      workspaceId, title: "Shared", organizationEntry: "unit" as const,
      organizationKey: workspaceId === "c" ? "two" : "one", detail: workspaceId,
      organizationDetail: workspaceId === "c" ? "Second" : "First",
    })),
  ]);
  expect(groupLoginWorkspaceChoices(labeled).map(group => [group.detail, group.workspaces.map(w => w.workspaceId)]))
    .toEqual([["First", ["a"]], ["Second", ["c"]]]);
  expect(labeled.map(w => w.workspaceId)).toEqual(["a", "b", "c"]);
});
