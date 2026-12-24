import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { resolveTrustedPublicOrigin } from "@/lib/auth/trusted-public-origin";
import { MEMBER_MCP_CLIENT_TYPES } from "@/lib/member-mcp/client-types";

export const AI_DEVICE_VERIFICATION_PATH = "/ai-device";
export const AI_DEVICE_PAIR_TTL = 600;
export const AI_DEVICE_POLL_INTERVAL = 5;
export const AI_DEVICE_ACCESS_TTL = 900;
export const AI_DEVICE_ABSOLUTE_TTL = 30 * 86400;
export const AI_DEVICE_MAX_ACTIVE_PER_MEMBER = 3;

// Where a terminal keeps its refresh credential, declared when it pairs. On
// Linux (a plain file, or the desktop Secret Service when the deployment opts
// in) Core caps that grant's absolute lifetime at 24 hours from pairing;
// refreshes never extend it. The value is Core's own, never taken from the request.
export const AI_DEVICE_STORAGE_CLASSES = ["linux-file", "linux-secret-service"] as const;
export type AiDeviceStorageClass = (typeof AI_DEVICE_STORAGE_CLASSES)[number];
export const AI_DEVICE_LINUX_FILE_TTL = 24 * 3600;

// The latest absolute end a grant may have for its declared storage, in epoch
// milliseconds. Unbounded only when nothing was declared: a stored value this
// code does not know is still a declaration and gets the 24-hour cap.
const isStorageClass = (value: string | null): value is AiDeviceStorageClass =>
  (AI_DEVICE_STORAGE_CLASSES as readonly (string | null)[]).includes(value);

export function storageClassNotAfter(storageClass: string | null, pairedAt: Date) {
  return storageClass === null ? Number.POSITIVE_INFINITY : pairedAt.getTime() + AI_DEVICE_LINUX_FILE_TTL * 1000;
}

// Separate opaque credential families; none is accepted by D1 or member MCP.
const prefix = { poll: "hap_", access: "haa_", refresh: "har_" } as const;
type Kind = keyof typeof prefix;
const secret = (kind: Kind) => z.string().regex(new RegExp(`^${prefix[kind]}[A-Za-z0-9_-]{43}$`));
const poll = z.object({ pollSecret: secret("poll") }).strict();
const refresh = z.object({ refreshToken: secret("refresh") }).strict();

export const aiDeviceSchemas = {
  pair: z.object({
    clientType: z.enum(MEMBER_MCP_CLIENT_TYPES),
    deviceLabel: z.string().min(2).max(80),
    storageClass: z.enum(AI_DEVICE_STORAGE_CLASSES).optional(),
  }).strict(),
  claim: poll,
  cancel: poll,
  refresh,
  revoke: refresh,
  introspect: z.object({ token: secret("access") }).strict(),
} as const;

export function digestAiDeviceSecret(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function mintAiDeviceSecret(kind: Kind) {
  const value = `${prefix[kind]}${randomBytes(32).toString("base64url")}`;
  return { value, digest: digestAiDeviceSecret(value) };
}

export function readAiDeviceIntrospectionCredential(env: Readonly<Record<string, string | undefined>> = process.env) {
  const value = env.HELM_SHARED_AI_INTROSPECTION_SECRET;
  return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
}

export type AiDeviceIdentity = {
  subjectId: string;
  membershipId: string;
  workspaceId: string;
  connectionId: string;
  audience: string;
  scopes: readonly string[];
  destinationPolicyRef: string;
};

// Returned only to a terminal that declared its storage: the grant's absolute
// end, so it can check Core applied the cap before keeping the credential.
export type AiDeviceStorageAnswer = { storageClass?: AiDeviceStorageClass; refreshExpiresAt?: string };

export type AiDeviceGrantAnswer = {
  status: "claimed";
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  identity: AiDeviceIdentity;
} & AiDeviceStorageAnswer;

export function storageAnswer(storageClass: string | null, expiresAt: Date): AiDeviceStorageAnswer {
  return isStorageClass(storageClass) ? { storageClass, refreshExpiresAt: expiresAt.toISOString() } : {};
}

export function readAiDeviceConfig(env: Readonly<Record<string, string | undefined>> = process.env) {
  if (env.HELM_MEMBER_MCP_ENABLED !== "true" || env.HELM_SHARED_AI_DEVICE_ENABLED !== "true") return null;
  try {
    const issuer = resolveTrustedPublicOrigin(env);
    const raw = env.HELM_SHARED_AI_DEVICE_RESOURCE;
    if (!raw || raw.length > 191) return null;
    const resource = new URL(raw);
    if (resource.href !== raw || resource.protocol !== "https:" || resource.username || resource.password ||
      resource.pathname !== "/mcp" || resource.search || resource.hash) return null;
    return { issuer, audience: resource.href, verificationUri: `${issuer}${AI_DEVICE_VERIFICATION_PATH}` };
  } catch {
    return null;
  }
}
