/**
 * @vitest-environment jsdom
 */

import { ConfigProvider } from "antd";
import type { WorkspaceRole } from "@prisma/client";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getLocalizedRoleLabels } from "@/lib/i18n/labels";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }), usePathname: () => "/setup" }));
vi.mock("@/features/settings/actions", () => ({ addOrganizationMemberAction: vi.fn(), updateWorkspaceSetupAction: vi.fn() }));

import { SetupWizard } from "./setup-wizard";

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.location.hash = ""; });

it.each<[WorkspaceRole, WorkspaceRole[]]>([
  ["OWNER", ["ADMIN", "BILLING_ADMIN", "OPERATOR", "REVIEWER", "MEMBER"]],
  ["BILLING_ADMIN", ["BILLING_ADMIN", "OPERATOR", "REVIEWER", "MEMBER"]],
  ["MEMBER", ["MEMBER"]],
])("setup offers %s only the roles they can assign", async (role, offered) => {
  const labels = getLocalizedRoleLabels("zh-CN");
  window.location.hash = "#team-invite";
  render(<ConfigProvider theme={{ token: { motion: false } }}>
    <SetupWizard workspaceName="Test" locale="zh-CN" teamMembers={[]} operator={{ userId: "me", role }} />
  </ConfigProvider>);
  await userEvent.click(await screen.findByRole("combobox", { name: "角色" }));
  const shown = [...document.querySelectorAll(".ant-select-item-option-content")].map(item => item.textContent);
  expect(shown.sort()).toEqual(offered.map(value => labels[value]).sort());
});
