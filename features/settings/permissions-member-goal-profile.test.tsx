/**
 * @vitest-environment jsdom
 */

import "@testing-library/jest-dom/vitest";
import { ConfigProvider } from "antd";
import { createElement, type PropsWithChildren, type ReactElement } from "react";
import { render as testRender, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatPermissionDateLabel } from "./components/permissions-date-labels";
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
      groupTag: null,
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
  updateMemberBasics: () => undefined,
  updateMemberLifecycle: () => undefined,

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

    await user.click(screen.getByRole("button", { name: "Edit member" }));
    await user.click(screen.getByRole("button", { name: "Reset password" }));
    const dialog = await screen.findByRole("dialog");

    await waitFor(() =>
      expect(within(dialog).getByLabelText("My current password", { exact: true })).toBeVisible(),
    );
    expect(within(dialog).queryByText("target@example.test")).toBeNull();
    const submit = within(dialog).getByRole("button", { name: "Reset" });
    expect(submit.closest("fieldset")).toHaveClass("grid", "grid-cols-2");
    expect(submit.closest("form")?.querySelectorAll('input[type="password"]')).toHaveLength(3);
  });

  it.each(["permission", "shared", "outside"])("keeps reset refusal generic with current or legacy responses (%s)", async reason => {
    check.mockResolvedValue({ ok: false, reason });
    render(<TeamPermissionsCard {...baseProps} canManageMembers />);
    expect(screen.queryByText(/账号关联多个工作区/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "编辑成员" }));
    await userEvent.click(screen.getByRole("button", { name: "重置密码" }));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(within(dialog).getByText(/没有管理该成员密码的权限/)).toBeVisible());
    expect(screen.queryByText(/多个工作区/)).toBeNull();
    expect(dialog.querySelector('input[type="password"]')).toBeNull();
  });

  it("uses exact email lookup from the managed workspace", async () => {
    render(<TeamPermissionsCard {...baseProps} canManageMembers managedReset />);
    await userEvent.click(screen.getByRole("button", { name: "跨工作区重置密码" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByLabelText("登录邮箱"), "target@example.test");
    await userEvent.click(within(dialog).getByRole("button", { name: /查\s*找/ }));
    expect(check).toHaveBeenCalledWith({ email: "target@example.test" });
    expect(await within(dialog).findByLabelText("我的当前密码")).toBeInTheDocument();
    expect(within(dialog).getByText("target@example.test")).toBeVisible();
  });

  it("opens the selected member from a read-only table", async () => {
    render(
      createElement(TeamPermissionsCard, {
        ...baseProps,
        canManageMembers: true,
      }),
    );

    const table = screen.getByRole("table", { name: "成员列表" });
    expect(table.querySelector(".ant-table-row-expand-icon")).toBeNull();
    expect(within(table).getByText(formatPermissionDateLabel(baseProps.memberships[0].joinedAt, false))).toBeVisible();
    expect(within(table).queryByRole("textbox")).not.toBeInTheDocument();
    expect(within(table).getAllByRole("columnheader").map(header => header.textContent?.trim()).filter(Boolean)).toEqual(
      ["成员", "职位", "角色", "加入时间", "状态", "操作"],
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(within(table).queryByRole("button", { name: "更多操作" })).toBeNull();
    await userEvent.click(within(table).getByRole("button", { name: "编辑成员" }));
    await waitFor(() => expect(within(screen.getByRole("dialog")).getByText("编辑成员 · 管理员")).toBeVisible());
    expect(screen.queryByText("目标与职责")).toBeNull();
    expect(screen.getByText("基础信息")).toBeVisible();
    expect(screen.getByDisplayValue("owner@example.com")).toBeVisible();
    expect(screen.getByText("转让所有者")).toBeVisible();
  });

  it("keeps the original comparison values after a refresh of the same member", async () => {
    const save = vi.fn();
    const props = { ...baseProps, canManageMembers: true, updateMemberBasics: save };
    const { rerender } = render(<TeamPermissionsCard {...props} />);
    await userEvent.click(screen.getByText("编辑成员"));
    const member = props.memberships[0];
    await userEvent.type(screen.getByLabelText("职位"), "A");
    rerender(<TeamPermissionsCard {...props} memberships={[{ ...member, title:"New title" }]} />);
    await userEvent.click(screen.getByText("保存修改"));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0][0]).toMatchObject({title: member.title + "A", expected:{title: member.title}});
  });

  it("sorts inactive members last and denies transfers to administrators", async () => {
    const owner = baseProps.memberships[0];
    const member = { ...owner, id: "target", role: "MEMBER" as const, user: { ...owner.user, id: "target-user", name: "张三" } };
    const transfer = vi.fn(), lifecycle = vi.fn(), save = vi.fn();
    render(<TeamPermissionsCard {...baseProps} canManageMembers activeMembershipRole="ADMIN" currentUserId="admin"
      memberships={[{...member, id:"inactive", status:"INACTIVE", user:{...member.user,id:"old",name:"已停用"}}, member, owner]}
      transferOwnership={transfer} updateMemberLifecycle={lifecycle} updateMemberBasics={save} />);
    const rows = screen.getAllByRole("row");
    expect(rows.at(-1)).toHaveTextContent("已停用");
    await userEvent.click(within(rows[1]).getByText("编辑成员"));
    await userEvent.click(screen.getByText("设为非活跃"));
    expect(lifecycle).not.toHaveBeenCalled();
    await userEvent.click(await screen.findByText("确认设为非活跃"));
    expect(lifecycle).toHaveBeenCalledWith("target","INACTIVE",expect.any(Function));
    expect(screen.queryByText("转让所有者")).toBeNull();
    expect(transfer).not.toHaveBeenCalled();
  });

  it("disables changes to a member above the viewer and offers only assignable roles", async () => {
    const owner = baseProps.memberships[0];
    const admin = { ...owner, id: "admin", role: "ADMIN" as const, user: { id: "admin-user", name: "张三", email: "admin@example.com" } };
    const member = { ...admin, id: "member", role: "MEMBER" as const, user: { id: "member-user", name: "李四", email: "member@example.com" } };
    render(<TeamPermissionsCard {...baseProps} canManageMembers activeMembershipRole="BILLING_ADMIN" currentUserId="viewer"
      memberships={[admin, member]} />);
    const open = async (row: number) => {
      await userEvent.click(within(screen.getAllByRole("row")[row]).getByText("编辑成员"));
      return screen.findByRole("dialog");
    };
    const offered = async (scope: HTMLElement) => {
      await userEvent.click(within(scope).getByRole("combobox", { name: "角色" }));
      return [...document.querySelectorAll(".ant-select-item-option-content")].map(item => item.textContent);
    };
    const above = await open(1);
    for (const name of ["设为非活跃", "保存修改"]) expect(within(above).getByRole("button", { name })).toBeDisabled();
    expect(within(above).getByLabelText("职位")).toBeDisabled();
    await userEvent.click(within(above).getByRole("button", { name: /取\s*消/ }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const below = await open(2);
    for (const name of ["设为非活跃", "保存修改"]) expect(within(below).getByRole("button", { name })).toBeEnabled();
    expect(await offered(below)).toEqual(["计费管理员", "运营", "复核", "成员"]);
  });

  it("offers only assignable roles for a new member", async () => {
    render(<TeamPermissionsCard {...baseProps} canManageMembers activeMembershipRole="BILLING_ADMIN" memberships={[]} />);
    await userEvent.click(screen.getByRole("button", { name: "添加成员" }));
    await userEvent.click(within(screen.getByRole("dialog")).getByRole("combobox", { name: "角色" }));
    expect([...document.querySelectorAll(".ant-select-item-option-content")].map(item => item.textContent))
      .toEqual(["计费管理员", "运营", "复核", "成员"]);
  });

  it("lets the owner select an active account and confirm separately from saving", async () => {
    const owner = baseProps.memberships[0];
    const member = {...owner,id:"target",role:"ADMIN" as const,user:{id:"other",name:"张三",email:"other@example.com"}};
    const transfer = vi.fn(), save = vi.fn();
    render(<TeamPermissionsCard {...baseProps} canManageMembers memberships={[owner,member,
      {...member,id:"restricted",accessScope:"limited",user:{...member.user,id:"limited",name:"受限"}},
      {...member,id:"invited",status:"INVITED",user:{...member.user,id:"new",name:"待加入"}}]}
      transferOwnership={transfer} updateMemberBasics={save} />);
    await userEvent.click(within(screen.getAllByRole("row")[1]).getByText("编辑成员"));
    await userEvent.click(screen.getByText("转让所有者"));
    await userEvent.click(screen.getByRole("combobox",{name:"新所有者"}));
    expect(screen.queryByText("待加入 · other@example.com")).toBeNull();
    expect(screen.queryByText("受限 · other@example.com")).toBeNull();
    await userEvent.click(await screen.findByText("张三 · other@example.com"));
    expect(transfer).not.toHaveBeenCalled();
    await userEvent.click(screen.getByText("确认转让"));
    expect(transfer).toHaveBeenCalledWith("target","m-1",expect.any(Function));
    expect(save).not.toHaveBeenCalled();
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
