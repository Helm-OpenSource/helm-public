/**
 * @vitest-environment jsdom
 */

import "@testing-library/jest-dom/vitest";
import { ConfigProvider } from "antd";
import { createElement, type PropsWithChildren, type ReactElement } from "react";
import { render as testRender, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TeamPermissionsCard } from "@/features/settings/components/permissions-settings";

const check = vi.hoisted(() => vi.fn());
vi.mock("@/features/auth/password-actions", () => ({ checkResetAction: check, changePasswordAction: vi.fn() }));

function render(element: ReactElement) {
  return testRender(element, {
    wrapper: ({ children }: PropsWithChildren) =>
      createElement(ConfigProvider, { theme: { token: { motion: false } } }, children),
  });
}

const baseProps = {
  activeMembershipRole: "OWNER" as const,
  activeOwnerCount: 1,
  addMember: () => undefined,
  canManageConnectors: false,
  dingtalkDirectoryInviteDryRun: null,
  currentUserId: "user-1",
  english: false,
  inviteGuidance: {
    title: "测试邀请",
    summary: "测试摘要",
    description: "测试说明",
    acceptanceHint: "测试提示",
  },
  inviteSelectedDingTalkDirectoryUsers: () => undefined,
  dingtalkInvitePending: false,
  memberDraft: {
    email: "",
    name: "",
    role: "MEMBER" as const,
    title: "",
    rolePresetKey: "GENERAL_OPERATOR" as const,
  },
  memberships: [
    {
      id: "m-1",
      role: "OWNER" as const,
      status: "ACTIVE" as const,
      joinedAt: new Date("2026-05-14T08:00:00.000Z"),
      title: "负责人",
      goalTitle: "本月销售推进",
      goalDescription: "确保重点客户推进到下一里程碑",
      goalItemsJson: JSON.stringify(["推进A客户复盘", "完成B客户方案"]),
      jobResponsibilities: "负责销售推进与跨团队协同",
      persona: null,
      rolePresetKey: null,
      definitionDraftJson: null,
      definitionAcceptedJson: null,
      user: {
        id: "user-1",
        name: "管理员",
        email: "owner@example.com",
      },
    },
  ],
  pending: false,
  roleLabelsByLocale: {
    OWNER: "负责人",
    BILLING_ADMIN: "计费管理员",
    ADMIN: "管理员",
    OPERATOR: "运营",
    REVIEWER: "复核",
    MEMBER: "成员",
  },
  rolePresetOptions: [
    {
      key: "GENERAL_OPERATOR" as const,
      label: "销售代表",
      summary: "默认销售职责",
    },
  ],
  setMemberDraft: () => undefined,
  transferOwnership: () => undefined,
  updateMemberGoalProfile: () => undefined,
  updateMemberLifecycle: () => undefined,
  updateMemberRole: () => undefined,
};

const dingtalkDryRunWithInviteDetail = {
  recordedAt: new Date("2026-07-02T08:00:00.000Z"),
  processed: 1,
  createdUsers: 0,
  reusedUsers: 1,
  upsertedMemberships: 1,
  sentMessages: 1,
  skipped: 0,
  skippedNoMobile: 0,
  nameCollisionResolved: 0,
  errors: [],
  details: [
    {
      dingtalkUserId: "dt-user-1",
      unionId: null,
      name: "坐席一",
      mobile: "5550100001",
      normalizedPhone: "+15550100001",
      title: "回款顾问",
      jobNumber: "A001",
      deptIds: [1001],
      isLeader: false,
      placeholderEmail: "agent1-zj@example.com",
      userResolution: "REUSED_BY_PLACEHOLDER_EMAIL" as const,
      membershipStatus: "INVITED_UPSERTED" as const,
      messageStatus: "SENT" as const,
      note: null,
    },
  ],
};

beforeEach(() => {
  Object.defineProperties(HTMLElement.prototype, {
    hasPointerCapture: { configurable: true, value: () => false },
    releasePointerCapture: { configurable: true, value: () => undefined },
    setPointerCapture: { configurable: true, value: () => undefined },
    scrollIntoView: { configurable: true, value: () => undefined },
  });
});

beforeEach(() => {
  check.mockResolvedValue({ ok: true, membershipId: "m-1", email: "target@example.test" });
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
    matches: false,
    media: query,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; },
  })));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("team permissions member goal profile", () => {
  it("opens an English password reset dialog with a labeled password input", async () => {
    const user = userEvent.setup();
    render(
      <TeamPermissionsCard
        {...baseProps}
        canManageMembers
        english
      />,
    );

    await user.click(screen.getByRole("button", { name: "Reset password" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Reset member password", { exact: true })).toBeInTheDocument();
    await waitFor(() =>
      expect(within(dialog).getByLabelText("My current password", { exact: true })).toBeVisible(),
    );
  });

  it("only explains refusal inside the dialog", async () => {
    check.mockResolvedValue({ ok: false, reason: "shared" });
    render(<TeamPermissionsCard {...baseProps} canManageMembers />);
    expect(screen.queryByText(/账号关联多个工作区/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "重置密码" }));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(within(dialog).getByText(/账号关联多个工作区/)).toBeVisible());
    expect(dialog.querySelector("input")).toBeNull();
  });

  it("uses exact email lookup from the managed workspace", async () => {
    render(<TeamPermissionsCard {...baseProps} canManageMembers managedReset />);
    await userEvent.click(screen.getByRole("button", { name: "跨工作区重置密码" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByLabelText("登录邮箱"), "target@example.test");
    await userEvent.click(within(dialog).getByRole("button", { name: /查\s*找/ }));
    expect(check).toHaveBeenCalledWith({ email: "target@example.test" });
    expect(await within(dialog).findByLabelText("我的当前密码")).toBeInTheDocument();
  });

  it("opens the selected member from a read-only table", async () => {
    render(
      createElement(TeamPermissionsCard, {
        ...baseProps,
        canManageMembers: true,
      }),
    );

    const table = screen.getByRole("table", { name: "成员列表" });
    expect(within(table).queryByRole("textbox")).not.toBeInTheDocument();
    expect(within(table).getAllByRole("columnheader").map(header => header.textContent?.trim()).filter(Boolean)).toEqual(
      ["成员", "职位", "角色", "分组", "状态", "操作"],
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(within(table).queryByRole("button", { name: "更多操作" })).toBeNull();
    await userEvent.click(within(table).getByRole("button", { name: "编辑成员" }));
    await waitFor(() => expect(within(screen.getByRole("dialog")).getByText("编辑成员 · 管理员")).toBeVisible());
    expect(screen.getByText("目标与职责")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "保存目标与职责" })).toBeInTheDocument();
    expect(screen.getByDisplayValue("本月销售推进")).toBeInTheDocument();
  });

  it("opens and dismisses the add form from above an empty table", async () => {
    render(createElement(TeamPermissionsCard, {
      ...baseProps,
      canManageMembers: true,
      memberships: [],
    }));
    const trigger = screen.getByRole("button", { name: "添加成员" });
    await userEvent.click(trigger);
    const dialog = screen.getByRole("dialog");
    await waitFor(() => expect(within(dialog).getByText("添加成员", { exact: true })).toBeVisible());
    expect(within(dialog).getByPlaceholderText("成员邮箱或手机号")).toBeVisible();
    expect(within(dialog).getByRole("button", { name: "添加团队成员" })).toBeDisabled();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("hides goal profile editor when canManageMembers is false", () => {
    render(
      createElement(TeamPermissionsCard, {
        ...baseProps,
        canManageMembers: false,
      }),
    );

    expect(screen.queryByRole("button", { name: "更多操作" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "添加成员" })).not.toBeInTheDocument();
    expect(screen.queryByText("目标与职责")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "保存目标与职责" })).not.toBeInTheDocument();
  });

  it("shows Aliyun seat binding action in the pending invite detail action column", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ ok: true, bindings: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );

    render(
      createElement(TeamPermissionsCard, {
        ...baseProps,
        canManageConnectors: true,
        canManageMembers: true,
        dingtalkDirectoryInviteDryRun: dingtalkDryRunWithInviteDetail,
      }),
    );

    await userEvent.click(screen.getByText("成员邀请与坐席绑定"));
    expect(
      await screen.findByRole("button", { name: "绑定坐席" }),
    ).toBeInTheDocument();
  });

  it("requires an explicit skill group selection before provisioning one Aliyun seat", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            bindings: [],
            skillGroups: [
              {
                skillGroupId: "skill-collection@hangzhou_call",
                skillGroupName: "collection",
                displayName: "催收一组",
              },
            ],
            skillGroupLookup: { ok: true },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            helmUserId: "user-agent-1",
            aliyunAgentId: "agent-1@hangzhou_call",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();

    render(
      createElement(TeamPermissionsCard, {
        ...baseProps,
        canManageConnectors: true,
        canManageMembers: true,
        dingtalkDirectoryInviteDryRun: dingtalkDryRunWithInviteDetail,
      }),
    );

    await user.click(screen.getByText("成员邀请与坐席绑定"));
    await user.click(await screen.findByRole("button", { name: "绑定坐席" }));
    const provisionButton = await screen.findByRole("button", { name: "自动开通" });
    expect(provisionButton).toBeDisabled();

    await user.click(screen.getByRole("combobox", { name: "技能组" }));
    await user.click(await screen.findByRole("option", { name: "催收一组" }));
    expect(provisionButton).toBeEnabled();
    await user.click(provisionButton);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const provisionRequest = fetchMock.mock.calls[1]?.[1] as RequestInit;
    expect(JSON.parse(String(provisionRequest.body))).toEqual({
      action: "provision",
      helmUserEmail: "agent1-zj@example.com",
      skillGroupRef: "skill-collection@hangzhou_call",
    });
  });
});
