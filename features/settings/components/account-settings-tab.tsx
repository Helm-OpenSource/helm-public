"use client";

import { Collapse } from "antd";
import { Button as AntButton, Card as AntCard, Descriptions, Modal } from "antd";
import { useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { formatShellAlertText } from "@/components/layout/alert-display-copy";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/antd-action-button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "antd";
import { Select } from "antd";
import { accessStateLabels } from "@/features/settings/formatters/labels";
import type { SettingsClientProps } from "@/features/settings/types/settings-client-props";
import {
  formatSettingsConnectorAuthMode,
  formatSettingsConnectorStatus,
  formatSettingsModelProviderDetail,
  formatSettingsModelProviderName,
  formatSettingsModelSelection,
  formatSettingsPromptDescription,
  formatSettingsPromptName,
  formatSettingsPromptTaskType,
  formatSettingsPromptVersion,
} from "@/features/settings/display-copy";
import { formatCappedAuditCount } from "@/lib/audit/capped-count";
import { formatAccountDateLabel } from "./account-date-labels";
import { Info } from "./settings-display";

type AccountTabData = Pick<
  SettingsClientProps["data"],
  "workspace" | "notifications" | "organizations" | "organizationSummary" | "governanceSummary" | "importSources"
>;

type LlmConfig = SettingsClientProps["llmConfig"];
type LlmDraft = {
  provider: "openai" | "qwen";
  defaultModel: string;
  extractionModel: string;
  briefingModel: string;
  reasoningModel: string;
};

type OrganizationDraft = {
  name: string;
};

type AccountSettingsTabProps = {
  securityControls?: ReactNode;
  mailboxControls?: ReactNode;
  createOrganization: () => void;
  crmSources: SettingsClientProps["data"]["importSources"];
  data: AccountTabData;
  english: boolean;
  llmDraft: LlmDraft;
  llmConfig: LlmConfig;
  organizationDraft: OrganizationDraft;
  pending: boolean;
  roleLabelsByLocale: Record<string, string>;
  saveWorkspaceLLMConfig: () => void;
  selectedWorkspaceId: string;
  setLlmDraft: Dispatch<SetStateAction<LlmDraft>>;
  setOrganizationDraft: Dispatch<SetStateAction<OrganizationDraft>>;
  setSelectedWorkspaceId: Dispatch<SetStateAction<string>>;
  switchOrganization: () => void;
};

export function AccountSettingsTab({
  securityControls,
  mailboxControls,
  createOrganization,
  crmSources,
  data,
  english,
  llmDraft,
  llmConfig,
  organizationDraft,
  pending,
  roleLabelsByLocale,
  saveWorkspaceLLMConfig,
  selectedWorkspaceId,
  setLlmDraft,
  setOrganizationDraft,
  setSelectedWorkspaceId,
  switchOrganization,
}: AccountSettingsTabProps) {
  const [switchOpen, setSwitchOpen] = useState(false);
  const canManageWorkspaceSetup = data.organizationSummary.canManageWorkspaceSetup;
  const settingsAdminView = data.organizationSummary.settingsAdminView ?? true;
  const auditEvents7dLabel = formatCappedAuditCount(
    data.governanceSummary.auditEvents7d,
    data.governanceSummary.auditEvents7dCapped,
    english,
  );
  const selectedModelIds = [
    llmDraft.defaultModel,
    llmDraft.extractionModel,
    llmDraft.briefingModel,
    llmDraft.reasoningModel,
  ];
  const rawModelOptions = llmConfig.modelCatalog.flatMap((group) =>
    group.models.map((model) => ({
      value: model.id,
      label: `${group.label} · ${model.label}`,
    })),
  );
  const mergedModelOptions = Array.from(
    new Map(
      [...rawModelOptions, ...selectedModelIds.map((modelId) => ({ value: modelId, label: modelId }))].map(
        (item) => [item.value, item],
      ),
    ).values(),
  );

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <AntCard size="small" classNames={{ body: "flex min-w-0 flex-col gap-3" }} title={english ? "Workspace and account" : "工作区与账号"}>
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[color:var(--border)] py-2">
          <strong className="text-sm font-semibold">{english ? "Switch organization" : "切换组织"}</strong>
          <AntButton onClick={() => setSwitchOpen(true)}>{english ? "Switch" : "切换"}</AntButton>
        </div>
        {securityControls}
        <Collapse size="small" items={[{ key: "details", label: <>{english ? "Organization and services" : "组织与服务设置"}</>, children: <>

          <div className="flex min-w-0 flex-col gap-3">
            <Card>
          <CardHeader>
            <CardTitle>{english ? "Create another organization" : "创建新组织"}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <Input
              value={organizationDraft.name}
              onChange={(event) => setOrganizationDraft({ name: event.target.value })}
              placeholder={english ? "For example: Helm China team" : "例如：Helm 中国团队"}
            />
            <div className="theme-surface-panel-soft rounded-2xl px-4 py-4 text-sm leading-6 text-[color:var(--muted)]">
              {english
                ? "A new organization immediately gets a 30-day trial, one included admin seat, two collaborator seats and the current first-party core workers. This PR does not start payment collection."
                : "新组织会立即拿到 30 天试用、1 个包含的管理员席位、2 个协作席位，以及当前的一方基础能力。本轮不会开始扣费。"}
            </div>
            <Button
              onClick={createOrganization}
              disabled={pending || organizationDraft.name.trim().length < 2}
            >
              {english ? "Create organization" : "创建组织"}
            </Button>
          </CardContent>
        </Card>
            {settingsAdminView ? (
        <Card>
          <CardHeader>
            <CardTitle>{english ? "Governance and compliance boundary" : "治理与合规边界"}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
              <Info
                label={english ? "Audit events (7d)" : "近 7 天审计事件"}
                value={english ? auditEvents7dLabel : `${auditEvents7dLabel} 条`}
              />
              <Info
                label={english ? "Pending approvals" : "当前待审批"}
                value={english ? `${data.governanceSummary.pendingApprovals}` : `${data.governanceSummary.pendingApprovals} 条`}
              />
              <Info
                label={english ? "Approval-protected action types" : "受审批保护动作"}
                value={
                  english
                    ? `${data.governanceSummary.approvalProtectedActions}`
                    : `${data.governanceSummary.approvalProtectedActions} 类`
                }
              />
              <Info
                label={english ? "Safe fallback" : "安全兜底"}
                value={english ? `${data.governanceSummary.llmFallbacks7d}` : `${data.governanceSummary.llmFallbacks7d} 次`}
              />
              <Info
                label={english ? "Reusable practices" : "可复用做法"}
                value={
                  english
                    ? `${data.governanceSummary.acceptedSkillSuggestionCount}`
                    : `${data.governanceSummary.acceptedSkillSuggestionCount} 条`
                }
              />
              <Info
                label={english ? "Manual confirmation queue" : "待人工确认"}
                value={
                  english
                    ? `${data.governanceSummary.formalReviewQueueCount}`
                    : `${data.governanceSummary.formalReviewQueueCount} 条`
                }
              />
              <Info
                label={english ? "Review decisions" : "评审决定"}
                value={
                  english
                    ? `${data.governanceSummary.formalReviewDecisionCount}`
                    : `${data.governanceSummary.formalReviewDecisionCount} 条`
                }
              />
              <Info
                label={english ? "Accepted strategy suggestions" : "已收敛建议"}
                value={
                  english
                    ? `${data.governanceSummary.acceptedStrategyCount}`
                    : `${data.governanceSummary.acceptedStrategyCount} 条`
                }
              />
            </div>
            <div className="theme-surface-panel-soft rounded-2xl px-4 py-4 text-sm leading-6 text-[color:var(--muted)]">
              {english
                ? "High-risk actions wait for review, rule changes leave records, service failures fall back safely, and accepted adjustments become workspace rules or signals."
                : "高风险动作先等复核，规则变更会留记录，服务不可用时会安全兜底，已采纳调整会写成工作区规则或信号。"}
            </div>
          </CardContent>
        </Card>
      ) : null}
            {settingsAdminView ? (

      <Card className="mt-4">
        <CardHeader>
          <CardTitle>{english ? "Judgement service status" : "判断服务状态"}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
            <Info
              label={english ? "Status" : "接入状态"}
              value={llmConfig.enabled ? (english ? "Enabled" : "已启用") : (english ? "Disabled" : "已关闭")}
            />
            <Info
              label={english ? "Service source" : "服务来源"}
              value={formatSettingsModelProviderDetail(llmConfig.provider, english)}
            />
            <Info
              label={english ? "Default service" : "默认服务"}
              value={formatSettingsModelSelection(llmConfig.defaultModel, english)}
            />
            <Info
              label={english ? "Service credential" : "服务凭据"}
              value={
                llmConfig.providerReady
                  ? english
                    ? "Configured"
                    : "已配置"
                  : english
                    ? "Not configured, conservative fallback"
                  : "未配置，保守处理"
              }
            />
            <Info
              label={english ? "Meeting-fact service" : "会议事实服务"}
              value={formatSettingsModelSelection(llmConfig.extractionModel, english)}
            />
            <Info
              label={english ? "Briefing service" : "简报服务"}
              value={formatSettingsModelSelection(llmConfig.briefingModel, english)}
            />
            <Info
              label={english ? "Reasoning service" : "判断服务"}
              value={formatSettingsModelSelection(llmConfig.reasoningModel, english)}
            />
            <Info label={english ? "Budget tier" : "预算层"} value={llmConfig.budgetTier} />
            <Info label="Base URL" value={llmConfig.baseUrl} />
            <Info
              label={english ? "Endpoint reachability" : "端点连通性"}
              value={
                llmConfig.connectionProbe.reachable
                  ? english
                    ? llmConfig.connectionProbe.probeMode === "chat_completions_options"
                      ? "Endpoint reachable"
                      : "Endpoint reachable (healthz)"
                    : llmConfig.connectionProbe.probeMode === "chat_completions_options"
                      ? "端点可达"
                      : "端点可达（healthz）"
                  : english
                    ? `Unavailable: ${llmConfig.connectionProbe.errorMessage ?? "unknown"}`
                    : `不可用：${llmConfig.connectionProbe.errorMessage ?? "未知错误"}`
              }
            />
            <Info
              label={english ? "Default service availability" : "默认服务可用性"}
              value={
                english
                  ? "Skipped (model list probe not required)"
                  : "已跳过（不要求服务清单探测）"
              }
            />
            <Info
              label={english ? "Local default" : "本地默认值"}
              value={llmConfig.localGemmaModel}
            />
          </div>
          <div className="theme-surface-panel rounded-2xl px-4 py-4">
            <p className="text-sm font-semibold text-[color:var(--foreground)]">
              {english ? "Service switch" : "判断服务切换"}
            </p>
            <div className="mt-3 grid gap-3 md:grid-cols-2">
              <div className="space-y-2">
                <p className="text-xs text-[color:var(--muted-foreground)]">{english ? "Service source" : "服务来源"}</p>
                <Select virtual={false} value={llmDraft.provider} disabled={!canManageWorkspaceSetup} onChange={(value) =>
                    setLlmDraft((previous) => ({
                      ...previous,
                      provider: value === "qwen" ? "qwen" : "openai",
                    }))
                  } options={[{ value: "openai", label: "OpenAI Compatible (Local / OpenAI)" }, { value: "qwen", label: "Qwen (DashScope)" }]} />
              </div>
              <div className="space-y-2">
                <p className="text-xs text-[color:var(--muted-foreground)]">{english ? "Default service" : "默认服务"}</p>
                <Select virtual={false} value={llmDraft.defaultModel} disabled={!canManageWorkspaceSetup} onChange={(value) => setLlmDraft((previous) => ({ ...previous, defaultModel: value }))} options={[...((mergedModelOptions.map((option) => (
                      ({ value: option.value, label: option.label })
                    ))) ?? [])]} />
              </div>
              <div className="space-y-2">
                <p className="text-xs text-[color:var(--muted-foreground)]">{english ? "Meeting-fact service" : "会议事实服务"}</p>
                <Select virtual={false} value={llmDraft.extractionModel} disabled={!canManageWorkspaceSetup} onChange={(value) => setLlmDraft((previous) => ({ ...previous, extractionModel: value }))} options={[...((mergedModelOptions.map((option) => (
                      ({ value: option.value, label: option.label })
                    ))) ?? [])]} />
              </div>
              <div className="space-y-2">
                <p className="text-xs text-[color:var(--muted-foreground)]">{english ? "Briefing service" : "简报服务"}</p>
                <Select virtual={false} value={llmDraft.briefingModel} disabled={!canManageWorkspaceSetup} onChange={(value) => setLlmDraft((previous) => ({ ...previous, briefingModel: value }))} options={[...((mergedModelOptions.map((option) => (
                      ({ value: option.value, label: option.label })
                    ))) ?? [])]} />
              </div>
              <div className="space-y-2">
                <p className="text-xs text-[color:var(--muted-foreground)]">{english ? "Reasoning service" : "判断服务"}</p>
                <Select virtual={false} value={llmDraft.reasoningModel} disabled={!canManageWorkspaceSetup} onChange={(value) => setLlmDraft((previous) => ({ ...previous, reasoningModel: value }))} options={[...((mergedModelOptions.map((option) => (
                      ({ value: option.value, label: option.label })
                    ))) ?? [])]} />
              </div>
            </div>
            {!canManageWorkspaceSetup ? (
              <p className="mt-4 text-xs leading-6 text-[color:var(--muted-foreground)]">
                {english
                  ? "Your current role can inspect the service posture, but workspace setup managers must change service source or service selections."
                  : "当前角色可以查看服务状态；服务来源和服务选择需要工作区设置管理员修改。"}
              </p>
            ) : null}
            <div className="mt-4 flex flex-wrap items-center gap-3">
              <Button
                data-testid="settings-assistive-service-save"
                onClick={saveWorkspaceLLMConfig}
                disabled={pending || !canManageWorkspaceSetup}
                variant="outline"
              >
                {english ? "Save judgement service" : "保存判断服务配置"}
              </Button>
            </div>
            <p className="mt-3 text-xs text-[color:var(--muted-foreground)]">
              {english
                ? "Saving uses your selected service values directly. Helm only checks endpoint health and does not require /models probing."
                : "保存时按你选择的服务值直接写入；这里只检查服务是否可用，不要求额外探测。"}
            </p>
          </div>
          <div className="theme-surface-panel-soft rounded-2xl px-4 py-4 text-sm leading-6 text-[color:var(--muted)]">
            {english
              ? "Ranking, reviews and rules still follow workspace controls. The service only helps organize meeting facts, briefings and explanations. If it is not configured or fails, Helm keeps the rule-based result and records the safe fallback."
              : "排序、复核和规则仍按工作区控制走；判断服务只帮助整理会议事实、简报和说明。若未配置或调用失败，Helm 会保留规则结果，并记录安全兜底原因。"}
          </div>
          <div className="grid gap-4 xl:grid-cols-[0.92fr_1.08fr]">
            <div className="theme-surface-panel space-y-3 rounded-2xl px-4 py-4">
              <p className="text-sm font-semibold text-[color:var(--foreground)]">
                {english ? "Service capabilities" : "服务能力"}
              </p>
              {llmConfig.providerSummaries.map((provider) => (
                <div key={provider.provider} className="workspace-panel rounded-2xl px-4 py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-sm font-medium text-[color:var(--foreground)]">
                      {formatSettingsModelProviderName(provider, english)}
                    </p>
                    <Badge variant={provider.configured ? "success" : "warning"}>
                      {provider.configured
                        ? english
                          ? "Configured"
                          : "已配置"
                        : english
                          ? "Not configured"
                        : "未配置"}
                    </Badge>
                  </div>
                  <p className="mt-2 text-xs text-[color:var(--muted-foreground)]">
                    {formatSettingsModelProviderDetail(provider.provider, english)}
                  </p>
                  <div className="mt-3 flex flex-wrap gap-2">
                    {provider.capabilities.structuredOutput ? (
                      <Badge variant="info">{english ? "Stable field output" : "稳定字段输出"}</Badge>
                    ) : null}
                    {provider.capabilities.configurableBaseUrl ? (
                      <Badge variant="neutral">{english ? "Configurable base URL" : "可自定义 Base URL"}</Badge>
                    ) : null}
                    {provider.capabilities.audioTranscription ? (
                      <Badge variant="approval">{english ? "Audio transcription" : "支持音频转写"}</Badge>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
            <div className="theme-surface-panel space-y-3 rounded-2xl px-4 py-4">
              <p className="text-sm font-semibold text-[color:var(--foreground)]">
                {english ? "Current prompt registry" : "当前说明模板"}
              </p>
              {llmConfig.promptSummaries.map((prompt) => (
                <div key={prompt.key} className="workspace-panel rounded-2xl px-4 py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-sm font-medium text-[color:var(--foreground)]">
                      {formatSettingsPromptName(prompt.key, english)}
                    </p>
                    <Badge variant="info">{formatSettingsPromptVersion(prompt.version, english)}</Badge>
                  </div>
                  <p className="mt-2 text-sm leading-6 text-[color:var(--muted)]">
                    {formatSettingsPromptDescription(prompt.description, english)}
                  </p>
                  <div className="mt-3 flex flex-wrap gap-2">
                    {prompt.taskTypes.map((taskType) => (
                      <Badge key={taskType} variant="neutral">
                        {formatSettingsPromptTaskType(taskType, english)}
                      </Badge>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="grid gap-3 lg:grid-cols-2">
            {crmSources.length ? (
              crmSources.map((source) => (
                <div key={source.id} className="theme-surface-panel-soft rounded-[20px] p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <p className="font-semibold text-[color:var(--foreground)]">
                        {source.sourceType === "HUBSPOT" ? "HubSpot" : "Salesforce"}
                      </p>
                      <p className="mt-1 text-sm text-[color:var(--muted)]">
                        {source.externalAccountLabel ?? (english ? "Unnamed CRM source" : "未命名客户关系系统来源")}
                      </p>
                    </div>
                    <Badge
                      variant={
                        source.status === "CONNECTED"
                          ? "success"
                          : source.status === "ERROR"
                            ? "danger"
                            : "warning"
                      }
                    >
                      {formatSettingsConnectorStatus(source.status, english)}
                    </Badge>
                  </div>
                  <div className="mt-3 grid gap-3 sm:grid-cols-2">
                    <Info
                      label={english ? "Auth mode" : "认证方式"}
                      value={formatSettingsConnectorAuthMode(source.authMode, english)}
                    />
                    <Info
                      label={english ? "Last sync" : "最近同步"}
                      value={
                        source.lastSyncedAt
                          ? formatAccountDateLabel(source.lastSyncedAt, english)
                          : english
                            ? "No sync yet"
                            : "还没有同步"
                      }
                    />
                  </div>
                </div>
              ))
            ) : (
              <div className="theme-surface-panel-dashed rounded-[20px] p-4 text-sm text-[color:var(--muted-foreground)]">
                {english
                  ? "There is no CRM import source yet. If a pilot customer already has HubSpot or Salesforce, connect it first from `/imports/crm`."
                  : "还没有客户关系系统导入来源。试点客户如果已有 HubSpot / Salesforce，建议先去 `/imports/crm` 接入。"}
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      ) : null}
          </div>
        </> }]} />
        {mailboxControls && <Collapse size="small" items={[{ key: "details", label: <>{english ? "Mailbox" : "邮箱"}</>, children: <>

          <div className="mt-3">{mailboxControls}</div>
        </> }]} />}
      </AntCard>
      <Modal open={switchOpen} footer={null} onCancel={() => setSwitchOpen(false)} destroyOnHidden
        title={english ? "Switch organization" : "切换组织"}>
        <div className="space-y-4">
<Select virtual={false} value={selectedWorkspaceId} onChange={setSelectedWorkspaceId} aria-label={english ? "Active organization" : "当前组织"} options={[...((data.organizations.map((organization) => (
                  ({ value: organization.workspaceId, label: organization.name })
                ))) ?? [])]} />
<div className="grid gap-3 md:grid-cols-2">
              {data.organizations.map((organization) => (
                <div
                  key={organization.workspaceId}
                  className={`theme-surface-panel rounded-2xl px-4 py-4 ${
                    organization.workspaceId === data.organizationSummary.activeWorkspaceId
                      ? "ring-1 ring-[color:var(--border-strong)]"
                      : ""
                  }`}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-sm font-semibold text-[color:var(--foreground)]">{organization.name}</p>
                    <Badge
                      variant={
                        organization.workspaceId === data.organizationSummary.activeWorkspaceId
                          ? "approval"
                          : "neutral"
                      }
                    >
                      {organization.workspaceId === data.organizationSummary.activeWorkspaceId
                        ? english
                          ? "Active"
                          : "当前组织"
                        : english
                          ? "Available"
                          : "可切换"}
                    </Badge>
                  </div>
                  <p className="mt-2 text-xs text-[color:var(--muted-foreground)]">
                    {roleLabelsByLocale[organization.role]} ·{" "}
                    {accessStateLabels[organization.accessState][english ? "en" : "zh"]} ·{" "}
                    {english ? `${organization.memberCount} members` : `${organization.memberCount} 位成员`}
                  </p>
                </div>
              ))}
            </div>
<Button
              onClick={switchOrganization}
              disabled={pending || selectedWorkspaceId === data.organizationSummary.activeWorkspaceId}
            >
              {english ? "Switch active organization" : "切换当前组织"}
            </Button>
        </div>
      </Modal>
      <AntCard size="small" title={english ? "Recent notifications" : "最近通知"}>
        <div className="space-y-3">{data.notifications.length ? (
            data.notifications.map((notification) => (
              <div key={notification.id} className="theme-surface-panel rounded-2xl px-4 py-4">
                <p className="font-medium text-[color:var(--foreground)]">
                  {formatShellAlertText(notification.title, english)}
                </p>
                <p className="mt-2 text-sm text-[color:var(--muted-foreground)]">
                  {formatShellAlertText(notification.body, english)}
                </p>
                <p className="mt-2 text-xs text-[color:var(--muted-foreground)]">
                  {formatAccountDateLabel(notification.createdAt, english)}
                </p>
              </div>
            ))
          ) : (
            <p className="text-[color:var(--muted-foreground)]">{english ? "No notifications yet" : "还没有通知"}</p>
          )}</div>
      </AntCard>
    </div>
  );
}

type SettingsOrganizationCardProps = {
  currentAccessStateLabel: string;
  defaultStrategiesSummary: string;
  english: boolean;
  focusAreasSummary: string;
  roleLabelsByLocale: Record<string, string>;
  viewer: {
    name: string;
    email: string;
    role: string;
    title: string | null;
  } | null;
  workspace: SettingsClientProps["data"]["workspace"];
};

/**
 * Object-first (wave 4): the organisation and the viewer's own identity open
 * /settings, before any tab or system judgement.
 */
export function SettingsOrganizationCard({
  currentAccessStateLabel,
  defaultStrategiesSummary,
  english,
  focusAreasSummary,
  roleLabelsByLocale,
  viewer,
  workspace,
}: SettingsOrganizationCardProps) {
  const notSet = english ? "Not set" : "未设置";

  return (
    <AntCard size="small" classNames={{ body: "flex min-w-0 flex-col gap-3" }} title={english ? "Organization info" : "组织信息"} data-settings-organization-facts="true">
      <Descriptions size="small" column={{ xs: 1, sm: 2, lg: 3 }} items={[
        { key: "workspace", label: english ? "Workspace name" : "工作区名称", children: workspace?.name ?? notSet },
        { key: "state", label: english ? "Current state" : "当前状态", children: currentAccessStateLabel },
        ...(viewer ? [{ key: "role", label: english ? "Your role" : "你的角色", children: roleLabelsByLocale[viewer.role] ?? viewer.role }] : []),
      ]} />
      <Collapse size="small" items={[{ key: "details", label: <>{english ? "More organization information" : "更多组织信息"}</>, children: <>

        <div className="mt-3" data-settings-viewer-identity="true">
          <Descriptions size="small" column={{ xs: 1, sm: 2, lg: 3 }} items={[
            ...(viewer ? [
              { key: "viewer", label: english ? "You" : "你", children: viewer.name + (viewer.title ? " · " + viewer.title : "") },
              { key: "email", label: english ? "Email" : "邮箱", children: viewer.email },
            ] : []),
            { key: "identity", label: english ? "Default persona" : "默认身份", children: workspace?.profileType ?? notSet },
            { key: "focus", label: english ? "Focus areas" : "关注目标", children: focusAreasSummary },
            { key: "strategies", label: english ? "Default strategies" : "默认策略", children: defaultStrategiesSummary },
          ]} />
        </div>
      </> }]} />
    </AntCard>
  );
}
