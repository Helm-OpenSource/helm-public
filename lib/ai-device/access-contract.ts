import { z } from "zod";
import { MEMBER_MCP_CLIENT_TYPES } from "@/lib/member-mcp/client-types";

export const MEMBER_COLLABORATION_RESOURCE = "member_collaboration";
export const SHARED_BUSINESS_READ_RESOURCE = "shared_business_read";
// Defined here, with the other resource types, so client components can use it.
export const BUSINESS_ACTION_RESOURCE = "business_action";
// Every scope here must be a read registered by the shared gateway; a token
// carrying a scope the gateway does not recognize is refused as a whole.
export const SHARED_BUSINESS_SCOPES = [
  "identity.read",
  "principal.read",
  "ops.followup.read",
  "management.report.read",
  "ops.lines.read",
  "cases.assigned-counts.read",
  "finance.wallet-summary.read",
  "bd.my-opportunities.read",
  "seat.dial-status.read",
  "management.funnel.read",
] as const;

// These stored phases are intentionally unknown to pre-resource binaries.
// A code rollback cannot approve or mint a legacy token for an unpaired request.
export const SHARED_REQUESTED = "shared_requested";
export const SHARED_APPROVED = "shared_approved";
export const SHARED_ACTIVE = "shared_active";

export function sharedApprovalInMembership(decidedAt: Date | null, joinedAt: Date) {
  return decidedAt !== null && decidedAt >= joinedAt;
}

export const sharedScopesSchema = z.array(z.enum(SHARED_BUSINESS_SCOPES))
  .min(1)
  .max(SHARED_BUSINESS_SCOPES.length)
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
});

export function readSharedBusinessAccessPolicy(raw: string | null | undefined) {
  try {
    const policy = destinationPolicySchema.safeParse(JSON.parse(raw ?? "{}"));
    if (!policy.success) return null;
    const cutoff = policy.data.sharedBusinessAiCredentialNotAfter;
    return {
      destinations: policy.data.sharedBusinessAiDestinationPolicies,
      notAfter: cutoff ? new Date(cutoff) : null,
    };
  } catch {
    return null;
  }
}

export function readSharedBusinessDestinationPolicies(raw: string | null | undefined) {
  return readSharedBusinessAccessPolicy(raw)?.destinations ?? {};
}

export function readStoredSharedBusinessScopes(raw: string) {
  try {
    const scopes = sharedScopesSchema.safeParse(JSON.parse(raw));
    return scopes.success ? scopes.data : [];
  } catch {
    return [];
  }
}
