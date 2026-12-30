import type { IdentityMatchStatus } from "@prisma/client";

export type OrganizationGovernanceAuditMarker = {
  createdAt: Date;
  actionType: string;
  summary: string;
  actor: string;
  targetType: string;
  targetId: string;
  sourcePage: string | null;
} | null;

export type OrganizationWebhookCallbackMarker = {
  recordedAt: Date;
  governanceStatus: string;
  summary: string;
  provider: string;
  callbackMode: string;
  resolutionSource: string | null;
  hintSource: string | null;
  hintWorkspaceId: string | null;
  workspaceScoped: boolean;
} | null;

export type OrganizationIdentityMatchMarker = {
  recordedAt: Date;
  status: IdentityMatchStatus;
  reason: string | null;
  externalType: string;
  externalId: string;
  internalObjectType: string | null;
  internalObjectId: string | null;
  matchScore: number;
} | null;

export type FormalReviewChecklistState = {
  catalogPatchReady: boolean;
  testsReady: boolean;
  guardsReady: boolean;
  docsReady: boolean;
  boundaryConfirmed: boolean;
};

export type SettingsTab =
  | "account"
  | "billing"
  | "connectors"
  | "policies"
  | "budgets"
  | "permissions"
  | "platform-accounts"
  | "seat-devices"
  | "pilot";

export function resolveInitialSettingsTab(value: string | null | undefined): SettingsTab {
  if (
    value === "account" ||
    value === "billing" ||
    value === "connectors" ||
    value === "policies" ||
    value === "budgets" ||
    value === "permissions" ||
    value === "platform-accounts" ||
    value === "seat-devices" ||
    value === "pilot"
  ) {
    return value;
  }

  return "account";
}

/**
 * Viewers who do not administer settings get the account and permissions tabs;
 * reviewers additionally read the rules tab (owner decision on #467). The other
 * tabs depend on workspace-wide loads that are skipped for them, so a deep link
 * falls back to the account tab.
 */
export function resolveSettingsTabForView(
  value: string | null | undefined,
  settingsAdminView: boolean,
  policyRulesReadable = false,
  seatDevicesReadable = false,
  accountsReadable = false,
): SettingsTab {
  const tab = resolveInitialSettingsTab(value);
  if (tab === "platform-accounts") return settingsAdminView && accountsReadable ? tab : "account";
  if (tab === "seat-devices") return seatDevicesReadable ? tab : "account";
  if (settingsAdminView || tab === "account" || tab === "permissions") {
    return tab;
  }
  return tab === "policies" && policyRulesReadable ? tab : "account";
}

export type SettingsConnectorCallbackStatus =
  | "SUCCESS"
  | "FAILURE"
  | "UNRESOLVED"
  | "MISMATCH";

export type SettingsConnectorFailurePosture =
  | "CLEAR"
  | "RETRYABLE"
  | "REVIEW_REQUIRED";

export type SettingsConnectorIngestStatus =
  | "SUCCESS"
  | "PARTIAL"
  | "FAILURE"
  | "UNRESOLVED";

export type SettingsConnectorIngestScope =
  | "MEETINGS"
  | "CALENDAR"
  | "BITABLE"
  | "TODO"
  | "PROJECTS"
  | "MANAGEMENT"
  | "WORK"
  | "MESSAGE_NOTIFICATIONS";

export type SettingsConnectorIngestScopeStatus =
  | "INGESTED"
  | "UNRESOLVED"
  | "FAILED";

export type SettingsConnectorValidationStatus =
  | "SUCCESS"
  | "PARTIAL"
  | "FAILURE"
  | "UNRESOLVED";

export type SettingsConnectorSummary = {
  lastCallbackResult?: {
    status: SettingsConnectorCallbackStatus;
    failurePosture: SettingsConnectorFailurePosture;
  } | null;
  lastIngestResult?: {
    status: SettingsConnectorIngestStatus;
    failurePosture: SettingsConnectorFailurePosture;
    scopeResults: Array<{
      scope: SettingsConnectorIngestScope;
      status: SettingsConnectorIngestScopeStatus;
    }>;
  } | null;
  calendarRegistry?: {
    boundCalendars: Array<{
      calendarId: string;
    }>;
    lastValidationResult: {
      status: SettingsConnectorValidationStatus;
    } | null;
  } | null;
} | null;

export type SettingsConnectorState = {
  tab?: string;
  connector?: string;
  status?: string;
  message?: string;
};
