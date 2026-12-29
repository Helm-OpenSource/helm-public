import "server-only";

import type { Membership, Prisma, Workspace } from "@prisma/client";
import { z } from "zod";

/**
 * lib/extensions/registry-contract.ts
 *
 * Core-side Pack registration contract + in-memory registry store.
 *
 * This module is **Core** (no `@/extensions/<tenant>/*` imports). It defines
 * the contribution shapes a Pack/Overlay registers, plus a process-singleton
 * store. `lib/extensions/registry.tsx` reads ONLY from this store; it no longer
 * imports any tenant code. Packs register their contributions at the
 * composition root (`instrumentation.ts`) via `registerPackContributions()`.
 *
 * Empty store ⇒ every `resolve*` degrades to empty/fallback — which also makes
 * the public mirror (no tenant packs) a no-op instead of needing a stub file.
 *
 * This is the seam that will become `@helm/pack-sdk` (Pack-SDK L1 contract).
 */

import type {
  BiReportBusinessSignalRecord,
  BiReportSignalRoutingConfig,
} from "@/lib/bi-report-skill/types";
import type { IndustryDemoPack } from "@/lib/demo/industry-fixtures/types";
import type { SignalCollectionJob } from "@/lib/signal-collection/types";
import { isCapabilityId, offeredBusinessActionCapabilitiesSchema } from "@/lib/ai-device/business-action-contract";
import { PUBLIC_PAGE_PREFIXES, WORKSPACE_PAGE_PREFIXES } from "@/lib/auth/workspace-route-guard";
import { isExternalMemberScopeKey } from "@/lib/auth/external-member-scope-key";
import { BUSINESS_CAPABILITY_LABELS } from "@/lib/member-mcp/capability-catalog";
import type { SeatDeviceAudienceOptionsContribution } from "@/lib/seat-device/contract";
import type { LoginWorkspaceLabels } from "@/lib/auth/workspace-choices";
import type { CustomerIntakeSource } from "@/features/opportunities/customer-intake";

import {
  registerExtensionApiRoutes,
  type ExtensionApiRoute,
} from "./api-route-registry";

// Re-export the route contract so Pack modules import everything pack-related
// from one entry point (the future @helm/pack-sdk surface).
export type { ExtensionApiRoute, ApiRouteMethod } from "./api-route-registry";

import type {
  AccountBindingContribution,
  AttentionSourceContribution,
  AuditDisplayLabel,
  AuditDisplayLabelContribution,
  RegisteredAuditDisplayLabels,
  BiBoardContribution,
  BiReportP0ProcessProductionRow,
  BiReportP0ProcessSopRow,
  ExtensionIndustryDemoReadoutPage,
  AgentRunAuditSourceContribution,
  MainlineProviderContribution,
  NorthstarKpiSourceContribution,
  OperationSuggestionSourceContribution,
  ReportsExtensionDescriptor,
  RoleHomeRoutingProviderContribution,
  SolutionExtensionCatalogEntry,
  WorkspaceNavExtensionDescriptor,
  WorkstationSourceContribution,
  ExtensionAccessProbe,
  ImportsTopSectionContribution,
} from "./registry-types";

// Re-export shared types so Pack modules can import everything they need from
// the registry contract (the future @helm/pack-sdk entry point).
export type * from "./registry-types";

/**
 * The BI-report P0 process service a Pack may contribute. When absent, the
 * Core `previewBiReportP0ProcessSignals` / `persistBiReportP0ProcessSignals`
 * throw a clear "no pack registered" error (callers are tenant-gated routes
 * that only run when the pack is enabled).
 */
export type BiReportP0ProcessPersistResult = {
  sourceRunId: string;
  generatedCount: number;
  persistedCount: number;
  signals: unknown[];
  signalCandidates: unknown;
  externalSignals: unknown;
  /** Persisted business-signal records (null = de-duplicated / skipped). */
  persistedSignals: ReadonlyArray<BiReportBusinessSignalRecord | null>;
};

export type BiReportP0ProcessService = {
  skillKey: string;
  resolvePushWorkspaceId: (input: {
    workspaceId?: string | null;
  }) => Promise<string>;
  preview: (input: {
    workspaceId: string;
    windowDate: string;
    productionRows: BiReportP0ProcessProductionRow[];
    sopRows?: BiReportP0ProcessSopRow[];
    signalRouting?: BiReportSignalRoutingConfig;
  }) => Promise<unknown>;
  persist: (input: {
    workspaceId: string;
    windowDate: string;
    sourceRunId?: string | null;
    productionRows: BiReportP0ProcessProductionRow[];
    sopRows?: BiReportP0ProcessSopRow[];
    signalRouting?: BiReportSignalRoutingConfig;
  }) => Promise<BiReportP0ProcessPersistResult>;
};

/** One industry demo readout contribution (industryKey → page builder). */
export type IndustryDemoReadoutContribution = {
  pack: IndustryDemoPack;
  buildReadoutPage: (input: {
    english: boolean;
  }) => ExtensionIndustryDemoReadoutPage;
};

/** Implementation-console-style panel access gate contribution. */
export type ImplementationConsoleContribution = {
  getAccess: ExtensionAccessProbe;
};

// ---------------------------------------------------------------------------
// Full registration payload — everything a Pack contributes in one object.
// All fields optional so a partial pack (or the empty public mirror) is valid.
// ---------------------------------------------------------------------------

export type PackContributions = {
  /** Optional display labels for a signed-in user's existing login choices (first provider wins). */
  loginWorkspaceLabels?: LoginWorkspaceLabels;
  catalog?: ReadonlyArray<SolutionExtensionCatalogEntry>;
  reportsExtensions?: ReadonlyArray<ReportsExtensionDescriptor>;
  workspaceNavExtensions?: ReadonlyArray<WorkspaceNavExtensionDescriptor>;
  /** Account-binding contribution gated by its own access probe. */
  accountBinding?: {
    getAccess: ExtensionAccessProbe;
    build: () => AccountBindingContribution;
  };
  /** Workspace-gated extension sections rendered above the shared CRM imports UI. */
  importsTopSections?: ReadonlyArray<ImportsTopSectionContribution>;
  /** Approvals BI-board contribution gated by its own access probe. */
  biBoard?: {
    getAccess: ExtensionAccessProbe;
    build: () => BiBoardContribution;
  };
  industryDemoReadouts?: ReadonlyArray<IndustryDemoReadoutContribution>;
  /**
   * Single-winner operating-mainline providers (blueprint Phase 2, experimental).
   * Registered contributions form the *candidate pool*; the runtime picks at
   * most one via the binding-is-authorization model (§4.3). With no valid
   * binding — the default — the Core default provider is used.
   */
  mainlineProviders?: ReadonlyArray<MainlineProviderContribution>;
  /**
   * Northstar-KPI sources (blueprint Phase 2, experimental, **concat**). Every
   * eligible source's KPIs are merged by `resolveShellNorthstarKpis`.
   */
  northstarKpiSources?: ReadonlyArray<NorthstarKpiSourceContribution>;
  /**
   * Attention sources (blueprint Phase 2, experimental, **concat**). Collected
   * concurrently and merged by `resolveShellAttention` under the §4.4 budget.
   */
  attentionSources?: ReadonlyArray<AttentionSourceContribution>;
  /**
   * Operation-suggestion sources (blueprint Phase 4, experimental, **concat**).
   * Agent-ready Change Packets for infrequent operations, merged by
   * `resolveShellOperationSuggestions`; packet handoff never grants execution.
   */
  operationSuggestionSources?: ReadonlyArray<OperationSuggestionSourceContribution>;
  /**
   * Single-winner role-home routing providers (blueprint Phase 3, experimental).
   * Candidate pool; the runtime picks one via the binding model (§4.3), else
   * the Core default routing.
   */
  roleHomeRoutingProviders?: ReadonlyArray<RoleHomeRoutingProviderContribution>;
  customerIntakeSources?: ReadonlyArray<CustomerIntakeSource>;
  /**
   * Workstation sources (blueprint Phase 3, experimental, **concat**). Merged by
   * `resolveShellWorkstations` under the §4.4 budget.
   */
  workstationSources?: ReadonlyArray<WorkstationSourceContribution>;
  /**
   * Run-trajectory audit sources (blueprint Phase 5, experimental, **concat**).
   * Read-only agent-run audit entries merged by `resolveShellRunTrajectoryAudit`.
   */
  agentRunAuditSources?: ReadonlyArray<AgentRunAuditSourceContribution>;
  biReportP0ProcessService?: BiReportP0ProcessService;
  implementationConsole?: ImplementationConsoleContribution;
  signalCollectionJobs?: () => ReadonlyArray<SignalCollectionJob>;
  /**
   * API routes the pack serves under `/api/extensions/<pack>/...`, dispatched by
   * the Core catch-all (repo-split 5B). Each route must declare authorization
   * metadata: either the Core permission evaluator wrapper or handler-owned
   * gate evidence. Patterns are relative to `/api/extensions/`.
   */
  apiRoutes?: ReadonlyArray<ExtensionApiRoute>;
  /**
   * Display-only labels for the AuditLog codes this pack writes (**merge**).
   * Keys are stored codes; on a key collision the first registered pack wins
   * so a later pack cannot silently rewrite another pack's vocabulary. Core
   * surfaces fall back to the raw code when no label exists.
   */
  auditDisplayLabels?: AuditDisplayLabelContribution;
  /** Display labels for business capabilities already offered to internal members by the workspace policy. */
  businessCapabilityLabels?: ReadonlyArray<BusinessCapabilityLabelContribution>;
  /**
   * Optional one-sentence descriptions, shown next to a capability name wherever Core displays that name. Display
   * text only: a description never offers a capability, supplies a missing name or grants access. If any entry is
   * invalid or describes a capability already described in that workspace, all descriptions in this contribution are
   * dropped with a fixed warning and the pack still registers. It is a separate field so that runtimes released
   * before it ignore it; a `description` inside a label entry would be refused there.
   */
  businessCapabilityDescriptions?: ReadonlyArray<BusinessCapabilityDescriptionContribution>;
  /**
   * External member surfaces (lib/auth/external-member-scope.ts, **first wins** per scope). Core's session resolvers
   * refuse a membership whose `accessScope` is set everywhere; the registered surface gets the session only by naming
   * the scope (`getSessionId({ externalMemberSurface })`) and authorizes every request itself. The landing path is
   * where Core sends such a member; the path prefixes bound the landing path and are not themselves an allowlist.
   * Note that `getCurrentUser()` / `requireCurrentUser()` still return an external member's user: an extension route
   * must not treat them as workspace authorization. An unregistered scope value is refused everywhere.
   */
  externalMemberSurfaces?: ReadonlyArray<ExternalMemberSurfaceContribution>;
  /**
   * Audience options for seat device approval (lib/seat-device/contract.ts). At most one pack may register them: a
   * second registration throws, like a route shape another pack already holds, since the approval page must never
   * draw its list from an undetermined source.
   */
  seatDeviceAudienceOptions?: SeatDeviceAudienceOptionsContribution;
};

/** One external member surface: the `accessScope` value, where the member lands, and the path prefixes they may use. */
export type ExternalMemberSurfaceContribution = {
  scope: string;
  landingPath: string;
  pathPrefixes: ReadonlyArray<string>;
  /** A closed list for the business-action credential family. Omission closes operator terminal access. */
  businessActionCapabilities?: ReadonlyArray<string>;
  /** A guarded capability offer. Older runtimes ignore this entire field. */
  guardedBusinessActionCredential?: ExternalBusinessCredentialContribution;
};

type ExternalBusinessCredentialContribution = {
  capabilities: ReadonlyArray<string>;
  /** Read-only eligibility in the credential transaction. */
  check: (
    tx: Prisma.TransactionClient,
    subject: Readonly<{ userId: string; workspaceId: string; membershipId: string }>,
  ) => Promise<boolean>;
};

export type BusinessCapabilityLabelMember = Readonly<
  Pick<Membership, "id" | "workspaceId" | "userId" | "role" | "status" | "accessScope">
>;

export type BusinessCapabilityLabelContribution = {
  /** Exact workspace IDs from trusted server composition. */
  workspaceIds: ReadonlyArray<string>;
  labels: ReadonlyArray<{ id: string; label: string }>;
  /** Optional per-member display check. It never grants access to a business action. */
  getAccess?: (member: BusinessCapabilityLabelMember, capabilityId: string) => boolean | Promise<boolean>;
};

export type BusinessCapabilityDescriptionContribution = {
  /** Exact workspace IDs from trusted server composition. */
  workspaceIds: ReadonlyArray<string>;
  descriptions: ReadonlyArray<{ id: string; description: string }>;
};

type RegisteredBusinessCapabilityLabel = {
  label: string;
  getAccess?: BusinessCapabilityLabelContribution["getAccess"];
};

const labelledWorkspaceIdsSchema = z.array(z.string().regex(/^[A-Za-z0-9_-]{1,191}$/u)).min(1);

const businessCapabilityLabelSchema = z.strictObject({
  workspaceIds: labelledWorkspaceIdsSchema,
  labels: z.array(z.strictObject({
    id: z.string().refine(isCapabilityId),
    label: z.string().min(1).max(80).refine((value) => value === value.trim() && !/\p{C}/u.test(value)),
  })).min(1),
  getAccess: z.custom<NonNullable<BusinessCapabilityLabelContribution["getAccess"]>>(
    (value) => typeof value === "function",
  ).optional(),
});

const businessCapabilityDescriptionSchema = z.strictObject({
  workspaceIds: labelledWorkspaceIdsSchema,
  descriptions: z.array(z.strictObject({
    id: z.string().refine(isCapabilityId),
    description: z.string().min(1).max(300).refine((value) => value === value.trim() && !/\p{C}/u.test(value)),
  })).min(1),
});

// ---------------------------------------------------------------------------
// Process-singleton store.
// ---------------------------------------------------------------------------

type MutableStore = {
  loginWorkspaceLabels?: LoginWorkspaceLabels;
  catalog: SolutionExtensionCatalogEntry[];
  reportsExtensions: ReportsExtensionDescriptor[];
  workspaceNavExtensions: WorkspaceNavExtensionDescriptor[];
  accountBindings: NonNullable<PackContributions["accountBinding"]>[];
  importsTopSections: ImportsTopSectionContribution[];
  biBoards: NonNullable<PackContributions["biBoard"]>[];
  industryDemoReadouts: IndustryDemoReadoutContribution[];
  mainlineProviders: MainlineProviderContribution[];
  northstarKpiSources: NorthstarKpiSourceContribution[];
  attentionSources: AttentionSourceContribution[];
  operationSuggestionSources: OperationSuggestionSourceContribution[];
  roleHomeRoutingProviders: RoleHomeRoutingProviderContribution[];
  customerIntakeSources: CustomerIntakeSource[];
  workstationSources: WorkstationSourceContribution[];
  agentRunAuditSources: AgentRunAuditSourceContribution[];
  biReportP0ProcessService: BiReportP0ProcessService | null;
  implementationConsole: ImplementationConsoleContribution | null;
  signalCollectionJobProviders: Array<() => ReadonlyArray<SignalCollectionJob>>;
  auditDisplayLabels: {
    actionTypes: Map<string, AuditDisplayLabel>;
    targetTypes: Map<string, AuditDisplayLabel>;
    actors: Map<string, AuditDisplayLabel>;
    sourcePages: Map<string, AuditDisplayLabel>;
  };
  externalMemberSurfaces: Map<string, ExternalMemberSurfaceContribution>;
  businessCapabilityLabels: Map<string, Map<string, RegisteredBusinessCapabilityLabel>>;
  businessCapabilityDescriptions: Map<string, Map<string, string>>;
  seatDeviceAudienceOptions: { packId: string; contribution: SeatDeviceAudienceOptionsContribution } | null;
  registeredPackIds: Set<string>;
};

function emptyStore(): MutableStore {
  return {
    catalog: [],
    reportsExtensions: [],
    workspaceNavExtensions: [],
    accountBindings: [],
    importsTopSections: [],
    biBoards: [],
    industryDemoReadouts: [],
    mainlineProviders: [],
    northstarKpiSources: [],
    attentionSources: [],
    operationSuggestionSources: [],
    roleHomeRoutingProviders: [],
    customerIntakeSources: [],
    workstationSources: [],
    agentRunAuditSources: [],
    biReportP0ProcessService: null,
    implementationConsole: null,
    signalCollectionJobProviders: [],
    auditDisplayLabels: {
      actionTypes: new Map(),
      targetTypes: new Map(),
      actors: new Map(),
      sourcePages: new Map(),
    },
    externalMemberSurfaces: new Map(),
    businessCapabilityLabels: new Map(),
    businessCapabilityDescriptions: new Map(),
    seatDeviceAudienceOptions: null,
    registeredPackIds: new Set(),
  };
}

// Survive HMR / multiple module evaluations via globalThis.
const STORE_KEY = "__helm_pack_registry_store__";
function store(): MutableStore {
  const g = globalThis as unknown as Record<string, MutableStore | undefined>;
  const current = (g[STORE_KEY] ??= emptyStore());
  // A retained store may predate the label registry. Preserve its other contributions.
  current.businessCapabilityLabels ??= new Map();
  current.businessCapabilityDescriptions ??= new Map();
  return current;
}

/**
 * Register a Pack's contributions. Idempotent per `packId` (re-registering the
 * same id is a no-op, so HMR / double instrumentation does not duplicate tabs).
 */
export function registerPackContributions(
  packId: string,
  contributions: PackContributions,
): void {
  const s = store();
  if (s.registeredPackIds.has(packId)) return;
  const businessLabels = contributions.businessCapabilityLabels === undefined ? null
    : resolveBusinessCapabilityLabelRegistration(contributions.businessCapabilityLabels, s.businessCapabilityLabels);
  const businessDescriptions = contributions.businessCapabilityDescriptions === undefined ? null
    : resolveBusinessCapabilityDescriptionRegistration(contributions.businessCapabilityDescriptions, s.businessCapabilityDescriptions);
  // A second registration of audience options is refused before this pack stores anything. The first is stored
  // right away, before any other contribution can throw (an API route, say): a pack that declares audience options
  // must never end up registered without them, which approval would read as "no extension".
  if (contributions.seatDeviceAudienceOptions) {
    if (s.seatDeviceAudienceOptions) {
      throw new Error(
        `Pack "${packId}" registers seat device audience options already registered by pack "${s.seatDeviceAudienceOptions.packId}"`,
      );
    }
    s.seatDeviceAudienceOptions = { packId, contribution: contributions.seatDeviceAudienceOptions };
  }
  s.registeredPackIds.add(packId);
  if (contributions.loginWorkspaceLabels) {
    if (s.loginWorkspaceLabels) console.warn("login_workspace_labels_duplicate_provider");
    else s.loginWorkspaceLabels = contributions.loginWorkspaceLabels;
  }

  if (contributions.catalog) s.catalog.push(...contributions.catalog);
  if (contributions.reportsExtensions)
    s.reportsExtensions.push(...contributions.reportsExtensions);
  if (contributions.workspaceNavExtensions)
    s.workspaceNavExtensions.push(...contributions.workspaceNavExtensions);
  if (contributions.accountBinding)
    s.accountBindings.push(contributions.accountBinding);
  if (contributions.importsTopSections)
    s.importsTopSections.push(...contributions.importsTopSections);
  if (contributions.biBoard) s.biBoards.push(contributions.biBoard);
  if (contributions.industryDemoReadouts)
    s.industryDemoReadouts.push(...contributions.industryDemoReadouts);
  if (contributions.mainlineProviders)
    s.mainlineProviders.push(...contributions.mainlineProviders);
  if (contributions.northstarKpiSources)
    s.northstarKpiSources.push(...contributions.northstarKpiSources);
  if (contributions.attentionSources)
    s.attentionSources.push(...contributions.attentionSources);
  if (contributions.operationSuggestionSources)
    s.operationSuggestionSources.push(...contributions.operationSuggestionSources);
  if (contributions.roleHomeRoutingProviders)
    s.roleHomeRoutingProviders.push(...contributions.roleHomeRoutingProviders);
  if (contributions.customerIntakeSources)
    s.customerIntakeSources.push(...contributions.customerIntakeSources);
  if (contributions.workstationSources)
    s.workstationSources.push(...contributions.workstationSources);
  if (contributions.agentRunAuditSources)
    s.agentRunAuditSources.push(...contributions.agentRunAuditSources);
  if (contributions.biReportP0ProcessService)
    s.biReportP0ProcessService = contributions.biReportP0ProcessService;
  if (contributions.implementationConsole)
    s.implementationConsole = contributions.implementationConsole;
  if (contributions.signalCollectionJobs)
    s.signalCollectionJobProviders.push(contributions.signalCollectionJobs);
  if (contributions.apiRoutes && contributions.apiRoutes.length > 0)
    registerExtensionApiRoutes(packId, contributions.apiRoutes);
  if (contributions.auditDisplayLabels)
    mergeAuditDisplayLabels(s.auditDisplayLabels, contributions.auditDisplayLabels);
  if (contributions.externalMemberSurfaces)
    for (const surface of contributions.externalMemberSurfaces) {
      const usable = normalizeExternalMemberSurface(surface);
      // First registration wins; a malformed surface is ignored, so its scope stays refused everywhere.
      if (usable && !s.externalMemberSurfaces.has(usable.scope)) s.externalMemberSurfaces.set(usable.scope, usable);
    }
  if (businessLabels) s.businessCapabilityLabels = businessLabels;
  if (businessDescriptions) s.businessCapabilityDescriptions = businessDescriptions;
}

/** Returns null when the whole contribution must be dropped: optional text must not cost a pack its other contributions. */
function resolveBusinessCapabilityDescriptionRegistration(
  contribution: unknown,
  current: MutableStore["businessCapabilityDescriptions"],
) {
  const ignored = () => {
    console.warn("business_capability_descriptions_ignored");
    return null;
  };
  const parsed = z.array(businessCapabilityDescriptionSchema).safeParse(contribution);
  if (!parsed.success) return ignored();
  const registered = new Map(current);
  for (const { workspaceIds, descriptions } of parsed.data) {
    for (const workspaceId of workspaceIds) {
      const workspaceDescriptions = new Map(registered.get(workspaceId));
      for (const { id, description } of descriptions) {
        if (workspaceDescriptions.has(id)) return ignored();
        workspaceDescriptions.set(id, description);
      }
      registered.set(workspaceId, workspaceDescriptions);
    }
  }
  return registered;
}

function resolveBusinessCapabilityLabelRegistration(
  contribution: unknown,
  current: MutableStore["businessCapabilityLabels"],
) {
  const parsed = z.array(businessCapabilityLabelSchema).safeParse(contribution);
  if (!parsed.success) throw new Error("Invalid business capability label contribution");
  const registered = new Map(current);
  for (const { workspaceIds, labels, getAccess } of parsed.data) {
    for (const workspaceId of workspaceIds) {
      const workspaceLabels = new Map(registered.get(workspaceId));
      for (const { id, label } of labels) {
        if (Object.hasOwn(BUSINESS_CAPABILITY_LABELS, id) || workspaceLabels.has(id)) {
          throw new Error("Conflicting business capability label contribution");
        }
        workspaceLabels.set(id, { label, getAccess });
      }
      registered.set(workspaceId, workspaceLabels);
    }
  }
  return registered;
}

/** Read only for a capability already offered in this member's authenticated workspace. */
export async function readRegisteredBusinessCapabilityLabel(
  member: BusinessCapabilityLabelMember,
  workspace: Readonly<Pick<Workspace, "id" | "status">>,
  capabilityId: string,
) {
  return (await readRegisteredBusinessCapabilityDisplay(member, workspace, capabilityId)).label;
}

/** The registered name and description, both subject to the same viewer checks. A description may exist without a name. */
export async function readRegisteredBusinessCapabilityDisplay(
  member: BusinessCapabilityLabelMember,
  workspace: Readonly<Pick<Workspace, "id" | "status">>,
  capabilityId: string,
): Promise<{ label?: string; description?: string }> {
  if (member.status !== "ACTIVE" || (member.accessScope !== null && member.accessScope !== "")
    || workspace.status !== "ACTIVE" || workspace.id !== member.workspaceId) return {};
  const entry = store().businessCapabilityLabels.get(workspace.id)?.get(capabilityId);
  const description = store().businessCapabilityDescriptions.get(workspace.id)?.get(capabilityId);
  const { id, workspaceId, userId, role, status, accessScope } = member;
  try {
    if (entry?.getAccess && await entry.getAccess({ id, workspaceId, userId, role, status, accessScope }, capabilityId) !== true) {
      return {};
    }
    return { ...(entry && { label: entry.label }), ...(description !== undefined && { description }) };
  } catch {
    return {};
  }
}

const SURFACE_PATH = /^\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/;
/**
 * First path segments an extension surface may not claim: Core's own sign-in, setup and shell pages (an external
 * member landing there would be sent straight back). An API prefix must sit at least two segments under /api.
 */
const RESERVED_SURFACE_SEGMENTS = new Set([
  "", "_next", "activate-member", "admin", "assets", "caio", "dashboard", "getting-started", "health", "invite-pending", "login", "personal-signup", "portal", "settings", "setup", "trial",
  // Every Core workspace and public page prefix the route guard knows (review P3: a landing under a Core page would loop).
  ...[...WORKSPACE_PAGE_PREFIXES, ...PUBLIC_PAGE_PREFIXES].map((prefix) => prefix.split("/")[1] ?? ""),
]);
/** Test helper: whether a first path segment is reserved for Core. */
export function __isReservedSurfaceSegmentForTest(segment: string): boolean {
  return RESERVED_SURFACE_SEGMENTS.has(segment);
}
function isSurfacePath(path: unknown): path is string {
  if (typeof path !== "string" || !SURFACE_PATH.test(path)) return false;
  const segments = path.split("/").slice(1);
  if (segments.some((s) => s === "." || s === "..")) return false;
  if (segments.length < 2 || RESERVED_SURFACE_SEGMENTS.has(segments[0])) return false;
  return segments[0] !== "api" || segments.length >= 3;
}

const guardedBusinessCredentialSchema = z.object({
  capabilities: offeredBusinessActionCapabilitiesSchema,
  check: z.custom<ExternalBusinessCredentialContribution["check"]>(value => typeof value === "function"),
}).strict();

/** A scope key, absolute path prefixes without a trailing slash, and a landing path inside one of them; null otherwise. */
function normalizeExternalMemberSurface(value: unknown): ExternalMemberSurfaceContribution | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (!isExternalMemberScopeKey(v.scope)) return null;
  if (!Array.isArray(v.pathPrefixes) || v.pathPrefixes.length < 1 || v.pathPrefixes.length > 16) return null;
  if (!v.pathPrefixes.every(isSurfacePath)) return null;
  const prefixes = v.pathPrefixes as string[];
  if (!isSurfacePath(v.landingPath) || v.landingPath.split("/")[1] === "api") return null;
  const landing = v.landingPath;
  if (!prefixes.some((p) => landing === p || landing.startsWith(p + "/"))) return null;
  const paths = {
    scope: v.scope, landingPath: landing, pathPrefixes: Object.freeze([...prefixes]),
  };
  // A malformed opt-in closes this credential family without changing the browser surface.
  if (v.guardedBusinessActionCredential !== undefined) {
    const guarded = guardedBusinessCredentialSchema.safeParse(v.guardedBusinessActionCredential);
    if (!guarded.success || v.businessActionCapabilities !== undefined) return Object.freeze(paths);
    const capabilities = Object.freeze(guarded.data.capabilities);
    return Object.freeze({
      ...paths, businessActionCapabilities: capabilities,
      guardedBusinessActionCredential: Object.freeze({ capabilities, check: guarded.data.check }),
    });
  }
  const capabilities = offeredBusinessActionCapabilitiesSchema.safeParse(v.businessActionCapabilities);
  return Object.freeze({ ...paths, ...(capabilities.success ? { businessActionCapabilities: Object.freeze(capabilities.data) } : {}) });
}

const AUDIT_DISPLAY_LABEL_KINDS = [
  "actionTypes",
  "targetTypes",
  "actors",
  "sourcePages",
] as const;

function isUsableAuditDisplayLabel(value: unknown): value is AuditDisplayLabel {
  if (!value || typeof value !== "object") return false;
  const label = value as Record<string, unknown>;
  return (
    typeof label.zh === "string" &&
    label.zh.trim().length > 0 &&
    typeof label.en === "string" &&
    label.en.trim().length > 0
  );
}

function mergeAuditDisplayLabels(
  target: MutableStore["auditDisplayLabels"],
  contribution: AuditDisplayLabelContribution,
): void {
  for (const kind of AUDIT_DISPLAY_LABEL_KINDS) {
    const entries = contribution[kind];
    if (!entries) continue;
    for (const [rawCode, label] of Object.entries(entries)) {
      const code = rawCode.trim();
      // First registration wins; malformed labels are ignored so a bad entry
      // degrades to the raw code instead of rendering an empty label.
      if (!code || target[kind].has(code) || !isUsableAuditDisplayLabel(label)) {
        continue;
      }
      target[kind].set(code, { zh: label.zh.trim(), en: label.en.trim() });
    }
  }
}

/** Test/diagnostic helper: clear the registry (not used in production paths). */
export function __resetPackRegistryForTest(): void {
  const g = globalThis as unknown as Record<string, MutableStore | undefined>;
  g[STORE_KEY] = emptyStore();
}

// Read-side accessors used by registry.tsx -----------------------------------

export function getRegisteredCatalog(): ReadonlyArray<SolutionExtensionCatalogEntry> {
  return store().catalog;
}
export function getRegisteredReportsExtensions(): ReadonlyArray<ReportsExtensionDescriptor> {
  return store().reportsExtensions;
}
export function getRegisteredWorkspaceNavExtensions(): ReadonlyArray<WorkspaceNavExtensionDescriptor> {
  return store().workspaceNavExtensions;
}
export function getRegisteredAccountBindings(): ReadonlyArray<
  NonNullable<PackContributions["accountBinding"]>
> {
  return store().accountBindings;
}
export function getRegisteredImportsTopSections(): ReadonlyArray<ImportsTopSectionContribution> {
  return store().importsTopSections;
}
export function getRegisteredBiBoards(): ReadonlyArray<
  NonNullable<PackContributions["biBoard"]>
> {
  return store().biBoards;
}
export function getRegisteredIndustryDemoReadouts(): ReadonlyArray<IndustryDemoReadoutContribution> {
  return store().industryDemoReadouts;
}
export function getRegisteredMainlineProviders(): ReadonlyArray<MainlineProviderContribution> {
  return store().mainlineProviders;
}
export function getRegisteredNorthstarKpiSources(): ReadonlyArray<NorthstarKpiSourceContribution> {
  return store().northstarKpiSources;
}
export function getRegisteredAttentionSources(): ReadonlyArray<AttentionSourceContribution> {
  return store().attentionSources;
}
export function getRegisteredOperationSuggestionSources(): ReadonlyArray<OperationSuggestionSourceContribution> {
  return store().operationSuggestionSources;
}
export function getRegisteredRoleHomeRoutingProviders(): ReadonlyArray<RoleHomeRoutingProviderContribution> {
  return store().roleHomeRoutingProviders;
}
export function getRegisteredCustomerIntakeSources(): ReadonlyArray<CustomerIntakeSource> {
  return store().customerIntakeSources;
}
export function getRegisteredWorkstationSources(): ReadonlyArray<WorkstationSourceContribution> {
  return store().workstationSources;
}
export function getRegisteredAgentRunAuditSources(): ReadonlyArray<AgentRunAuditSourceContribution> {
  return store().agentRunAuditSources;
}
export function getRegisteredBiReportP0ProcessService(): BiReportP0ProcessService | null {
  return store().biReportP0ProcessService;
}
export function getRegisteredImplementationConsole(): ImplementationConsoleContribution | null {
  return store().implementationConsole;
}
export function getRegisteredSignalCollectionJobProviders(): ReadonlyArray<
  () => ReadonlyArray<SignalCollectionJob>
> {
  return store().signalCollectionJobProviders;
}
/** Merged audit display labels (plain objects, safe to pass to a client). */
export function getRegisteredExternalMemberSurface(scope: string): ExternalMemberSurfaceContribution | null {
  return store().externalMemberSurfaces.get(scope) ?? null;
}
export function getRegisteredSeatDeviceAudienceOptions(): SeatDeviceAudienceOptionsContribution | null {
  return store().seatDeviceAudienceOptions?.contribution ?? null;
}

export function getLoginWorkspaceLabels() {
  return store().loginWorkspaceLabels;
}
export function getRegisteredAuditDisplayLabels(): RegisteredAuditDisplayLabels {
  const labels = store().auditDisplayLabels;
  return {
    actionTypes: Object.fromEntries(labels.actionTypes),
    targetTypes: Object.fromEntries(labels.targetTypes),
    actors: Object.fromEntries(labels.actors),
    sourcePages: Object.fromEntries(labels.sourcePages),
  };
}
