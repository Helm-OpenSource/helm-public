import { randomBytes } from "node:crypto";
import { z } from "zod";
import { resolveTrustedPublicOrigin } from "@/lib/auth/trusted-public-origin";
import { isExternalMemberScopeKey } from "@/lib/auth/external-member-scope-key";
import { OPERATOR_CLI_CLIENT_TYPE } from "@/lib/member-mcp/client-types";
import { BUSINESS_ACTION_RESOURCE } from "./access-contract";
import { digestAiDeviceSecret } from "./device-contract";

// A business-action connection lets a member's own operator terminal call the
// workspace's business actions, reads and writes alike, one capability at a
// time. It is a separate resource from the AI-client resources: its own client
// type, stored phases, workspace policy, audience and credential family.
export { BUSINESS_ACTION_RESOURCE };

// Stored phases unknown to earlier binaries: after a code rollback they can
// neither approve nor issue anything for these rows.
export const ACTION_REQUESTED = "action_requested";
export const ACTION_APPROVED = "action_approved";

// An approval stays usable for this long; every pairing within it re-checks the
// member's password, and each credential lives at most a few hours.
export const BUSINESS_ACTION_APPROVAL_DAYS = 30;

// Input bounds, not product limits. One role may need several hundred
// capabilities, one scope each. At the ID ceiling 512 approved IDs serialise to
// 512 * 83 + 1 = 42,497 bytes of ASCII, inside the TEXT column (65,535) that
// stores them; the offered list lives in the workspace's LONGTEXT flags.
export const MAX_REQUESTED_CAPABILITIES = 512;
const MAX_OFFERED_CAPABILITIES = 1024;
const MAX_CAPABILITY_ID_LENGTH = 80;

// <segment>.<segment>[.<segment>...], lowercase words joined by single hyphens.
const SEGMENT = "[a-z]+(?:-[a-z]+)*";
const CAPABILITY_ID = new RegExp(`^${SEGMENT}(?:\\.${SEGMENT})+$`);
// Core compares capability IDs as exact strings and never expands one; an ID
// that reads as an expansion is refused rather than left to be misread.
const RESERVED_SEGMENTS = new Set(["all", "any"]);

export function isCapabilityId(value: string) {
  return value.length <= MAX_CAPABILITY_ID_LENGTH && CAPABILITY_ID.test(value)
    && !value.split(".").some((segment) => RESERVED_SEGMENTS.has(segment));
}

const capabilityIds = (max: number) => z.array(z.string().refine(isCapabilityId))
  .min(1)
  .max(max)
  .refine((ids) => new Set(ids).size === ids.length);

export const requestedCapabilitiesSchema = capabilityIds(MAX_REQUESTED_CAPABILITIES);
export const offeredBusinessActionCapabilitiesSchema = capabilityIds(MAX_OFFERED_CAPABILITIES);

// Legacy arrays belong to internal members. The external form binds a
// request to its member surface. Approval retains the same capabilities and
// surface, and the connection status determines when they can be used.
export const BUSINESS_ACTION_EXTERNAL_APPROVAL_SCHEMA = "helm.business-action-external-approval/v1";
const externalApprovalSchema = z.object({
  schema: z.literal(BUSINESS_ACTION_EXTERNAL_APPROVAL_SCHEMA),
  externalScope: z.string().refine(isExternalMemberScopeKey),
  capabilities: requestedCapabilitiesSchema,
}).strict();

export const businessActionRequestSchema = z.object({
  action: z.literal("request"),
  resourceType: z.literal(BUSINESS_ACTION_RESOURCE),
  clientType: z.literal(OPERATOR_CLI_CLIENT_TYPE),
  deviceLabel: z.string().min(2).max(80),
  scopeIds: requestedCapabilitiesSchema,
}).strict();

// The closed set of capabilities comes from the workspace policy; Core only
// checks the format. The policy is written by the deployment, never by members.
const policySchema = z.object({
  businessActionAccess: z.literal(true),
  businessActionCapabilities: offeredBusinessActionCapabilitiesSchema,
});

export type BusinessActionPolicy = { capabilities: readonly string[] };

export function readBusinessActionPolicy(raw: string | null | undefined): BusinessActionPolicy | null {
  try {
    const policy = policySchema.safeParse(JSON.parse(raw ?? "{}"));
    return policy.success ? { capabilities: policy.data.businessActionCapabilities } : null;
  } catch {
    return null;
  }
}

export function readStoredBusinessActionApproval(raw: string) {
  try {
    const stored: unknown = JSON.parse(raw);
    if (Array.isArray(stored)) {
      const internal = requestedCapabilitiesSchema.safeParse(stored);
      return internal.success ? { capabilities: internal.data, externalScope: null } : null;
    }
    const external = externalApprovalSchema.safeParse(stored);
    return external.success ? { capabilities: external.data.capabilities, externalScope: external.data.externalScope } : null;
  } catch {
    return null;
  }
}

export function readStoredBusinessActionScopes(raw: string) {
  return readStoredBusinessActionApproval(raw)?.capabilities ?? [];
}

// What a connection may do right now: approved for it and still offered by the
// workspace. A capability withdrawn from the policy stops working at once.
export function grantedBusinessCapabilities(stored: readonly string[], policy: BusinessActionPolicy) {
  return stored.filter((id) => policy.capabilities.includes(id));
}

// The audience is the business site itself, under a fixed path that can never
// equal the shared-read resource (whose path must be /mcp).
export const BUSINESS_ACTION_AUDIENCE_PATH = "/business-actions";
export const BUSINESS_ACTION_VERIFICATION_PATH = "/operator-device";

export function readBusinessActionAudience(raw: string | undefined): string | null {
  if (!raw || raw.length > 191) return null;
  try {
    const resource = new URL(raw);
    if (resource.href !== raw || resource.protocol !== "https:" || resource.username || resource.password ||
      resource.pathname !== BUSINESS_ACTION_AUDIENCE_PATH || resource.search || resource.hash) return null;
    return resource.href;
  } catch {
    return null;
  }
}

// Off unless both deployment switches are on and the audience is one canonical
// HTTPS URL. The member connection management surface sits behind
// HELM_MEMBER_MCP_ENABLED, so this channel cannot be on without it.
export function readBusinessActionConfig(env: Readonly<Record<string, string | undefined>> = process.env) {
  if (env.HELM_MEMBER_MCP_ENABLED !== "true" || env.HELM_BUSINESS_ACTION_ENABLED !== "true") return null;
  const audience = readBusinessActionAudience(env.HELM_BUSINESS_ACTION_RESOURCE);
  if (!audience) return null;
  const limits = readBusinessActionSessionLimits(env);
  if (!limits) return null;
  try {
    const issuer = resolveTrustedPublicOrigin(env);
    return { issuer, audience, verificationUri: `${issuer}${BUSINESS_ACTION_VERIFICATION_PATH}`, ...limits };
  } catch {
    return null;
  }
}

// Device credentials. Access 900 seconds. A device session ends at the
// earlier of its absolute limit, counted from when its pairing began, and its
// idle limit, counted from its last refresh (or its issue when never
// refreshed); then the member pairs again with their password. Defaults:
// 7 days absolute, 24 hours idle. A deployment may only shorten either: the
// absolute limit never exceeds 7 days, and the idle limit never drops below
// one access lifetime nor exceeds the absolute limit or 24 hours. Both are
// applied when a session is used, not only when it is issued, so shortening
// them takes effect at once for sessions already issued.
export const BUSINESS_ACTION_ACCESS_TTL = 900;
export const BUSINESS_ACTION_SESSION_TTL_DEFAULT = 7 * 86400;
export const BUSINESS_ACTION_IDLE_TTL_DEFAULT = 86400;
const SESSION_SECONDS = /^[1-9][0-9]{0,6}$/;

export type BusinessActionSessionLimits = { sessionSeconds: number; idleSeconds: number };

// Unset or empty means the default; an unset idle limit never exceeds a shorter
// configured session. A value that is set but malformed or out of range turns
// the channel off rather than falling back to a longer default.
export function readBusinessActionSessionLimits(
  env: Readonly<Record<string, string | undefined>> = process.env,
): BusinessActionSessionLimits | null {
  const read = (raw: string | undefined, fallback: number) =>
    raw === undefined || raw === "" ? fallback : SESSION_SECONDS.test(raw) ? Number(raw) : null;
  const sessionSeconds = read(env.HELM_BUSINESS_ACTION_SESSION_SECONDS, BUSINESS_ACTION_SESSION_TTL_DEFAULT);
  if (sessionSeconds === null) return null;
  const idleSeconds = read(env.HELM_BUSINESS_ACTION_IDLE_SECONDS, Math.min(sessionSeconds, BUSINESS_ACTION_IDLE_TTL_DEFAULT));
  if (idleSeconds === null) return null;
  if (sessionSeconds < BUSINESS_ACTION_ACCESS_TTL || sessionSeconds > BUSINESS_ACTION_SESSION_TTL_DEFAULT) return null;
  if (idleSeconds < BUSINESS_ACTION_ACCESS_TTL || idleSeconds > Math.min(sessionSeconds, BUSINESS_ACTION_IDLE_TTL_DEFAULT)) return null;
  return { sessionSeconds, idleSeconds };
}

type SessionTimes = { lastRefreshAt: Date | null; issuedAt: Date; expiresAt: Date };

// When a session last showed activity: its last refresh, else its issue.
export function businessSessionIdle(
  grant: Omit<SessionTimes, "expiresAt">, now: Date, limits: BusinessActionSessionLimits,
) {
  return now.getTime() - (grant.lastRefreshAt ?? grant.issuedAt).getTime() >= limits.idleSeconds * 1000;
}

// The absolute end under the current configuration: the expiry written at the
// claim, cut to the issue time plus today's absolute limit. The pairing began
// at most one pairing lifetime before the issue; its own time is not kept.
export function businessSessionAbsoluteEnd(grant: Pick<SessionTimes, "issuedAt" | "expiresAt">, limits: BusinessActionSessionLimits) {
  return new Date(Math.min(grant.expiresAt.getTime(), grant.issuedAt.getTime() + limits.sessionSeconds * 1000));
}

// When a session ends if nothing else happens: the earlier of its absolute
// end and its idle cut-off.
export function businessSessionEnd(grant: SessionTimes, limits: BusinessActionSessionLimits) {
  const idleEnd = (grant.lastRefreshAt ?? grant.issuedAt).getTime() + limits.idleSeconds * 1000;
  return new Date(Math.min(businessSessionAbsoluteEnd(grant, limits).getTime(), idleEnd));
}

// A credential family of its own: no shared-read, member or seat credential
// parses as one of these, and none of these parses as theirs.
const prefix = { poll: "hbp_", access: "hba_", refresh: "hbr_" } as const;
type SecretKind = keyof typeof prefix;
const secret = (kind: SecretKind) => z.string().regex(new RegExp(`^${prefix[kind]}[A-Za-z0-9_-]{43}$`));
const poll = z.object({ pollSecret: secret("poll") }).strict();
const refresh = z.object({ refreshToken: secret("refresh") }).strict();

export const businessActionDeviceSchemas = {
  pair: z.object({ clientType: z.literal(OPERATOR_CLI_CLIENT_TYPE), deviceLabel: z.string().min(2).max(80) }).strict(),
  claim: poll,
  cancel: poll,
  refresh,
  revoke: refresh,
  accessToken: secret("access"),
} as const;

export function mintBusinessActionSecret(kind: SecretKind) {
  const value = `${prefix[kind]}${randomBytes(32).toString("base64url")}`;
  return { value, digest: digestAiDeviceSecret(value) };
}
