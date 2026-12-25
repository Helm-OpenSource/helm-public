import { resolveWorkspaceUiLocale, type UiLocale } from "@/lib/i18n/config";
import { resolveWorkspaceDemoMode, type DemoMode } from "@/lib/demo/demo-modes";
import { safeParseJson } from "@/lib/utils";

export type WorkspaceFeatureFlags = {
  multilingualUi: boolean;
  diagnosticsCenter: boolean;
  crmFirstImports: boolean;
  captureAudio: boolean;
  llmEnhancement: boolean;
  evolutionSignals: boolean;
  swarmReadOnlyWorkers: boolean;
  /** 控制塔 home：/dashboard 内容开关（默认关 = 旧版视图即回滚态）。 */
  controlTowerHome: boolean;
  /** First authenticated use may activate the member's own invited membership. */
  membershipAutoActivation: boolean;
};

export const defaultWorkspaceFeatureFlags: WorkspaceFeatureFlags = {
  multilingualUi: true,
  diagnosticsCenter: true,
  crmFirstImports: true,
  captureAudio: true,
  llmEnhancement: true,
  evolutionSignals: true,
  swarmReadOnlyWorkers: false,
  controlTowerHome: false,
  membershipAutoActivation: true,
};

export function parseWorkspaceFeatureFlags(raw: string | null | undefined): WorkspaceFeatureFlags {
  const parsed = safeParseJson<Partial<WorkspaceFeatureFlags> | null>(raw, null);
  return {
    multilingualUi: parsed?.multilingualUi ?? defaultWorkspaceFeatureFlags.multilingualUi,
    diagnosticsCenter: parsed?.diagnosticsCenter ?? defaultWorkspaceFeatureFlags.diagnosticsCenter,
    crmFirstImports: parsed?.crmFirstImports ?? defaultWorkspaceFeatureFlags.crmFirstImports,
    captureAudio: parsed?.captureAudio ?? defaultWorkspaceFeatureFlags.captureAudio,
    llmEnhancement: parsed?.llmEnhancement ?? defaultWorkspaceFeatureFlags.llmEnhancement,
    evolutionSignals: parsed?.evolutionSignals ?? defaultWorkspaceFeatureFlags.evolutionSignals,
    swarmReadOnlyWorkers:
      parsed?.swarmReadOnlyWorkers ?? defaultWorkspaceFeatureFlags.swarmReadOnlyWorkers,
    // 回滚不变量：仅字面 true 开启控制塔；"true"/1 等非法 truthy 值一律回旧版视图。
    controlTowerHome: parsed?.controlTowerHome === true,
    // Compatibility opt-out: only an explicit boolean false disables the legacy behavior.
    membershipAutoActivation: parsed?.membershipAutoActivation !== false,
  };
}

/**
 * 工作区默认落地页(登录后 /dashboard 的可配置重定向;行业中立,由 tenant 在
 * workspace.configuration JSON 里声明 defaultLandingPath)。
 * fail-closed 校验:仅接受站内绝对路径("/x..."),拒绝协议/双斜杠/回到 /dashboard 自环;
 * 非法或缺失一律 null(保持原生 dashboard 行为)。
 */
export function resolveWorkspaceDefaultLandingPath(
  rawConfiguration: string | null | undefined,
): string | null {
  const parsed = safeParseJson<{ defaultLandingPath?: unknown } | null>(rawConfiguration, null);
  const value = parsed?.defaultLandingPath;
  if (typeof value !== "string") return null;
  const path = value.trim();
  if (!path.startsWith("/") || path.startsWith("//")) return null;
  if (path.includes(":") || path.includes("\\") || path.length > 200) return null;
  if (path === "/dashboard" || path.startsWith("/dashboard?")) return null;
  return path;
}

export function serializeWorkspaceFeatureFlags(flags: WorkspaceFeatureFlags) {
  return JSON.stringify(flags);
}

/**
 * Applies `updates` to the stored flags. Other modules keep their own keys in the same column: those are carried
 * over with their stored values and stay theirs to interpret. Returns null when the stored text is not a JSON
 * object; the caller must then refuse to save, because writing would silently discard whatever the text held.
 */
export function mergeWorkspaceFeatureFlags(
  current: string | null | undefined,
  updates: Partial<WorkspaceFeatureFlags>,
): WorkspaceFeatureFlags | null {
  // Nothing stored (NULL, blank or a JSON null) has no keys to lose and keeps the defaults. Blank means JSON's own
  // whitespace: trim() also drops a byte order mark or a full-width space, which JSON.parse and every reader reject.
  const stored = /^[ \t\n\r]*$/.test(current ?? "") ? {} : safeParseJson<unknown>(current, false) ?? {};
  if (typeof stored !== "object" || Array.isArray(stored)) return null;
  return { ...stored, ...parseWorkspaceFeatureFlags(current), ...updates };
}

export function getEnabledFeatureFlagCount(flags: WorkspaceFeatureFlags) {
  return Object.values(flags).filter(Boolean).length;
}

export type WorkspaceUiConfig = {
  locale: UiLocale;
  pilotMode: boolean;
  captureConsentRequired: boolean;
  dataRetentionDays: number;
  featureFlags: WorkspaceFeatureFlags;
  demoMode: DemoMode | null;
};

export function normalizeWorkspaceUiConfig(input: {
  requestLocale?: string | null;
  userLocale?: string | null;
  defaultLocale?: string | null;
  tenantOverlayDefaultLocale?: string | null;
  deploymentProfileDefaultLocale?: string | null;
  pilotMode?: boolean | null;
  captureConsentRequired?: boolean | null;
  dataRetentionDays?: number | null;
  featureFlagsJson?: string | null;
  configuration?: string | null;
}): WorkspaceUiConfig {
  return {
    locale: resolveWorkspaceUiLocale({
      requestLocale: input.requestLocale,
      userLocale: input.userLocale,
      workspaceDefaultLocale: input.defaultLocale,
      tenantOverlayDefaultLocale: input.tenantOverlayDefaultLocale,
      deploymentProfileDefaultLocale: input.deploymentProfileDefaultLocale,
    }),
    pilotMode: input.pilotMode ?? true,
    captureConsentRequired: input.captureConsentRequired ?? true,
    dataRetentionDays: input.dataRetentionDays ?? 90,
    featureFlags: parseWorkspaceFeatureFlags(input.featureFlagsJson),
    demoMode: resolveWorkspaceDemoMode("configuration" in input ? (input as { configuration?: string | null }).configuration : null),
  };
}
