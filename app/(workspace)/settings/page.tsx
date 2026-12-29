import { canManageAccounts } from "@/lib/auth/platform-account-authority";
import { explicitInvitationsEnabled } from "@/lib/auth/workspace-invitations";
import { activationTargetRoles } from "@/lib/auth/member-activation-policy";
import type { AccessState, WorkspaceRole } from "@prisma/client";
import { canAdministerWorkspaceSettings } from "@/lib/auth/settings-governance";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import { getSettingsData } from "@/features/settings/queries";
import { SettingsClient } from "@/features/settings/settings-client";
import { isDingTalkDirectorySyncConfigured, isDingTalkMcpConfigured, isDingTalkOauthConfigured } from "@/lib/connectors/dingtalk";
import { isAliyunMailConfigured } from "@/lib/connectors/google";
import { managesResets } from "@/lib/auth/managed-reset";
import { isSeatDeviceAuthDeploymentEnabled } from "@/lib/seat-device/contract";
import { db } from "@/lib/db";
import { hasMailboxSettingsEntry } from "@/lib/mail/connect";
import { isSecureConnectorTokenStorageEnabled } from "@/lib/connectors/token-store";
import {
  isFeishuBitableConfigured,
  isFeishuDirectorySyncConfigured,
  isFeishuOauthConfigured,
} from "@/lib/connectors/feishu";
import { isWeComDirectorySyncConfigured, isWeComOauthConfigured } from "@/lib/connectors/wecom";
import {
  getOpenAICompatibleApiKey,
  getOpenAICompatibleBaseUrl,
  getWorkspaceLLMConfig,
  isLLMProviderConfigured,
} from "@/lib/llm/config";
import {
  getDefaultLocalGemmaModel,
  getLLMModelCatalog,
  probeOpenAICompatibleModels,
  type LLMConnectionProbe,
} from "@/lib/llm/model-catalog";
import { getRegisteredPromptSummaries } from "@/lib/llm/prompt-registry";
import { listRegisteredProviders } from "@/lib/llm/provider-registry";

type SettingsClientProps = Parameters<typeof SettingsClient>[0];

export default async function SettingsPage({
  searchParams,
}: {
  searchParams: Promise<{
    tab?: string;
    connector?: string;
    status?: string;
    message?: string;
    billingStatus?: string;
    billingMessage?: string;
  }>;
}) {
  const session = await getCurrentWorkspaceSession();
  const props = await loadSettingsClientProps({
    workspaceId: session.workspace.id,
    userId: session.user.id,
    viewerRole: session.membership.role,
    viewerAccessState: session.accessState,
    searchParams,
  });
  const showMailboxEntry =
    session.membership.status === "ACTIVE" &&
    (await hasMailboxSettingsEntry(db, { workspaceId: session.workspace.id, userId: session.user.id }));

  const active = session.membership.status === "ACTIVE";
  const administrative = active && ["OWNER", "ADMIN"].includes(session.membership.role);
  const activationEnabled = process.env.HELM_AUTH_MEMBER_ACTIVATION_ENABLED === "true";
  const showSeatDevices = active && isSeatDeviceAuthDeploymentEnabled();
  const teamTab = !props.connectorState.tab || props.connectorState.tab === "permissions";
  const candidates = administrative && teamTab && activationEnabled ? await db.membership.findMany({
    where: {
      workspaceId: session.workspace.id,
      id: { in: props.data.memberships.map(member => member.id) },
      status: "INVITED", role: { in: activationTargetRoles(session.membership.role) },
      user: { passwordHash: null, memberships: { none: { workspaceId: { not: session.workspace.id }, status: { not: "INACTIVE" } } } },
    },
    select: { id: true, status: true, role: true },
  }) : [];
  const showPlatformAccounts = administrative && await db.$transaction(tx => canManageAccounts(tx, {
    workspaceId:session.workspace.id, userId:session.user.id,
    membershipId:session.membership.id, sessionId:session.authSessionId,
  })).catch(() => false);
  return <SettingsClient
    showPlatformAccounts={showPlatformAccounts}
    {...props}
    showInvitations={active && explicitInvitationsEnabled()}
    showSeatDevices={showSeatDevices}
    showMailboxEntry={showMailboxEntry}
    showAiAccess={active && process.env.HELM_MEMBER_MCP_ENABLED === "true"}
    managedReset={administrative && managesResets(session.workspace.id)}
    activationMemberIds={candidates.filter(member => member.status === "INVITED").map(member => member.id)}
  />;

}

// Members and reviewers do not see the judgement-service section, so the live
// endpoint probe (a network call on every visit) only runs for viewers who
// administer settings.
function buildSkippedConnectionProbe(): LLMConnectionProbe {
  return {
    baseUrl: "",
    hasCredential: false,
    reachable: false,
    availableModelIds: [],
    errorMessage: null,
    checkedAt: new Date().toISOString(),
    probeMode: "healthz",
  };
}

async function loadSettingsClientProps(input: {
  workspaceId: string;
  userId: string;
  viewerRole: WorkspaceRole;
  viewerAccessState: AccessState;
  searchParams: Promise<{
    tab?: string;
    connector?: string;
    status?: string;
    message?: string;
    billingStatus?: string;
    billingMessage?: string;
  }>;
}): Promise<SettingsClientProps> {
  try {
    const settingsAdminView = canAdministerWorkspaceSettings(input.viewerRole);
    const data = await getSettingsData(input.workspaceId, input.userId, {
      role: input.viewerRole,
      accessState: input.viewerAccessState,
    });
    const llmConfig = await getWorkspaceLLMConfig(input.workspaceId);
    const connectorState = await input.searchParams;
    const providerSummaries = listRegisteredProviders();
    const promptSummaries = getRegisteredPromptSummaries();
    const modelCatalog = getLLMModelCatalog();
    const connectionProbe = settingsAdminView
      ? await probeOpenAICompatibleModels({
          provider: llmConfig.provider,
          apiKey: getOpenAICompatibleApiKey(llmConfig.provider),
          baseUrl: getOpenAICompatibleBaseUrl(llmConfig.provider),
        })
      : buildSkippedConnectionProbe();

    return {
      data,
      connectorState,
      billingState: {
        status: connectorState.billingStatus,
        message: connectorState.billingMessage,
      },
      connectorConfig: {
        gmailOauthReady: isAliyunMailConfigured(),
        dingtalkOauthReady: isDingTalkOauthConfigured(),
        dingtalkMcpReady: isDingTalkMcpConfigured(),
        dingtalkDirectorySyncReady: isDingTalkDirectorySyncConfigured(),
        wecomOauthReady: isWeComOauthConfigured(),
        wecomDirectorySyncReady: isWeComDirectorySyncConfigured(),
        feishuOauthReady: isFeishuOauthConfigured(),
        feishuDirectorySyncReady: isFeishuDirectorySyncConfigured(),
        feishuBitableReady: isFeishuBitableConfigured(),
        secureTokenStorage: isSecureConnectorTokenStorageEnabled(),
      },
      llmConfig: {
        enabled: llmConfig.llmEnabled,
        provider: llmConfig.provider,
        defaultModel: llmConfig.defaultModel,
        extractionModel: llmConfig.extractionModel,
        briefingModel: llmConfig.briefingModel,
        reasoningModel: llmConfig.reasoningModel,
        providerReady: isLLMProviderConfigured(llmConfig.provider),
        baseUrl: connectionProbe.baseUrl,
        budgetTier: llmConfig.llmBudgetTier ?? "pilot",
        localGemmaModel: getDefaultLocalGemmaModel(),
        modelCatalog,
        connectionProbe,
        providerSummaries,
        promptSummaries,
      },
    };
  } catch (error) {
    console.error("[settings/page] failed to render settings", {
      workspaceId: input.workspaceId,
      userId: input.userId,
      error,
    });
    throw error;
  }
}
