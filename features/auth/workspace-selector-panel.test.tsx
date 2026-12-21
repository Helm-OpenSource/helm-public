// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { groupLoginWorkspaceChoices, labelLoginWorkspaceChoices } from "@/lib/auth/workspace-choices";
import { WorkspaceSelectorPanel } from "./workspace-selector-panel";

const mocks = vi.hoisted(() => ({ choose: vi.fn(), push: vi.fn(), refresh: vi.fn() }));
vi.mock("@/features/auth/actions", () => ({ selectLoginWorkspaceAction: mocks.choose }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mocks.push, refresh: mocks.refresh }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn() } }));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it("shows each organization's title and unit and enters the selected membership workspace", async () => {
  mocks.choose.mockResolvedValue({ ok: true, redirectTo: "/dashboard" });
  const common = { detailLabel: "Unit 1", roleLabel: "Member", status: "ACTIVE" as const };
  render(<WorkspaceSelectorPanel locale="en-US" organizations={groupLoginWorkspaceChoices([
    { ...common, workspaceName: "Organization A", workspaceId: "child-a" },
    { ...common, workspaceName: "Organization B", workspaceId: "child-b" },
  ])} />);
  expect(screen.getByText("Organization A")).toBeTruthy();
  expect(screen.getByText("Organization B")).toBeTruthy();
  expect(screen.getAllByText("Unit 1 · Member · Active")).toHaveLength(2);
  fireEvent.click(screen.getAllByRole("button", { name: "Enter this organization" })[1]);
  await waitFor(() => expect(mocks.push).toHaveBeenCalledWith("/dashboard"));
  expect(mocks.choose.mock.calls[0][0]).toEqual({ workspaceId: "child-b", locale: "en-US" });
});


it("shows one organization entry and lets the member select an authorized unit", async () => {
  mocks.choose.mockResolvedValue({ ok: true, redirectTo: "/dashboard" });
  const common = { workspaceName: "Shared company", roleLabel: "Member", status: "ACTIVE" as const };
  render(<WorkspaceSelectorPanel locale="en-US" organizations={groupLoginWorkspaceChoices([
    { ...common, organizationKey: "company-a", workspaceId: "direct" },
    { ...common, organizationKey: "company-a", organizationDetail: "ID A", workspaceId: "unit-1", detailLabel: "Unit 1" },
    { ...common, organizationKey: "company-a", organizationDetail: "ID A", workspaceId: "unit-2", detailLabel: "Unit 2" },
    { ...common, organizationKey: "company-b", organizationDetail: "ID B", workspaceId: "other" },
  ])} />);
  const entries = screen.getAllByText("Shared company", { selector: "span" });
  expect(entries).toHaveLength(2);
  const [firstEntry] = entries;
  expect(screen.getAllByRole("button", { name: "Enter this organization" })).toHaveLength(1);
  const group = firstEntry.closest("details")!;
  expect(within(group).getByText("ID A")).toBeTruthy();
  expect(screen.getByText("ID B")).toBeTruthy();
  expect(group.open).toBe(false);
  fireEvent.click(firstEntry.closest("summary")!);
  expect(group.open).toBe(true);
  const row = within(group).getByText("Unit 2").closest("li")!;
  fireEvent.click(within(row).getByRole("button", { name: "Enter workspace" }));
  await waitFor(() => expect(mocks.push).toHaveBeenCalledWith("/dashboard"));
  expect(mocks.choose.mock.calls[0][0]).toEqual({ workspaceId: "unit-2", locale: "en-US" });
});


it("uses original workspace names inside an organization when the provider omits details", async () => {
  const common = { roleLabel: "Member", status: "ACTIVE" as const };
  const choices = await labelLoginWorkspaceChoices([
    { ...common, workspaceId: "north", workspaceName: "North workspace" },
    { ...common, workspaceId: "south", workspaceName: "South workspace" },
  ], "user", "en-US", async ({ workspaceIds }) => workspaceIds.map(workspaceId => ({
    workspaceId,
    title: "Organization",
    organizationKey: "org",
  })));
  render(<WorkspaceSelectorPanel locale="en-US" organizations={groupLoginWorkspaceChoices(choices)} />);
  fireEvent.click(screen.getByText("Organization"));
  expect(screen.getByText("North workspace")).toBeTruthy();
  expect(screen.getByText("South workspace")).toBeTruthy();
});

it.each([
  ["ACTIVE", "enterprise"],
  ["INVITED", "unit-a"],
] as const)("offers a single entry with a %s primary workspace", async (status, expected) => {
  mocks.choose.mockResolvedValue({ ok: true, redirectTo: "/dashboard" });
  const common = { workspaceName: "Company", roleLabel: "Member", status: "ACTIVE" as const };
  const choices = await labelLoginWorkspaceChoices([
    { ...common, workspaceId: "unit-a" },
    { ...common, workspaceId: "unit-b" },
    { ...common, workspaceId: "enterprise", status },
  ], "member", "zh-CN", async ({ workspaceIds }) => workspaceIds.map(workspaceId => ({
    workspaceId, organizationKey: "company", title: "公司",
    organizationEntry: workspaceId === "enterprise" ? "primary" as const : "unit" as const,
    detail: workspaceId === "enterprise" ? "总部" : workspaceId,
  })));
  render(<WorkspaceSelectorPanel locale="zh-CN" organizations={groupLoginWorkspaceChoices(choices)} />);
  expect(screen.getAllByRole("button")).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "进入该组织" }));
  await waitFor(() => expect(mocks.push).toHaveBeenCalledWith("/dashboard"));
  expect(mocks.choose.mock.calls[0][0].workspaceId).toBe(expected);
  expect(choices).toHaveLength(3);
});
