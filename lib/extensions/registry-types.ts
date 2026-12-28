/**
 * lib/extensions/registry-types.ts
 *
 * Pure type surface shared by `registry-contract.ts` (the registry store) and
 * `registry.tsx` (the Core seam). Core-only: no `@/extensions/<tenant>/*`
 * imports. Kept identical to the pre-inversion public types so the existing
 * callers compile unchanged.
 */

import type { ReactNode } from "react";
import { SolutionExtensionKind } from "@prisma/client";
import type {
  PermissionDecision,
  PermissionFailureCode,
  PermissionSubject,
} from "@/lib/auth/permission-policy";
import type { MainlineReadout } from "@/lib/shell/operating-mainline";
import type { NorthstarKpi } from "@/lib/shell/northstar-kpi";
import type { AttentionItem } from "@/lib/shell/attention-feed";
import type { OperationSuggestion } from "@/lib/shell/operation-suggestion";
import type { RoleHomeRoutingTable } from "@/lib/shell/role-home-routing";
import type { WorkstationDescriptor } from "@/lib/shell/workstation";
import type { AgentRunAuditEntry } from "@/lib/shell/run-trajectory-audit";

export type WorkspaceLike = {
  id: string;
  slug: string;
  systemKey?: string | null;
  workspaceClass?: string | null;
};

export type ShellRuntimeContext = {
  /**
   * Optional read-model scope selected by the current shell surface route.
   * Providers must treat this as untrusted user input and apply their own
   * allow-list / fail-closed semantics before using it in queries.
   */
  assetScope?: string | null;
};

export type ExtensionAccessContext = {
  subject?: PermissionSubject | null;
  traceId?: string;
};

export type ExtensionAccessResult = {
  ok: boolean;
  reason?: string;
  failureCode?: PermissionFailureCode;
  decision?: PermissionDecision;
};

export type ExtensionAccessProbe = (
  workspace: WorkspaceLike,
  context?: ExtensionAccessContext,
) => Promise<ExtensionAccessResult>;

export type SolutionExtensionCatalogEntry = {
  extensionKey: string;
  kind: SolutionExtensionKind;
  nameZh: string;
  nameEn: string;
  descriptionZh: string;
  descriptionEn: string;
};

export type ReportsExtensionTab = {
  key: string;
  label: string;
  href: string;
};

export type ReportsExtensionPageViewEvent = {
  eventName: string;
  sourcePage: string;
  targetType: string;
  targetId: string;
};

export type ResolvedReportsExtensionsType = {
  tabs: ReportsExtensionTab[];
  active: null | {
    surface: ReactNode;
    pageViewEvent: ReportsExtensionPageViewEvent | null;
  };
};

export type ReportsExtensionSurfaceUser = {
  id: string;
  name?: string | null;
  email?: string | null;
};

export type ReportsExtensionSurfaceMembership = {
  id?: string;
  workspaceId: string;
  role?: string;
  status?: string;
  rolePresetKey?: string | null;
  persona?: string | null;
};

export type ReportsExtensionSurfaceContext = {
  matchedTab: string;
  english: boolean;
  workspace: WorkspaceLike;
  user?: ReportsExtensionSurfaceUser | null;
  membership?: ReportsExtensionSurfaceMembership | null;
};

export type ReportsExtensionDescriptor = {
  id: string;
  getAccess: ExtensionAccessProbe;
  buildTabs: (english: boolean) => ReadonlyArray<ReportsExtensionTab>;
  matchTab: (requested: string | undefined) => string | null;
  renderSurface: (input: ReportsExtensionSurfaceContext) => ReactNode;
  buildPageViewEvent: (input: {
    matchedTab: string;
  }) => ReportsExtensionPageViewEvent | null;
  /**
   * Optional locale override for the inline degraded-panel fallback. A pack
   * whose surfaces always render in a fixed language (e.g. a zh-CN-only tenant)
   * supplies this so Core's generic fallback matches the pack's locale without
   * Core importing any tenant locale code.
   */
  resolveFallbackEnglish?: () => boolean;
};

export type AccountBindingContribution = {
  visible: boolean;
  ready: boolean;
  startPath: string;
  entryButton: (props: { english: boolean }) => ReactNode;
};

/** A workspace-gated section rendered before the shared CRM imports surface. */
export type ImportsTopSectionContribution = {
  id: string;
  getAccess: ExtensionAccessProbe;
  render: (input: { workspace: WorkspaceLike; english: boolean }) => ReactNode;
};

export type ResolvedImportsExtensionsType = {
  accountBinding: AccountBindingContribution | null;
};

export type BiBoardContribution = {
  previewApiUrl: string;
  handoffExecutionLogsApiUrl: string;
  ctaHref: string;
  descriptionEnglish: string;
  descriptionChinese: string;
  ctaLabelEnglish: string;
  ctaLabelChinese: string;
};

export type ResolvedApprovalsExtensionsType = {
  biBoard: BiBoardContribution | null;
};

export type WorkspaceNavExtensionIconKey =
  | "shield-check"
  | "chart"
  | "users"
  | "rocket"
  | "compass"
  | "boxes";

// Pack-neutral status badge for a nav item. Tones are generic so Core stays
// agnostic of any pack's domain status vocabulary (a pack/overlay maps its own
// statuses — e.g. NPA workbench surfaceStatus — onto these tones).
export type WorkspaceNavExtensionBadgeTone = "live" | "planned" | "muted" | "blocked";

export type WorkspaceNavExtensionStatusBadge = {
  label: string;
  tone: WorkspaceNavExtensionBadgeTone;
};

export type WorkspaceNavExtensionItem = {
  key: string;
  href: string;
  label: string;
  iconKey: WorkspaceNavExtensionIconKey;
  // Opt an authorized settingsSection item into the mobile drawer. Desktop-only by default.
  mobileSettings?: boolean;
  description?: string;
  // Optional, additive: when set, renders a small status badge after the label.
  // Existing items without it render unchanged (backward compatible).
  statusBadge?: WorkspaceNavExtensionStatusBadge;
};

export type WorkspaceNavExtensionCluster = {
  // Customer assets items fall back to Extensions in destination catalog mode.
  placement?: "customer-assets";
  // Show the cluster under Settings in both catalog modes. Takes precedence over placement.
  settingsSection?: boolean;
  extensionKey: string;
  label: string;
  items: WorkspaceNavExtensionItem[];
};

export type ResolvedWorkspaceNavExtensionsType = {
  clusters: WorkspaceNavExtensionCluster[];
};

export type WorkspaceNavExtensionDescriptor = {
  id: string;
  getAccess: ExtensionAccessProbe;
  buildCluster: (
    english: boolean,
    accessContext?: ExtensionAccessContext,
  ) => WorkspaceNavExtensionCluster;
};

/**
 * Shell-surface stability marker (Default Operating Workspace blueprint,
 * Phase 2). `experimental` = the shape is open into `PackContributions` but the
 * contract is **not frozen** — freezing (removing `experimental`) requires a
 * second real *external* consumer per blueprint §3.2 (Core default provider +
 * one private Overlay do not constitute two independent consumers).
 */
export type ShellSurfaceStability = "experimental";

/**
 * Single-winner "operating mainline" surface provider (blueprint §4.2).
 *
 * The readout is data-only: `MainlineReadout` carries no action-callback fields
 * and `validateMainlineReadout` runtime-rejects any function-typed node field
 * (iron law §4.1.1 — surfaces are read/navigate only). `getAccess` /
 * `buildMainline` are the provider-side build functions (the §4.2
 * `MainlineDescriptor` shape), not per-item action callbacks.
 *
 * Selection follows the binding-is-authorization model (§4.3): a provider only
 * wins with an explicit, valid, surface-scoped binding; otherwise the Core
 * default provider is used. `priority` is diagnostic ordering / admin
 * recommendation only and never auto-takes-over.
 */
export type MainlineProviderContribution = {
  providerId: string;
  /** Incompatible versions must not enter the candidate set (§4.3.2). */
  contractVersion: string;
  /** Diagnostic ordering / candidate recommendation only — not runtime takeover. */
  priority: number;
  provenance: string;
  stability: ShellSurfaceStability;
  /** Reuses the existing 2500ms access-probe timeout wrapper (§4.2). */
  getAccess: ExtensionAccessProbe;
  buildMainline: (input: {
    workspace: WorkspaceLike;
    english: boolean;
    runtimeContext?: ShellRuntimeContext;
  }) => Promise<MainlineReadout>;
};

/**
 * Northstar-KPI source (blueprint §4.2, **concat** surface — multiple eligible
 * providers' KPIs are merged, unlike the single-winner mainline). Data-only:
 * `NorthstarKpi` carries no callback fields and no raw currency (currency is
 * `currency_band` only). `experimental` until a second real external consumer.
 */
export type NorthstarKpiSourceContribution = {
  providerId: string;
  contractVersion: string;
  provenance: string;
  stability: ShellSurfaceStability;
  getAccess: ExtensionAccessProbe;
  buildKpis: (input: {
    workspace: WorkspaceLike;
    english: boolean;
    runtimeContext?: ShellRuntimeContext;
    signal?: AbortSignal;
  }) => Promise<ReadonlyArray<NorthstarKpi>>;
};

/**
 * Attention source (blueprint §4.2/§4.4, **concat** surface). Items are
 * de-identified (label = ref only, no PII), navigate-only, role-filtered. The
 * aggregator (`resolveShellAttention`) collects sources concurrently under a
 * per-source timeout + aggregate deadline, dedupes across sources, and renders
 * an "unreturned source" item for any source that misses the budget (§4.4).
 * `signal` is aborted when the aggregate deadline fires. `experimental`.
 */
export type AttentionSourceContribution = {
  providerId: string;
  contractVersion: string;
  provenance: string;
  stability: ShellSurfaceStability;
  getAccess: ExtensionAccessProbe;
  buildAttention: (input: {
    workspace: WorkspaceLike;
    english: boolean;
    roleCategory?: string | null;
    runtimeContext?: ShellRuntimeContext;
    signal?: AbortSignal;
  }) => Promise<ReadonlyArray<AttentionItem>>;
};

/**
 * Operation-suggestion source (methodology v2 / Phase 4, **concat**,
 * experimental). Infrequent operations are de-identified Agent-ready Change
 * Packets with goal, permissions, bounded changes, dry-run, approval, rollback
 * and receipt requirements. Packet ≠ execution: items are read/navigate-only,
 * carry no callbacks or credentials, and Helm never executes them. Same §4.4
 * aggregation as attention. `experimental`.
 */
export type OperationSuggestionSourceContribution = {
  providerId: string;
  contractVersion: string;
  provenance: string;
  stability: ShellSurfaceStability;
  getAccess: ExtensionAccessProbe;
  buildOperationSuggestions: (input: {
    workspace: WorkspaceLike;
    english: boolean;
    signal?: AbortSignal;
  }) => Promise<ReadonlyArray<OperationSuggestion>>;
};

/**
 * Role-home routing provider (blueprint Phase 3, **single-winner**, experimental).
 * Produces the roleCategory → control_tower | workstation routing table (with a
 * mandatory generic fallback). Selected via the binding-is-authorization model
 * (§4.3) exactly like the mainline; no valid binding ⇒ Core default routing.
 */
export type RoleHomeRoutingProviderContribution = {
  providerId: string;
  contractVersion: string;
  priority: number;
  provenance: string;
  stability: ShellSurfaceStability;
  getAccess: ExtensionAccessProbe;
  buildRoleHomeRouting: (input: {
    workspace: WorkspaceLike;
    english: boolean;
  }) => Promise<RoleHomeRoutingTable>;
};

/**
 * Workstation source (blueprint Phase 3/§4.1.5, **concat**, experimental).
 * Registers which workstations exist, whose home lands there, and how to
 * navigate — the workstation PAGE itself is not in the contract (§4.1.5).
 * Navigate-only, no callbacks. Same §4.4 aggregation as attention.
 */
export type WorkstationSourceContribution = {
  providerId: string;
  contractVersion: string;
  provenance: string;
  stability: ShellSurfaceStability;
  getAccess: ExtensionAccessProbe;
  buildWorkstations: (input: {
    workspace: WorkspaceLike;
    english: boolean;
    signal?: AbortSignal;
  }) => Promise<ReadonlyArray<WorkstationDescriptor>>;
};

/**
 * Run-trajectory audit source (blueprint Phase 5, **concat**, experimental).
 * Projects an overlay's AgentRunCapsule / SARP receipts into read-only,
 * de-identified audit entries. Read-only, no control semantics (verdict is a
 * statement, never an action); no callbacks, no secrets/PII. Same §4.4
 * aggregation as attention/workstations. `experimental`.
 */
export type AgentRunAuditSourceContribution = {
  providerId: string;
  contractVersion: string;
  provenance: string;
  stability: ShellSurfaceStability;
  getAccess: ExtensionAccessProbe;
  buildRunAuditEntries: (input: {
    workspace: WorkspaceLike;
    english: boolean;
    signal?: AbortSignal;
  }) => Promise<ReadonlyArray<AgentRunAuditEntry>>;
};

export type ExtensionIndustryDemoReadoutPage = {
  title: string;
  description: string;
  eyebrow: string;
  bannerTitle: string;
  bannerDescription: string;
  ctaTitle: string;
  ctaDescription: string;
  ctaHref: string;
  ctaLabel: string;
  secondaryCtaLabel: string;
  surface: ReactNode;
};

export type BiReportP0ProcessProductionRow = {
  orgName: string;
  empName: string;
  inPanelCaseCount: number | null;
  processedUserCount: number | null;
  connectedUserCount: number | null;
  callOutTimes: number | null;
  connectedTimes: number | null;
  validCallMinutes: number | null;
};

export type BiReportP0ProcessSopRow = {
  orgName: string;
  empName: string;
  selfConnectRatePct: number | null;
  followupCompletionRatePct: number | null;
  callTargetPersonRatePct: number | null;
  totalCallMinutes: number | null;
  complaintCount: number | null;
  complaintResolutionRatePct: number | null;
};

/**
 * A bilingual display label for a stable audit code. `zh` / `en` are the
 * human-readable names shown on audit surfaces; the underlying code stays the
 * stored identifier and is never rewritten.
 */
export type AuditDisplayLabel = {
  zh: string;
  en: string;
};

/**
 * Display labels a Pack/Overlay contributes for the AuditLog codes it writes
 * (**merge** surface, display-only). Keys must equal the stored column value
 * exactly (`AuditLog.actionType`, `.targetType`, `.actor`, `.sourcePage`).
 * Labels never change what is stored, queried or authorized — they only let
 * audit surfaces render a readable name instead of the raw code. When no label
 * is registered, Core falls back to the raw code.
 */
export type AuditDisplayLabelContribution = {
  actionTypes?: Readonly<Record<string, AuditDisplayLabel>>;
  targetTypes?: Readonly<Record<string, AuditDisplayLabel>>;
  actors?: Readonly<Record<string, AuditDisplayLabel>>;
  sourcePages?: Readonly<Record<string, AuditDisplayLabel>>;
};

/** Merged, read-only view of every registered audit display label. */
export type RegisteredAuditDisplayLabels = {
  actionTypes: Readonly<Record<string, AuditDisplayLabel>>;
  targetTypes: Readonly<Record<string, AuditDisplayLabel>>;
  actors: Readonly<Record<string, AuditDisplayLabel>>;
  sourcePages: Readonly<Record<string, AuditDisplayLabel>>;
};
