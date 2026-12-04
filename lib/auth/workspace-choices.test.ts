import { afterEach, describe, expect, it, vi } from "vitest";
import { getWorkspaceChoices, labelLoginWorkspaceChoices } from "./workspace-choices";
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
