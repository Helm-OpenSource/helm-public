// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WorkspaceSelectorPanel } from "./workspace-selector-panel";

const mocks = vi.hoisted(() => ({ choose: vi.fn(), push: vi.fn(), refresh: vi.fn() }));
vi.mock("@/features/auth/actions", () => ({ selectLoginWorkspaceAction: mocks.choose }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mocks.push, refresh: mocks.refresh }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn() } }));
afterEach(cleanup);

it("shows each organization's title and unit and enters the selected membership workspace", async () => {
  mocks.choose.mockResolvedValue({ ok: true, redirectTo: "/dashboard" });
  const common = { detailLabel: "Unit 1", roleLabel: "Member", status: "ACTIVE" as const };
  render(<WorkspaceSelectorPanel locale="en-US" options={[
    { ...common, workspaceName: "Organization A", workspaceId: "child-a" },
    { ...common, workspaceName: "Organization B", workspaceId: "child-b" },
  ]} />);
  expect(screen.getByText("Organization A")).toBeTruthy();
  expect(screen.getByText("Organization B")).toBeTruthy();
  expect(screen.getAllByText("Unit 1 · Member · Active")).toHaveLength(2);
  fireEvent.click(screen.getAllByRole("button", { name: "Enter this organization" })[1]);
  await waitFor(() => expect(mocks.push).toHaveBeenCalledWith("/dashboard"));
  expect(mocks.choose.mock.calls[0][0]).toEqual({ workspaceId: "child-b", locale: "en-US" });
});
