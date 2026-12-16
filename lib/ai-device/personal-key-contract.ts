import { randomBytes } from "node:crypto";
import { z } from "zod";
import { SHARED_BUSINESS_READ_RESOURCE, SHARED_BUSINESS_SCOPES } from "./access-contract";
import { digestAiDeviceSecret, readAiDeviceConfig } from "./device-contract";

// A personal access key is the member's own long-lived credential for a
// machine that cannot pair interactively. It is generated on the website only,
// shown once, and stored as a digest. It never reaches the gateway: the holder
// exchanges it with Core for a short shared-read access credential, which the
// gateway introspects like any other. Its prefix is a credential family of its
// own, so no access, refresh, member, seat or business credential parses as a
// key and a key parses as none of them.
export const PERSONAL_KEY_PREFIX = "hpk_";

export const PERSONAL_KEY_DEFAULT_TTL_DAYS = 30;
export const PERSONAL_KEY_MAX_TTL_DAYS = 90;
export const PERSONAL_KEY_MAX_ACTIVE_PER_MEMBER = 2;
export const PERSONAL_KEY_ACCESS_TTL = 900;
// Live exchanged credentials per key. Each lasts 900 seconds. A full key
// evicts its oldest live credential on the next exchange, so every new process
// still gets one while no more than four stay usable at once.
export const PERSONAL_KEY_MAX_LIVE_TOKENS = 4;
// Exchange budget over one access lifetime (900 seconds), counted on retained
// rows (evicted ones included) so eviction cannot be used to evade it: per key
// and requesting source, and per key overall.
export const PERSONAL_KEY_EXCHANGES_PER_SOURCE = 60;
export const PERSONAL_KEY_EXCHANGES_PER_KEY = 120;
// Characters kept for display: the family prefix and eight random characters.
export const PERSONAL_KEY_DISPLAY_LENGTH = 12;

// Stored phases of a key. "revoked" is terminal; expiry is read from the row.
export const PERSONAL_KEY_ACTIVE = "active";
export const PERSONAL_KEY_REVOKED = "revoked";

// Families a key can be generated for. The first version carries read-only
// scopes only (a product decision): the business-action family, which carries
// write capabilities, is refused by code, not by configuration. Opening write
// scopes later needs its own security review and further limits (a shorter
// lifetime, no file storage, notified audit, no high-risk actions).
export const PERSONAL_KEY_FAMILIES = [SHARED_BUSINESS_READ_RESOURCE] as const;

export function assertReadOnlyKeyScopes(family: string, scopes: readonly string[]) {
  const readOnly = (SHARED_BUSINESS_SCOPES as readonly string[]);
  if (family !== SHARED_BUSINESS_READ_RESOURCE || scopes.length === 0
    || !scopes.every((scope) => readOnly.includes(scope) && scope.endsWith(".read"))) {
    throw new Error("Personal access keys carry read-only scopes only");
  }
}

const KEY_PATTERN = new RegExp(`^${PERSONAL_KEY_PREFIX}[A-Za-z0-9_-]{43}$`);
const key = z.string().regex(KEY_PATTERN);
// A SHA-256 digest of the holder's host identity, computed on the host. It
// catches a key copied to another machine by mistake; it cannot stop a thief
// who copies the identity along with the key.
const hostDigest = z.string().regex(/^[a-f0-9]{64}$/u);
const ref = z.string().min(3).max(191);

export const personalKeySchemas = {
  exchange: z.object({ key, hostDigest }).strict(),
  website: z.discriminatedUnion("action", [
    z.object({ action: z.literal("list") }).strict(),
    z.object({
      action: z.literal("generate"),
      sourceConnectionId: ref,
      scopeIds: z.array(z.enum(SHARED_BUSINESS_SCOPES)).min(1).max(SHARED_BUSINESS_SCOPES.length)
        .refine((scopes) => new Set(scopes).size === scopes.length),
      ttlDays: z.number().int().min(1).max(PERSONAL_KEY_MAX_TTL_DAYS).default(PERSONAL_KEY_DEFAULT_TTL_DAYS),
      label: z.string().trim().min(2).max(80),
      password: z.string().min(1).max(256),
    }).strict(),
    z.object({ action: z.literal("revoke"), keyId: ref }).strict(),
  ]),
  // The terminal lists and revokes; it never generates (a key is generated on the website only).
  terminal: z.discriminatedUnion("action", [
    z.object({ action: z.literal("list") }).strict(),
    z.object({ action: z.literal("revoke"), keyId: ref }).strict(),
  ]),
  // Only a shared read access credential Core issued authenticates the terminal; never a key or a refresh token.
  terminalBearer: z.string().regex(/^Bearer haa_[A-Za-z0-9_-]{43}$/u),
} as const;

export function isPersonalKeyShaped(value: string) {
  return KEY_PATTERN.test(value);
}

export function mintPersonalKey() {
  const value = `${PERSONAL_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
  return { value, digest: digestAiDeviceSecret(value), prefix: value.slice(0, PERSONAL_KEY_DISPLAY_LENGTH) };
}

// Off unless its own deployment switch is on and the shared-read device
// channel it exchanges into is configured.
export function readPersonalKeyConfig(env: Readonly<Record<string, string | undefined>> = process.env) {
  if (env.HELM_PERSONAL_KEY_ENABLED !== "true") return null;
  return readAiDeviceConfig(env);
}

export function readStoredPersonalKeyScopes(raw: string) {
  try {
    const scopes = z.array(z.enum(SHARED_BUSINESS_SCOPES)).min(1).safeParse(JSON.parse(raw));
    return scopes.success ? scopes.data : [];
  } catch {
    return [];
  }
}
