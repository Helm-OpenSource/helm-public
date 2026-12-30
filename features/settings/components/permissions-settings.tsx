"use client";

import { Collapse, Divider, Form } from "antd";

import { Checkbox } from "antd";
import {
  Avatar, Badge as AntBadge, Button as AntButton, ConfigProvider,
  Input as AntInput, Modal, Select as AntSelect, Table, Tabs, Tag,
  type TableColumnsType,
} from "antd";
import { ResetMemberPanel } from "@/features/auth/reset-member-panel";
import { MemberActivationAdmin } from "@/features/auth/member-activation-admin";
import { allowsMemberChange } from "@/lib/auth/member-rank";

import {
  Fragment,
  useEffect,
  useId,
  useMemo,
  useState,
  useSyncExternalStore,
  type ComponentPropsWithoutRef,
  type Dispatch,
  type SetStateAction,
} from "react";
import { Button } from "@/components/ui/antd-action-button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "antd";
import { Select } from "antd";

import type { SettingsClientProps } from "@/features/settings/types/settings-client-props";
import { formatPermissionDateLabel } from "./permissions-date-labels";
import { RoleGuide } from "./settings-display";

type SettingsMembership = SettingsClientProps["data"]["memberships"][number];
type SettingsActiveMembershipRole =
  SettingsClientProps["data"]["organizationSummary"]["activeMembershipRole"];
type TeamPermissionsRole = SettingsMembership["role"];
type TeamPermissionsStatus = SettingsMembership["status"];

type TeamPermissionsMemberDraft = {
  email: string;
  name: string;
  role: TeamPermissionsRole;
  title: string;
  rolePresetKey: string;
};

type RolePresetOption = {
  key: string;
  label: string;
  summary: string;
};

type InviteGuidance = {
  title: string;
  summary: string;
  description: string;
  acceptanceHint: string;
};

type AliyunSeatBinding = {
  helmUserId: string;
  helmUserEmail: string | null;
  aliyunAgentId: string;
  status: "ACTIVE" | "DISABLED";
};

type AliyunSeatSkillGroup = {
  skillGroupId: string;
  skillGroupName: string;
  displayName: string;
};

type AliyunSeatBindingDraft = {
  rowKey: string;
  skillGroupRef: string;
  aliyunAgentId: string;
  accessKeyId: string;
  accessKeySecret: string;
  error: string | null;
};

const ALIYUN_SEAT_BINDING_API_PATH = "/api/extensions/aliyun-ccc/seat-binding";

type PermissionsRoleGuideCardProps = {
  english: boolean;
};

type TeamPermissionsCardProps = {
  managedReset?: boolean;
  activationMemberIds?: string[];
  activeMembershipRole: SettingsActiveMembershipRole;
  activeOwnerCount: number;
  addMember: (onAdded: () => void) => void;
  canManageConnectors: boolean;
  canManageMembers: boolean;
  dingtalkDirectoryInviteDryRun:
    SettingsClientProps["data"]["dingtalkDirectoryInviteDryRun"];
  currentUserId: string;
  english: boolean;
  inviteGuidance: InviteGuidance;
  inviteSelectedDingTalkDirectoryUsers: (dingtalkUserIds: string[]) => void;
  dingtalkInvitePending: boolean;
  memberDraft: TeamPermissionsMemberDraft;
  memberships: SettingsMembership[];
  pending: boolean;
  roleLabelsByLocale: Record<string, string>;
  rolePresetOptions: RolePresetOption[];
  setMemberDraft: Dispatch<SetStateAction<TeamPermissionsMemberDraft>>;
  transferOwnership: (membershipId: string, ownerId: string, close: () => void) => void;
  updateMemberBasics: (input: Omit<TeamPermissionsMemberDraft, "rolePresetKey"> & {
    rolePresetKey?: string; membershipId: string; groupTag: string;
    expected: Omit<TeamPermissionsMemberDraft,"rolePresetKey"> & {rolePresetKey?: string; groupTag: string};
  }, close: () => void) => void;
  updateMemberLifecycle: (membershipId: string, nextStatus: TeamPermissionsStatus, close: () => void) => void;
};

function MemberEditor({ member, options, close }: {
  member: SettingsMembership;
  options: TeamPermissionsCardProps;
  close: () => void;
}) {
  const { english, pending, memberships, activeMembershipRole, currentUserId, roleLabelsByLocale, rolePresetOptions } = options;
  const t = (zh: string, en: string) => english ? en : zh;
  const [modal, context] = Modal.useModal();
  const [reset, setReset] = useState(false);
  const [form] = Form.useForm<TeamPermissionsMemberDraft & { groupTag: string }>();
  const owners = memberships.filter(item => item.role === "OWNER" && item.status === "ACTIVE");
  const owner = owners.length === 1 ? owners[0] : undefined;
  const canTransfer = activeMembershipRole === "OWNER" && owner?.id === member.id &&
    member.user.id === currentUserId && member.accessScope == null;
  const [choosingOwner, setChoosingOwner] = useState(false);
  const [recipientId, setRecipientId] = useState<string>();
  const recipients = canTransfer && choosingOwner ? memberships.filter(item =>
    item.status === "ACTIVE" && item.accessScope == null && item.role !== "OWNER" && item.user.id !== currentUserId
  ).map(item => ({ value: item.id, label: `${item.user.name} · ${item.loginIdentifier ?? item.user.email}` })) : [];
  const recipient = recipients.find(item => item.value === recipientId);
  const protectedOwner = member.role === "OWNER" && options.activeOwnerCount <= 1;
  const allows = (nextRole?: TeamPermissionsRole) => !!activeMembershipRole && allowsMemberChange(
    { userId: currentUserId, role: activeMembershipRole }, { userId: member.user.id, role: member.role }, nextRole);
  const locked = !allows();
  const name = member.user.name;
  // Ant Form keeps its initial values across refreshes. Keep the comparison version with them.
  const [initial] = useState(() => ({
    name, email: member.loginIdentifier ?? member.user.email, title: member.title ?? "",
    role: member.role, rolePresetKey: member.rolePresetKey ?? undefined, groupTag: member.groupTag ?? "",
  }));
  const confirmDeactivation = () => {
    const cancelInvite = member.status === "INVITED";
    modal.confirm({
      centered: true, focusable: { autoFocusButton: "cancel" },
      title: cancelInvite ? t(`取消对${name}的邀请？`, `Cancel the invitation for ${name}?`)
        : t(`将${name}设为非活跃？`, `Deactivate ${name}?`),
      content: t("该成员将从机构与坐席中隐藏，历史记录保留。", "This member will be hidden from organizations and seats. History will be retained."),
      cancelText: t("取消", "Cancel"), okButtonProps: { danger: true },
      okText: cancelInvite ? t("确认取消邀请", "Cancel invitation") : t("确认设为非活跃", "Deactivate"),
      onOk: () => options.updateMemberLifecycle(member.id, "INACTIVE", close),
    });
  };
  return <>
    {context}
    <Modal title={t("转让所有者", "Transfer ownership")} centered destroyOnHidden
      open={canTransfer && choosingOwner} onCancel={() => { if (!pending) setChoosingOwner(false); }}
      cancelText={t("取消", "Cancel")} okText={t("确认转让", "Confirm transfer")}
      okButtonProps={{ disabled: !recipient }} confirmLoading={pending}
      onOk={() => { if (recipient && !pending) options.transferOwnership(recipient.value, member.id, close); }}>
      <AntSelect className="w-full" aria-label={t("新所有者", "New owner")}
        placeholder={t("选择新所有者", "Select a new owner")} disabled={pending}
        showSearch={{ optionFilterProp: "label" }} options={recipients}
        notFoundContent={t("无匹配的活跃成员", "No matching active members")}
        value={recipient?.value} onChange={setRecipientId} />
      <p className="mt-3">{t("转让后，你将变为管理员。", "After the transfer, you will become an administrator.")}</p>
    </Modal>
    <Divider className="!my-4" />
    <strong>{t("基础信息", "Basic information")}</strong>
    <Form form={form} layout="vertical" disabled={pending || locked} initialValues={initial}
      className="mt-3 grid grid-cols-1 gap-x-4 sm:grid-cols-2" autoComplete="off"
      onFinish={values => {
        const save = () => options.updateMemberBasics({
          ...values, membershipId: member.id, expected: initial,
          rolePresetKey: values.rolePresetKey || undefined, groupTag: values.groupTag ?? "",
        }, close);
        if (values.role !== initial.role || values.email.trim() !== initial.email) {
          modal.confirm({ title: t("确认修改登录信息或角色？", "Change sign-in details or role?"),
            content: [values.email.trim() !== initial.email && t("登录标识变更后需重新登录。", "Changing the login requires signing in again."),
              values.role !== initial.role && roleLabelsByLocale[initial.role] + " → " + roleLabelsByLocale[values.role]].filter(Boolean).join(" "),
            okText:t("确认修改","Confirm"), cancelText:t("取消","Cancel"), onOk: save });
        } else save();
      }}>
      <Form.Item name="name" label={t("姓名","Name")}><Input maxLength={40}/></Form.Item>
      <Form.Item name="email" label={t("邮箱或手机号","Email or phone")} rules={[{required:true,whitespace:true,message:t("请输入邮箱或手机号","Enter email or phone")}]}>
        <Input maxLength={191}/>
      </Form.Item>
      <Form.Item name="role" label={t("角色","Role")} required>
        <Select disabled={pending || locked || member.role === "OWNER" || member.user.id === currentUserId} options={Object.entries(roleLabelsByLocale)
          .filter(([value]) => value === member.role || (value !== "OWNER" && allows(value as TeamPermissionsRole))).map(([value,label]) => ({value,label}))}/>
      </Form.Item>
      <Form.Item name="title" label={t("职位","Title")}><Input maxLength={60}/></Form.Item>
      <Form.Item name="rolePresetKey" label={t("角色预设","Role preset")}>
        <Select allowClear placeholder={t("未设置","Not set")} options={rolePresetOptions.map(({key,label})=>({value:key,label}))}/>
      </Form.Item>
      <Form.Item name="groupTag" label={t("分组标签","Group tag")}><Input maxLength={60} placeholder={t("留空则查看全部","Empty for all groups")}/></Form.Item>
    </Form>
    <Divider className="!mt-0 !mb-4"/>
    <div className="flex items-center justify-between gap-2">
      <div><strong>{t("登录密码","Sign-in password")}</strong>
        <div className="text-xs text-[color:var(--muted-foreground)]">{t("重置后将撤销该成员的网页登录和桌面设备授权。","Resetting revokes browser sessions and desktop device access.")}</div>
      </div>
      <AntButton type="link" aria-expanded={reset} onClick={()=>setReset(!reset)}>{reset?t("收起","Collapse"):t("重置密码","Reset password")}</AntButton>
    </div>
    {reset && <div className="mt-2"><ResetMemberPanel inline english={english} membershipId={member.id}/></div>}
    <Divider className="!my-4"/>
    <div className="flex flex-wrap justify-between gap-3">
      <div className="flex flex-wrap gap-2">
        {member.status === "INACTIVE" ? <>
          <AntButton disabled={pending || locked} onClick={()=>options.updateMemberLifecycle(member.id,"ACTIVE",close)}>{t("恢复活跃","Restore active")}</AntButton>
          {member.role !== "OWNER" && <AntButton disabled={pending || locked} onClick={()=>options.updateMemberLifecycle(member.id,"INVITED",close)}>{t("恢复邀请","Restore invite")}</AntButton>}
        </> : <AntButton danger disabled={pending || locked || protectedOwner} onClick={confirmDeactivation}>
          {member.status === "INVITED" ? t("取消邀请","Cancel invite") : t("设为非活跃","Set inactive")}
        </AntButton>}
        {canTransfer && <AntButton disabled={pending} type="link" onClick={() => { setRecipientId(undefined); setChoosingOwner(true); }}>{t("转让所有者","Transfer ownership")}</AntButton>}
      </div>
      <div className="ml-auto flex gap-2">
        <AntButton disabled={pending} onClick={close}>{t("取消","Cancel")}</AntButton>
        <AntButton type="primary" disabled={locked} loading={pending} onClick={()=>form.submit()}>{t("保存修改","Save changes")}</AntButton>
      </div>
    </div>
  </>;
}


function normalizeBindingEmail(value: string | null | undefined): string {
  return value?.trim().toLowerCase() ?? "";
}

function inviteDetailRowKey(input: {
  dingtalkUserId: string;
  placeholderEmail: string | null;
}): string {
  return normalizeBindingEmail(input.placeholderEmail) || input.dingtalkUserId;
}

function isAliyunSeatBinding(value: unknown): value is AliyunSeatBinding {
  if (!value || typeof value !== "object") {
    return false;
  }
  const row = value as Partial<AliyunSeatBinding>;
  return (
    typeof row.helmUserId === "string" &&
    typeof row.aliyunAgentId === "string" &&
    (row.status === "ACTIVE" || row.status === "DISABLED")
  );
}

function isAliyunSeatSkillGroup(value: unknown): value is AliyunSeatSkillGroup {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<AliyunSeatSkillGroup>;
  return (
    typeof row.skillGroupId === "string" &&
    row.skillGroupId.length > 0 &&
    typeof row.skillGroupName === "string" &&
    typeof row.displayName === "string" &&
    row.displayName.length > 0
  );
}

export function PermissionsRoleGuideCard({
  english,
}: PermissionsRoleGuideCardProps) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{english ? "Role guide" : "角色说明"}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <RoleGuide
          title={english ? "Owner" : "负责人"}
          description={
            english
              ? "Owns the organization, can switch organization context and keep the v1 operating boundary explicit."
              : "拥有组织、可切换组织上下文，并负责维持 v1 的运营边界。"
          }
        />
        <RoleGuide
          title={english ? "Billing admin" : "计费管理员"}
          description={
            english
              ? "Can manage billing overview, seat posture and future add-on worker entitlements."
              : "负责计费概览、席位姿态和未来增值能力权益。"
          }
        />
        <RoleGuide
          title={english ? "Admin" : "管理员"}
          description={
            english
              ? "Can change policies, inspect global objects and manage team membership."
              : "可以修改策略、查看全局对象和管理团队成员。"
          }
        />
        <RoleGuide
          title={
            english ? "Operator / Reviewer / Member" : "运营 / 复核 / 成员"
          }
          description={
            english
              ? "Operator keeps the loop moving, reviewer handles formal review, and member collaborates under the same workspace without turning this into a full RBAC builder."
              : "运营负责推进回路，复核负责正式评审，成员保持协作；这仍然不是完整权限构建器。"
          }
        />
      </CardContent>
    </Card>
  );
}

const subscribeToHydration = () => () => {};

export function TeamPermissionsCard(options: TeamPermissionsCardProps) {
  const {
  managedReset = false,
  activationMemberIds = [],
  activeMembershipRole,

  addMember,
  canManageConnectors,
  canManageMembers,
  dingtalkDirectoryInviteDryRun,
  currentUserId,
  dingtalkInvitePending,
  english,
  inviteGuidance,
  inviteSelectedDingTalkDirectoryUsers,
  memberDraft,
  memberships,
  pending,
  roleLabelsByLocale,
  rolePresetOptions,
  setMemberDraft,
  } = options;
  const credentialActionsReady = useSyncExternalStore(subscribeToHydration, () => true, () => false);
  const [managedOpen, setManagedOpen] = useState(false);
  const [credentialAction, setCredentialAction] = useState<{
    kind: "activate";
    member: SettingsMembership;
  } | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const editingMember = memberships.find(member => member.id === editingId);
  const [memberSearch, setMemberSearch] = useState("");
  const [memberRole, setMemberRole] = useState<SettingsMembership["role"]>();
  const [memberStatus, setMemberStatus] = useState<SettingsMembership["status"]>();
  const search = memberSearch.trim().toLocaleLowerCase();
  const displayedMembers = memberships.filter(member =>
    (!memberRole || member.role === memberRole) &&
    (!memberStatus || member.status === memberStatus) &&
    (!search || [member.user.name, member.user.email, member.loginIdentifier, member.groupTag, member.title]
      .some(value => value?.toLocaleLowerCase().includes(search))),
  ).sort((a,b) => Number(a.status === "INACTIVE") - Number(b.status === "INACTIVE"));
  const [addOpen, setAddOpen] = useState(false);
  const rolePresetTipId = useId();
  const [initialDraft, setInitialDraft] = useState(memberDraft);
  const membersTitle = english ? "Members" : "成员列表";
  const addLabel = english ? "Add member" : "添加成员";
  const pendingInviteDetails = useMemo(
    () =>
      (dingtalkDirectoryInviteDryRun?.details ?? []).filter(
        (item) => item.messageStatus !== "SENT",
      ),
    [dingtalkDirectoryInviteDryRun],
  );
  const pendingInviteUserIds = useMemo(
    () => pendingInviteDetails.map((item) => item.dingtalkUserId),
    [pendingInviteDetails],
  );
  const pendingInviteUserIdSet = useMemo(
    () => new Set(pendingInviteUserIds),
    [pendingInviteUserIds],
  );
  const [selectedInviteUserIds, setSelectedInviteUserIds] = useState<string[]>(
    [],
  );
  const [aliyunSeatBindingAvailable, setAliyunSeatBindingAvailable] =
    useState(false);
  const [aliyunSeatBindingsByEmail, setAliyunSeatBindingsByEmail] = useState<
    Record<string, AliyunSeatBinding>
  >({});
  const [aliyunSeatSkillGroups, setAliyunSeatSkillGroups] = useState<
    AliyunSeatSkillGroup[]
  >([]);
  const [aliyunSeatBindingDraft, setAliyunSeatBindingDraft] =
    useState<AliyunSeatBindingDraft | null>(null);
  const [aliyunSeatBindingPendingKey, setAliyunSeatBindingPendingKey] =
    useState<string | null>(null);
  const activeSelectedInviteUserIds = useMemo(
    () =>
      selectedInviteUserIds.filter((userId) =>
        pendingInviteUserIdSet.has(userId),
      ),
    [pendingInviteUserIdSet, selectedInviteUserIds],
  );
  const selectedInviteUserIdSet = useMemo(
    () => new Set(activeSelectedInviteUserIds),
    [activeSelectedInviteUserIds],
  );

  const allPendingSelected =
    pendingInviteUserIds.length > 0 &&
    pendingInviteUserIds.every((userId) => selectedInviteUserIdSet.has(userId));

  useEffect(() => {
    if (!canManageConnectors) {
      setAliyunSeatBindingAvailable(false);
      setAliyunSeatBindingsByEmail({});
      setAliyunSeatSkillGroups([]);
      return;
    }

    let cancelled = false;
    void fetch(ALIYUN_SEAT_BINDING_API_PATH, {
      method: "GET",
      headers: { Accept: "application/json" },
    })
      .then(async (response) => {
        if (!response.ok) {
          return null;
        }
        return (await response.json().catch(() => null)) as {
          ok?: unknown;
          bindings?: unknown;
          skillGroups?: unknown;
        } | null;
      })
      .then((payload) => {
        if (cancelled) return;
        if (!payload?.ok || !Array.isArray(payload.bindings)) {
          setAliyunSeatBindingAvailable(false);
          setAliyunSeatBindingsByEmail({});
          setAliyunSeatSkillGroups([]);
          return;
        }

        const next: Record<string, AliyunSeatBinding> = {};
        for (const binding of payload.bindings) {
          if (!isAliyunSeatBinding(binding)) continue;
          const emailKey = normalizeBindingEmail(binding.helmUserEmail);
          if (emailKey) {
            next[emailKey] = binding;
          }
        }
        setAliyunSeatBindingAvailable(true);
        setAliyunSeatBindingsByEmail(next);
        setAliyunSeatSkillGroups(
          Array.isArray(payload.skillGroups)
            ? payload.skillGroups.filter(isAliyunSeatSkillGroup)
            : [],
        );
      })
      .catch(() => {
        if (cancelled) return;
        setAliyunSeatBindingAvailable(false);
        setAliyunSeatBindingsByEmail({});
        setAliyunSeatSkillGroups([]);
      });

    return () => {
      cancelled = true;
    };
  }, [canManageConnectors]);

  const openAliyunSeatBindingDraft = (rowKey: string, aliyunAgentId = "") => {
    setAliyunSeatBindingDraft({
      rowKey,
      skillGroupRef: "",
      aliyunAgentId,
      accessKeyId: "",
      accessKeySecret: "",
      error:
        aliyunSeatSkillGroups.length === 0
          ? english
            ? "No CCC skill groups are available; use manual binding or check the CCC directory."
            : "未读取到 CCC 技能组；请改用手工绑定或检查 CCC 技能组目录。"
          : null,
    });
  };

  const submitAliyunSeatBinding = async (item: {
    dingtalkUserId: string;
    placeholderEmail: string | null;
  }) => {
    if (!aliyunSeatBindingDraft) return;
    const rowKey = inviteDetailRowKey(item);
    if (aliyunSeatBindingDraft.rowKey !== rowKey) return;
    const helmUserEmail = normalizeBindingEmail(item.placeholderEmail);
    if (!helmUserEmail) {
      setAliyunSeatBindingDraft((current) =>
        current ? { ...current, error: english ? "Missing Helm user email" : "缺少 Helm 用户邮箱" } : current,
      );
      return;
    }
    setAliyunSeatBindingPendingKey(rowKey);
    try {
      const response = await fetch(ALIYUN_SEAT_BINDING_API_PATH, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          action: "bind",
          helmUserEmail,
          aliyunAgentId: aliyunSeatBindingDraft.aliyunAgentId,
          accessKeyId: aliyunSeatBindingDraft.accessKeyId,
          accessKeySecret: aliyunSeatBindingDraft.accessKeySecret,
        }),
      });
      const payload = (await response.json().catch(() => null)) as {
        ok?: unknown;
        helmUserId?: unknown;
        aliyunAgentId?: unknown;
        error?: unknown;
      } | null;
      if (!response.ok || !payload?.ok) {
        setAliyunSeatBindingDraft((current) =>
          current
            ? {
                ...current,
                error:
                  typeof payload?.error === "string"
                    ? payload.error
                    : english
                      ? "Binding failed"
                      : "绑定失败",
              }
            : current,
        );
        return;
      }
      const helmUserId = typeof payload.helmUserId === "string" ? payload.helmUserId : "";
      const aliyunAgentId =
        typeof payload.aliyunAgentId === "string" ? payload.aliyunAgentId : aliyunSeatBindingDraft.aliyunAgentId;
      setAliyunSeatBindingsByEmail((current) => ({
        ...current,
        [helmUserEmail]: {
          helmUserId,
          helmUserEmail,
          aliyunAgentId,
          status: "ACTIVE",
        },
      }));
      setAliyunSeatBindingDraft(null);
    } finally {
      setAliyunSeatBindingPendingKey(null);
    }
  };

  const provisionAliyunSeat = async (item: {
    dingtalkUserId: string;
    placeholderEmail: string | null;
  }) => {
    if (!aliyunSeatBindingDraft?.skillGroupRef) return;
    const rowKey = inviteDetailRowKey(item);
    if (aliyunSeatBindingDraft.rowKey !== rowKey) return;
    const helmUserEmail = normalizeBindingEmail(item.placeholderEmail);
    if (!helmUserEmail) {
      setAliyunSeatBindingDraft((current) =>
        current
          ? { ...current, error: english ? "Missing Helm user email" : "缺少 Helm 用户邮箱" }
          : current,
      );
      return;
    }

    setAliyunSeatBindingPendingKey(rowKey);
    try {
      const response = await fetch(ALIYUN_SEAT_BINDING_API_PATH, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          action: "provision",
          helmUserEmail,
          skillGroupRef: aliyunSeatBindingDraft.skillGroupRef,
        }),
      });
      const payload = (await response.json().catch(() => null)) as {
        ok?: unknown;
        helmUserId?: unknown;
        aliyunAgentId?: unknown;
        error?: unknown;
      } | null;
      if (!response.ok || !payload?.ok) {
        setAliyunSeatBindingDraft((current) =>
          current
            ? {
                ...current,
                error:
                  typeof payload?.error === "string"
                    ? payload.error
                    : english
                      ? "Provisioning failed"
                      : "自动开通失败",
              }
            : current,
        );
        return;
      }

      const helmUserId = typeof payload.helmUserId === "string" ? payload.helmUserId : "";
      const aliyunAgentId = typeof payload.aliyunAgentId === "string" ? payload.aliyunAgentId : "";
      if (!helmUserId || !aliyunAgentId) {
        setAliyunSeatBindingDraft((current) =>
          current
            ? { ...current, error: english ? "Invalid provisioning response" : "开通返回无效" }
            : current,
        );
        return;
      }
      setAliyunSeatBindingsByEmail((current) => ({
        ...current,
        [helmUserEmail]: {
          helmUserId,
          helmUserEmail,
          aliyunAgentId,
          status: "ACTIVE",
        },
      }));
      setAliyunSeatBindingDraft(null);
    } finally {
      setAliyunSeatBindingPendingKey(null);
    }
  };

  const unbindAliyunSeat = async (item: {
    dingtalkUserId: string;
    placeholderEmail: string | null;
  }) => {
    const rowKey = inviteDetailRowKey(item);
    const helmUserEmail = normalizeBindingEmail(item.placeholderEmail);
    const binding = helmUserEmail ? aliyunSeatBindingsByEmail[helmUserEmail] : undefined;
    if (!binding) return;
    if (
      typeof window !== "undefined" &&
      !window.confirm(english ? "Unbind this Aliyun seat?" : "确认解绑该阿里云坐席？")
    ) {
      return;
    }
    setAliyunSeatBindingPendingKey(rowKey);
    try {
      const response = await fetch(ALIYUN_SEAT_BINDING_API_PATH, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          action: "unbind",
          helmUserEmail,
          helmUserId: binding.helmUserId,
        }),
      });
      const payload = (await response.json().catch(() => null)) as { ok?: unknown } | null;
      if (!response.ok || !payload?.ok) {
        setAliyunSeatBindingDraft({
          rowKey,
          skillGroupRef: "",
          aliyunAgentId: binding.aliyunAgentId,
          accessKeyId: "",
          accessKeySecret: "",
          error: english ? "Unbind failed" : "解绑失败",
        });
        return;
      }
      setAliyunSeatBindingsByEmail((current) => {
        const next = { ...current };
        delete next[helmUserEmail];
        return next;
      });
    } finally {
      setAliyunSeatBindingPendingKey(null);
    }
  };

  const memberStatusLabels = {
    ACTIVE: english ? "Active" : "活跃",
    INVITED: english ? "Invited" : "待接受邀请",
    INACTIVE: english ? "Inactive" : "已停用",
  };
  const memberTableComponents = useMemo(() => ({
    table: (props: ComponentPropsWithoutRef<"table">) => <table {...props} aria-label={membersTitle} />,
  }), [membersTitle]);

  const memberColumns: TableColumnsType<SettingsMembership> = [
    {
      key: "member", title: english ? "Member" : "成员", width: "28%",
      render: (_, member) => (
        <div className="flex min-w-0 items-center gap-3">
          <Avatar className="shrink-0" aria-hidden
            style={{ background: ["#e3eaff", "#e6f4ee", "#faeedf", "#eee8fa"][(member.user.name.codePointAt(0) ?? 0) % 4], color: "#344673" }}>
            {Array.from(member.user.name.trim() || member.user.email)[0]}
          </Avatar>
          <div className="min-w-0">
            <strong className="font-semibold text-[color:var(--foreground)]">{member.user.name}</strong>
            {member.user.id === currentUserId && <span className="ml-2 text-xs text-[color:var(--muted-foreground)]">{english ? "You" : "本人"}</span>}
            <div title={member.user.email} className="truncate text-xs text-[color:var(--muted-foreground)]">{member.user.email}</div>
          </div>
        </div>
      ),
    },
    { key: "title", title: english ? "Title" : "职位", render: (_, member) => member.title || "—" },
    {
      key: "role", title: english ? "Role" : "角色",
      render: (_, member) => (
        <Tag color={member.role === "OWNER" ? "purple" : member.role === "ADMIN" ? "geekblue" : undefined}>
          {roleLabelsByLocale[member.role] ?? member.role}
        </Tag>
      ),
    },
    {
      key: "joinedAt", title: english ? "Joined" : "加入时间",
      render: (_, member) => member.status === "ACTIVE"
        ? <span className="whitespace-nowrap">{formatPermissionDateLabel(member.joinedAt, english)}</span>
        : "—",
    },
    {
      key: "status", title: english ? "Status" : "状态",
      render: (_, member) => <AntBadge status={member.status === "ACTIVE" ? "success" : member.status === "INVITED" ? "warning" : "default"} text={memberStatusLabels[member.status]} />,
    },
    ...(canManageMembers ? [{
      key: "actions", title: english ? "Actions" : "操作", align: "right" as const, width: activationMemberIds.length ? (english ? 290 : 220) : (english ? 145 : 120),
      render: (_: unknown, member: SettingsMembership) => (
        <div className="flex items-center justify-end gap-2 whitespace-nowrap">
          {activationMemberIds.includes(member.id) && (
            <AntButton type="link" classNames={{ content: "text-[#1677ff]" }} disabled={!credentialActionsReady} onClick={() => setCredentialAction({ kind: "activate", member })}>
              {english ? "First activation" : "首次激活"}
            </AntButton>
          )}
          <AntButton onClick={() => setEditingId(member.id)}>
            {english ? "Edit member" : "编辑成员"}
          </AntButton>
        </div>
      ),
    }] : []),
  ];

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="min-w-0 rounded-lg border border-[color:var(--border)] bg-[color:var(--background-elevated)]">
        <Tabs activeKey="members" tabBarStyle={{ marginBottom: 0, paddingInline: 22 }}
          tabBarExtraContent={canManageMembers && (
            <AntButton type="primary" classNames={{ content: "text-white" }} onClick={() => { setInitialDraft(memberDraft); setAddOpen(true); }}>{addLabel}</AntButton>
          )}
          items={[{ key: "members", label: english ? "Members" : "成员", children: (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  {managedReset && <AntButton onClick={() => setManagedOpen(true)}>
                    {english ? "Cross-workspace reset" : "跨工作区重置密码"}
                  </AntButton>}
                  <AntInput allowClear aria-label={english ? "Search members" : "搜索成员"}
                    style={{ width: 228 }} value={memberSearch} onChange={event => setMemberSearch(event.target.value)}
                    placeholder={english ? "Name, email or group" : "搜索姓名、邮箱或分组"} />
                  <AntSelect allowClear aria-label={english ? "Filter by role" : "按角色筛选"}
                    style={{ width: 118 }} placeholder={english ? "All roles" : "全部角色"} value={memberRole} onChange={setMemberRole}
                    options={[...new Set(memberships.map(member => member.role))].map(value => ({
                      value, label: roleLabelsByLocale[value] ?? value,
                    }))} />
                  <AntSelect allowClear aria-label={english ? "Filter by status" : "按状态筛选"}
                    style={{ width: 128 }} placeholder={english ? "All statuses" : "全部状态"} value={memberStatus} onChange={setMemberStatus}
                    options={Object.entries(memberStatusLabels).map(([value, label]) => ({ value, label }))} />
                </div>
                <span className="text-sm text-[color:var(--muted-foreground)]">
                  {english ? `${displayedMembers.length} members` : `${displayedMembers.length} 位成员`}
                </span>
              </div>
              <ConfigProvider theme={{ components: { Table: {
                headerBg: "var(--surface-subtle)", borderColor: "var(--border)", cellPaddingBlock: 13,
              } } }}>
                <Table<SettingsMembership>
                  rowKey="id" components={memberTableComponents} columns={memberColumns} dataSource={displayedMembers}
                  pagination={false} scroll={{ x: 820 }}
                  locale={{ emptyText: english ? "No matching members." : "没有符合条件的成员。" }}
                />
              </ConfigProvider>
            </>
          ) }]}
        />
      </div>
      {canManageMembers && (
        <Modal title={addLabel} open={addOpen} footer={null} destroyOnHidden
          onCancel={() => { if (!pending) { setMemberDraft(initialDraft); setAddOpen(false); } }}>
          <div className="space-y-4">
          <div className="grid items-start gap-x-3 gap-y-2 md:grid-cols-2">
            <Input
              value={memberDraft.email}
              onChange={(event) =>
                setMemberDraft((current) => ({
                  ...current,
                  email: event.target.value,
                }))
              }
              placeholder={english ? "Member email or phone" : "成员邮箱或手机号"}
            />
            <Input
              value={memberDraft.name}
              onChange={(event) =>
                setMemberDraft((current) => ({
                  ...current,
                  name: event.target.value,
                }))
              }
              placeholder={english ? "Name (optional)" : "姓名（可选）"}
            />
            <Select virtual={false} value={memberDraft.role} onChange={(value) =>
                setMemberDraft((current) => ({
                  ...current,
                  role: value as TeamPermissionsRole,
                }))
              } aria-label={english ? "Role" : "角色"} options={Object.entries(roleLabelsByLocale)
                .filter(([value]) => value !== "OWNER" && !!activeMembershipRole && allowsMemberChange(
                  { userId: currentUserId, role: activeMembershipRole }, null, value as TeamPermissionsRole))
                .map(([value, label]) => ({ value, label }))} />
            <Input
              value={memberDraft.title}
              onChange={(event) =>
                setMemberDraft((current) => ({
                  ...current,
                  title: event.target.value,
                }))
              }
              placeholder={english ? "Title (optional)" : "职位（可选）"}
            />
            <Select
              virtual={false}
              value={memberDraft.rolePresetKey}
              onChange={(value) =>
                setMemberDraft((current) => ({ ...current, rolePresetKey: value }))
              }
              aria-label={english ? "Role preset" : "角色预设"}
              aria-describedby={rolePresetTipId}
              options={rolePresetOptions.map(({ key, label }) => ({ value: key, label }))}
            />
            <p id={rolePresetTipId} className="text-xs leading-5 text-[color:var(--muted-foreground)] md:col-span-2">
              {rolePresetOptions.find(
                (option) => option.key === memberDraft.rolePresetKey,
              )?.summary ??
                (english
                  ? "Pick a role preset to prefill a member definition draft."
                  : "选择角色预设后，会预填一版成员定义草稿。")}
            </p>
          </div>
          <Button
            onClick={() => addMember(() => setAddOpen(false))}
            disabled={pending || !memberDraft.email.trim()}
          >
            {english ? "Add team member" : "添加团队成员"}
          </Button>
          </div>
        </Modal>
      )}
      <Modal title={editingMember && (english ? `Edit member · ${editingMember.user.name}` : `编辑成员 · ${editingMember.user.name}`)}
        width={568} centered mask={{closable:false}} open={canManageMembers && !!editingMember} footer={null} destroyOnHidden onCancel={() => { if (!pending) setEditingId(null); }}>
        {canManageMembers && editingMember && <MemberEditor key={editingMember.id} member={editingMember} options={options} close={()=>setEditingId(null)}/>}
      </Modal>
      {managedReset && canManageMembers && <Modal open={managedOpen} destroyOnHidden footer={null}
        title={english ? "Cross-workspace reset" : "跨工作区重置密码"} onCancel={() => setManagedOpen(false)}>
        {managedOpen && <ResetMemberPanel english={english} />}
      </Modal>}
      <Modal open={credentialAction !== null} destroyOnHidden footer={null}
        onCancel={() => setCredentialAction(null)}
        title={english ? "First activation" : "成员首次激活"}>
        {credentialAction?.kind === "activate" && (
          <MemberActivationAdmin fixedMember members={[{ id: credentialAction.member.id, email: credentialAction.member.user.email }]} />
        )}
      </Modal>
      <Collapse size="small" items={[{ key: "details", label: <>{english ? "Invitation and seat bindings" : "成员邀请与坐席绑定"}</>, children: <>

        <div className="flex min-w-0 flex-col gap-3">
        <div className="theme-surface-panel-soft rounded-2xl px-4 py-4 text-sm leading-6 text-[color:var(--muted)]">
          {english
            ? "Invited members stay visible in the organization but do not count as active seats until they enter the organization. Inactive members keep history and operational context, but they no longer count as active seats or default workspace participants."
            : "已邀请成员会保留在组织可见范围内，但在真正进入组织之前不计入活跃席位。非活跃成员会保留历史与运营上下文，但不再计入活跃席位，也不再作为默认工作区参与者。"}
        </div>
        <div className="theme-surface-panel-soft rounded-2xl px-4 py-4 text-sm leading-6 text-[color:var(--muted)]">
          <p className="font-semibold text-[color:var(--foreground)]">{inviteGuidance.title}</p>
          <p className="mt-2">{inviteGuidance.summary}</p>
          <p className="mt-2">{inviteGuidance.description}</p>
          <p className="mt-2 text-[var(--accent)]">
            {inviteGuidance.acceptanceHint}
          </p>
        </div>
        {canManageConnectors ? (
          <div className="theme-surface-panel-soft space-y-3 rounded-2xl px-4 py-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm font-semibold text-[color:var(--foreground)]">
                {english
                  ? "DingTalk pending-invite details (latest dry-run)"
                  : "钉钉待邀请人员明细（最近 dry-run）"}
              </p>
              {dingtalkDirectoryInviteDryRun ? (
                <p className="text-xs text-[color:var(--muted-foreground)]">
                  {english ? "Recorded" : "记录时间"} ·{" "}
                  {formatPermissionDateLabel(dingtalkDirectoryInviteDryRun.recordedAt, english)}
                </p>
              ) : null}
            </div>
            {dingtalkDirectoryInviteDryRun ? (
              <p className="text-xs leading-6 text-[color:var(--muted)]">
                {english
                  ? `Processed ${dingtalkDirectoryInviteDryRun.processed}, created ${dingtalkDirectoryInviteDryRun.createdUsers}, reused ${dingtalkDirectoryInviteDryRun.reusedUsers}, membership upserts ${dingtalkDirectoryInviteDryRun.upsertedMemberships}, simulated messages ${dingtalkDirectoryInviteDryRun.sentMessages}, skipped ${dingtalkDirectoryInviteDryRun.skipped} (no mobile ${dingtalkDirectoryInviteDryRun.skippedNoMobile}), collisions ${dingtalkDirectoryInviteDryRun.nameCollisionResolved}, errors ${dingtalkDirectoryInviteDryRun.errors.length}.`
                  : `处理 ${dingtalkDirectoryInviteDryRun.processed} 人，新增 ${dingtalkDirectoryInviteDryRun.createdUsers}，复用 ${dingtalkDirectoryInviteDryRun.reusedUsers}，成员写入 ${dingtalkDirectoryInviteDryRun.upsertedMemberships}，模拟消息 ${dingtalkDirectoryInviteDryRun.sentMessages}，跳过 ${dingtalkDirectoryInviteDryRun.skipped}（缺手机号 ${dingtalkDirectoryInviteDryRun.skippedNoMobile}），同名冲突 ${dingtalkDirectoryInviteDryRun.nameCollisionResolved}，错误 ${dingtalkDirectoryInviteDryRun.errors.length}。`}
              </p>
            ) : (
              <p className="text-xs leading-6 text-[color:var(--muted)]">
                {english
                  ? "No dry-run snapshot yet. Run `Directory invite sync (Dry-run)` in Connectors first."
                  : "当前还没有 dry-run 快照。请先到连接器页执行一次“目录邀请同步（Dry-run）”。"}
              </p>
            )}
            {dingtalkDirectoryInviteDryRun &&
            dingtalkDirectoryInviteDryRun.details.length ? (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-[color:var(--muted-foreground)]">
                  {english
                    ? "Select pending rows, invite one-by-one or in batch, and re-invite already invited rows from actions."
                    : "可勾选待邀请员工，支持单条或批量发送邀请；已邀请员工也可在操作中重新发送邀请。"}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    type="button"
                    disabled={
                      !pendingInviteUserIds.length || dingtalkInvitePending
                    }
                    onClick={() =>
                      setSelectedInviteUserIds(
                        allPendingSelected ? [] : pendingInviteUserIds,
                      )
                    }
                  >
                    {allPendingSelected
                      ? english
                        ? "Clear selection"
                        : "清空选择"
                      : english
                        ? "Select all pending"
                        : "全选待邀请"}
                  </Button>
                  <Button
                    size="sm"
                    type="button"
                    disabled={
                      !activeSelectedInviteUserIds.length ||
                      dingtalkInvitePending
                    }
                    onClick={() =>
                      inviteSelectedDingTalkDirectoryUsers(
                        activeSelectedInviteUserIds,
                      )
                    }
                  >
                    {english
                      ? `Invite selected (${activeSelectedInviteUserIds.length})`
                      : `邀请选中（${activeSelectedInviteUserIds.length}）`}
                  </Button>
                </div>
              </div>
            ) : null}
            <div className="max-h-72 overflow-auto rounded-xl border border-[color:var(--border)] bg-[color:var(--surface)]">
              <table className="w-full min-w-[860px] text-left text-xs">
                <thead className="sticky top-0 bg-[color:var(--surface-subtle)] text-[color:var(--muted)]">
                  <tr>
                    <th className="px-3 py-2 font-medium">
                      {english ? "Name" : "姓名"}
                    </th>
                    <th className="px-3 py-2 font-medium">
                      {english ? "Phone" : "手机号"}
                    </th>
                    <th className="px-3 py-2 font-medium">
                      {english ? "Title" : "职位"}
                    </th>
                    <th className="px-3 py-2 font-medium">
                      {english ? "Dept IDs" : "部门 ID"}
                    </th>
                    <th className="px-3 py-2 font-medium">
                      {english ? "Placeholder email" : "占位邮箱"}
                    </th>
                    <th className="px-3 py-2 font-medium">
                      {english ? "Status" : "状态"}
                    </th>
                    <th className="px-3 py-2 font-medium">
                      {english ? "Action" : "操作"}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {dingtalkDirectoryInviteDryRun &&
                  dingtalkDirectoryInviteDryRun.details.length ? (
                    dingtalkDirectoryInviteDryRun.details.map((item) => {
                      const rowKey = inviteDetailRowKey(item);
                      const emailKey = normalizeBindingEmail(item.placeholderEmail);
                      const binding = emailKey ? aliyunSeatBindingsByEmail[emailKey] : undefined;
                      const draftOpen = aliyunSeatBindingDraft?.rowKey === rowKey;
                      const seatPending = aliyunSeatBindingPendingKey === rowKey;
                      return (
                        <Fragment key={`${item.dingtalkUserId}:${item.placeholderEmail ?? "none"}`}>
                          <tr
                            className="border-t border-[color:var(--border)]"
                          >
                            <td className="px-3 py-2 text-[color:var(--foreground)]">
                              {item.name}
                            </td>
                            <td className="px-3 py-2 text-[color:var(--muted)]">
                              {item.normalizedPhone ??
                                item.mobile ??
                                (english ? "Missing" : "缺失")}
                            </td>
                            <td className="px-3 py-2 text-[color:var(--muted)]">
                              {item.title ?? (english ? "-" : "无")}
                            </td>
                            <td className="px-3 py-2 text-[color:var(--muted)]">
                              {item.deptIds.length
                                ? item.deptIds.join(", ")
                                : english
                                  ? "-"
                                  : "无"}
                            </td>
                            <td className="px-3 py-2 text-[color:var(--muted)]">
                              {item.placeholderEmail ?? (english ? "-" : "无")}
                            </td>
                            <td className="px-3 py-2">
                              <div className="flex flex-col items-start gap-1">
                                <span
                                  className={`rounded-full px-2 py-1 text-[11px] font-medium ${
                                    item.messageStatus === "SENT"
                                      ? "bg-[color:var(--status-success-bg)] text-[color:var(--status-success-text)]"
                                      : "bg-[color:var(--status-warning-bg)] text-[color:var(--status-warning-text)]"
                                  }`}
                                >
                                  {item.messageStatus === "SENT"
                                    ? english
                                      ? "Invited"
                                      : "已邀请"
                                    : english
                                      ? "Pending invite"
                                      : "待邀请"}
                                </span>
                                {binding ? (
                                  <span className="rounded-full bg-[color:var(--status-success-bg)] px-2 py-1 text-[11px] font-medium text-[color:var(--status-success-text)]">
                                    {english ? "Aliyun seat" : "阿里云坐席"} · {binding.aliyunAgentId}
                                  </span>
                                ) : null}
                              </div>
                            </td>
                            <td className="px-3 py-2">
                              <div className="flex flex-wrap items-center gap-2">
                                {item.messageStatus === "SENT" ? (
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    type="button"
                                    disabled={dingtalkInvitePending}
                                    onClick={() =>
                                      inviteSelectedDingTalkDirectoryUsers([
                                        item.dingtalkUserId,
                                      ])
                                    }
                                  >
                                    {english ? "Re-invite" : "重新邀请"}
                                  </Button>
                                ) : (
                                  <>
                                    <Checkbox
                                      checked={selectedInviteUserIdSet.has(
                                        item.dingtalkUserId,
                                      )}
                                      onChange={(event) =>
                                        setSelectedInviteUserIds((current) => {
                                          if (event.target.checked) {
                                            return current.includes(item.dingtalkUserId)
                                              ? current
                                              : [...current, item.dingtalkUserId];
                                          }
                                          return current.filter(
                                            (userId) =>
                                              userId !== item.dingtalkUserId,
                                          );
                                        })
                                      }
                                      disabled={dingtalkInvitePending}
                                      aria-label={
                                        english
                                          ? `Select ${item.name}`
                                          : `选择 ${item.name}`
                                      }
                                    />
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      type="button"
                                      disabled={dingtalkInvitePending}
                                      onClick={() =>
                                        inviteSelectedDingTalkDirectoryUsers([
                                          item.dingtalkUserId,
                                        ])
                                      }
                                    >
                                      {english ? "Invite" : "邀请"}
                                    </Button>
                                  </>
                                )}
                                {aliyunSeatBindingAvailable && binding ? (
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    type="button"
                                    disabled={seatPending}
                                    onClick={() => unbindAliyunSeat(item)}
                                  >
                                    {english ? "Unbind seat" : "解绑坐席"}
                                  </Button>
                                ) : null}
                                {aliyunSeatBindingAvailable && !binding ? (
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    type="button"
                                    disabled={seatPending || !item.placeholderEmail}
                                    onClick={() => openAliyunSeatBindingDraft(rowKey)}
                                  >
                                    {english ? "Bind seat" : "绑定坐席"}
                                  </Button>
                                ) : null}
                              </div>
                            </td>
                          </tr>
                          {draftOpen ? (
                            <tr className="border-t border-[color:var(--border)] bg-[color:var(--surface-subtle)]/60">
                              <td className="px-3 py-3" colSpan={7}>
                                <div className="space-y-3">
                                  <div className="grid gap-2 md:grid-cols-[minmax(0,1fr)_auto_auto]">
                                    <Select virtual={false} value={aliyunSeatBindingDraft.skillGroupRef} onChange={(skillGroupRef) =>
                                        setAliyunSeatBindingDraft((current) =>
                                          current
                                            ? { ...current, skillGroupRef, error: null }
                                            : current,
                                        )
                                      } disabled={seatPending || aliyunSeatSkillGroups.length === 0} aria-label={english ? "Skill group" : "技能组"} placeholder={english ? "Select skill group" : "选择技能组"} options={[...((aliyunSeatSkillGroups.map((skillGroup) => (
                                          ({ value: skillGroup.skillGroupId, label: skillGroup.displayName })
                                        ))) ?? [])]} />
                                    <Button
                                      size="sm"
                                      type="button"
                                      disabled={
                                        seatPending ||
                                        !aliyunSeatBindingDraft.skillGroupRef
                                      }
                                      onClick={() => provisionAliyunSeat(item)}
                                    >
                                      {english ? "Provision" : "自动开通"}
                                    </Button>
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      type="button"
                                      disabled={seatPending}
                                      onClick={() => setAliyunSeatBindingDraft(null)}
                                    >
                                      {english ? "Cancel" : "取消"}
                                    </Button>
                                  </div>
                                  <div className="grid gap-2 border-t border-[color:var(--border)] pt-3 md:grid-cols-[1fr_1fr_1fr_auto]">
                                    <Input
                                      value={aliyunSeatBindingDraft.aliyunAgentId}
                                      onChange={(event) =>
                                        setAliyunSeatBindingDraft((current) =>
                                          current
                                            ? { ...current, aliyunAgentId: event.target.value, error: null }
                                            : current,
                                        )
                                      }
                                      placeholder={english ? "Seat ID" : "坐席ID"}
                                      disabled={seatPending}
                                    />
                                    <Input
                                      value={aliyunSeatBindingDraft.accessKeyId}
                                      onChange={(event) =>
                                        setAliyunSeatBindingDraft((current) =>
                                          current
                                            ? { ...current, accessKeyId: event.target.value, error: null }
                                            : current,
                                        )
                                      }
                                      placeholder="AK"
                                      type="password"
                                      autoComplete="off"
                                      disabled={seatPending}
                                    />
                                    <Input
                                      value={aliyunSeatBindingDraft.accessKeySecret}
                                      onChange={(event) =>
                                        setAliyunSeatBindingDraft((current) =>
                                          current
                                            ? { ...current, accessKeySecret: event.target.value, error: null }
                                            : current,
                                        )
                                      }
                                      placeholder="SK"
                                      type="password"
                                      autoComplete="off"
                                      disabled={seatPending}
                                    />
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      type="button"
                                      disabled={
                                        seatPending ||
                                        !aliyunSeatBindingDraft.aliyunAgentId ||
                                        !aliyunSeatBindingDraft.accessKeyId ||
                                        !aliyunSeatBindingDraft.accessKeySecret
                                      }
                                      onClick={() => submitAliyunSeatBinding(item)}
                                    >
                                      {english ? "Save binding" : "保存绑定"}
                                    </Button>
                                  </div>
                                </div>
                                {aliyunSeatBindingDraft.error ? (
                                  <p className="mt-2 text-xs font-medium text-[color:var(--status-danger-text)]">
                                    {aliyunSeatBindingDraft.error}
                                  </p>
                                ) : null}
                              </td>
                            </tr>
                          ) : null}
                        </Fragment>
                      );
                    })
                  ) : (
                    <tr>
                      <td
                        className="px-3 py-4 text-center text-[color:var(--muted-foreground)]"
                        colSpan={7}
                      >
                        {english
                          ? "No dry-run detail is available yet."
                          : "当前还没有 dry-run 明细。"}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        ) : null}
        </div>
      </> }]} />
    </div>
  );
}
