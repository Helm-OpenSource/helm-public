import { z } from "zod";
import { MEMBER_MCP_CLIENT_TYPES } from "@/lib/member-mcp/client-types";

export const MEMBER_COLLABORATION_RESOURCE = "member_collaboration";
export const SHARED_BUSINESS_READ_RESOURCE = "shared_business_read";
// Defined here, with the other resource types, so client components can use it.
export const BUSINESS_ACTION_RESOURCE = "business_action";
export const CALL_QC_READOUT_SCOPE = "ops.call-qc.readout";
export const SEAT_ROSTER_DIRECTORY_SCOPE = "cases.seat-roster.directory";
export const OUTSOURCE_AGENCY_LIST_SCOPE = "cases.outsource-agency.list";
export const DISPATCH_HEALTH_SCOPE = "ops.dispatch-health.read";
// Issuable to any workspace that turns shared read access on.
export const SHARED_BUSINESS_SCOPES = [
  "identity.read",
  "principal.read",
  "ops.followup.read",
  "management.report.read",
  "ops.lines.read",
] as const;
// Issuable only while the workspace policy lists them (sharedBusinessAiPolicyScopes).
// Taking a scope off that list stops it at the next request, approval, claim,
// refresh and introspection: the effective set is "approved AND currently offered".
export const POLICY_SHARED_SCOPES = [
  "diag.production.read",
  "tenant.analytics.read",
  "ops.alerts.read",
  "cases.material.list",
  "seat.call-note.list",
  CALL_QC_READOUT_SCOPE,
  "imports.template.read",
  "cases.legal-files-online.read",
  SEAT_ROSTER_DIRECTORY_SCOPE,
  OUTSOURCE_AGENCY_LIST_SCOPE,
  "management.funnel.read",
  "ops.dispatch-coverage.read",
  "ops.dispatch-why.read",
  "ops.dispatch-plans.read",
  "ops.dispatch-queue.read",
  DISPATCH_HEALTH_SCOPE,
] as const;
export const ALL_SHARED_SCOPES = [...SHARED_BUSINESS_SCOPES, ...POLICY_SHARED_SCOPES] as const;
export type SharedScope = (typeof ALL_SHARED_SCOPES)[number];
// Binding a connection that carries any of these always needs the login
// password, whatever a later no-password confirmation path allows.
export const PASSWORD_REQUIRED_SHARED_SCOPES: readonly SharedScope[] = ["diag.production.read"];

export function sharedScopesRequirePassword(scopes: readonly string[]) {
  return scopes.some((scope) => (PASSWORD_REQUIRED_SHARED_SCOPES as readonly string[]).includes(scope));
}

// These stored phases are intentionally unknown to pre-resource binaries.
// A code rollback cannot approve or mint a legacy token for an unpaired request.
export const SHARED_REQUESTED = "shared_requested";
export const SHARED_APPROVED = "shared_approved";
export const SHARED_ACTIVE = "shared_active";

export function sharedApprovalInMembership(decidedAt: Date | null, joinedAt: Date) {
  return decidedAt !== null && decidedAt >= joinedAt;
}

export const sharedScopesSchema = z.array(z.enum(ALL_SHARED_SCOPES))
  .min(1)
  .max(ALL_SHARED_SCOPES.length)
  .refine((scopes) => new Set(scopes).size === scopes.length);

const requestFields = {
  action: z.literal("request"),
  clientType: z.enum(MEMBER_MCP_CLIENT_TYPES),
  deviceLabel: z.string().min(2).max(80),
};

export const aiAccessRequestSchema = z.union([
  z.object({
    ...requestFields,
    resourceType: z.literal(MEMBER_COLLABORATION_RESOURCE).default(MEMBER_COLLABORATION_RESOURCE),
    includeWrite: z.boolean().optional(),
    includeTasks: z.boolean().optional(),
  }).strict(),
  z.object({
    ...requestFields,
    resourceType: z.literal(SHARED_BUSINESS_READ_RESOURCE),
    scopeIds: sharedScopesSchema,
  }).strict(),
]);

const destinationPolicySchema = z.object({
  sharedBusinessAiAccess: z.literal(true),
  sharedBusinessAiCredentialNotAfter: z.iso.datetime().optional(),
  sharedBusinessAiDestinationPolicies: z.partialRecord(
    z.enum(MEMBER_MCP_CLIENT_TYPES),
    z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/),
  ),
  // An unknown or repeated entry makes the whole policy unreadable, which turns shared access off.
  sharedBusinessAiPolicyScopes: z.array(z.enum(POLICY_SHARED_SCOPES))
    .max(POLICY_SHARED_SCOPES.length)
    .refine((scopes) => new Set(scopes).size === scopes.length)
    .optional(),
});

export function readSharedBusinessAccessPolicy(raw: string | null | undefined) {
  try {
    const policy = destinationPolicySchema.safeParse(JSON.parse(raw ?? "{}"));
    if (!policy.success) return null;
    const cutoff = policy.data.sharedBusinessAiCredentialNotAfter;
    const opened = policy.data.sharedBusinessAiPolicyScopes ?? [];
    return {
      destinations: policy.data.sharedBusinessAiDestinationPolicies,
      notAfter: cutoff ? new Date(cutoff) : null,
      offeredScopes: ALL_SHARED_SCOPES.filter((scope) =>
        (SHARED_BUSINESS_SCOPES as readonly string[]).includes(scope) || (opened as readonly string[]).includes(scope)),
    };
  } catch {
    return null;
  }
}

export function readSharedBusinessDestinationPolicies(raw: string | null | undefined) {
  return readSharedBusinessAccessPolicy(raw)?.destinations ?? {};
}

// Scopes an applicant may ask for and a token may carry right now; none while the policy is unreadable.
export function readOfferedSharedScopes(raw: string | null | undefined): readonly SharedScope[] {
  return readSharedBusinessAccessPolicy(raw)?.offeredScopes ?? [];
}

export function effectiveSharedScopes(approved: readonly string[], offered: readonly string[]) {
  return approved.filter((scope) => offered.includes(scope));
}

export function sharedScopeRequiresSupervisor(scope: string) {
  return scope === CALL_QC_READOUT_SCOPE || scope === SEAT_ROSTER_DIRECTORY_SCOPE || scope === OUTSOURCE_AGENCY_LIST_SCOPE
    || scope === DISPATCH_HEALTH_SCOPE;
}

export function sharedScopeAllowedForRole(scope: string, role: string | null) {
  return !sharedScopeRequiresSupervisor(scope) || role === "OWNER" || role === "ADMIN";
}

export function readStoredSharedBusinessScopes(raw: string) {
  try {
    const scopes = sharedScopesSchema.safeParse(JSON.parse(raw));
    return scopes.success ? scopes.data : [];
  } catch {
    return [];
  }
}
