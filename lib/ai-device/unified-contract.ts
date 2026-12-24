import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { MEMBER_MCP_CLIENT_TYPES } from "@/lib/member-mcp/client-types";
import { sharedScopesRequirePassword } from "./access-contract";
import { readBusinessActionConfig } from "./business-action-contract";
import { AI_DEVICE_STORAGE_CLASSES, readAiDeviceConfig } from "./device-contract";

// Unified terminal sign-in: one pairing, one website confirmation, the member's
// approved shared-read and business connections each get their own credential.
export const UNIFIED_VERIFICATION_PATH = "/ai-device/unified";
// The terminal binds its loopback listener before pairing and registers it.
export const UNIFIED_CALLBACK_PATH = "/callback";
// The receipt the browser carries to the terminal: one use, 30 seconds.
export const UNIFIED_RECEIPT_TTL = 30;

const prefix = { poll: "hup_", receipt: "hur_" } as const;
const secret = (kind: keyof typeof prefix) => z.string().regex(new RegExp(`^${prefix[kind]}[A-Za-z0-9_-]{43}$`));

// One exact loopback form, IPv4 only (the terminal binds 127.0.0.1): no
// localhost, IPv6, user info, other path, query or fragment.
const LOOPBACK = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{3,4})\/callback$/;

export function parseLoopbackCallback(raw: string): string | null {
  const match = LOOPBACK.exec(raw);
  if (!match) return null;
  const port = Number(match[1]);
  if (port < 1024 || port > 65535) return null;
  try {
    return new URL(raw).href === raw ? raw : null;
  } catch {
    return null;
  }
}

const challenge = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
// RFC 7636 verifier: 43 to 128 unreserved characters.
const verifier = z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/);

export const unifiedSchemas = {
  pair: z.object({
    clientType: z.enum(MEMBER_MCP_CLIENT_TYPES),
    deviceLabel: z.string().min(2).max(80),
    callbackUri: z.string().max(64).optional(),
    codeChallenge: challenge.optional(),
    storageClass: z.enum(AI_DEVICE_STORAGE_CLASSES).optional(),
  }).strict().refine((body) => (body.callbackUri === undefined) === (body.codeChallenge === undefined)),
  cancel: z.object({ pollSecret: secret("poll") }).strict(),
  claim: z.object({
    pollSecret: secret("poll"),
    receipt: secret("receipt").optional(),
    codeVerifier: verifier.optional(),
  }).strict(),
} as const;

export function digestUnifiedSecret(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function mintUnifiedSecret(kind: keyof typeof prefix) {
  const value = `${prefix[kind]}${randomBytes(32).toString("base64url")}`;
  return { value, digest: digestUnifiedSecret(value) };
}

// Two digits shown only by the terminal. The member types them on the
// confirmation page and the server checks them when binding, so a code or link
// passed on by someone else cannot be confirmed without the terminal in view.
export function unifiedMatchCode(pollDigest: string) {
  return String(10 + (parseInt(createHash("sha256").update(`unified-match:${pollDigest}`, "utf8").digest("hex").slice(0, 8), 16) % 90));
}

// Where the browser hands the receipt back: the stored loopback address with the
// receipt and, as state, the code challenge the terminal registered when it
// paired. The terminal compares state with its own challenge before claiming.
export function unifiedReceiptRedirect(callbackUri: string, receipt: string, codeChallenge: string) {
  const url = new URL(callbackUri);
  url.searchParams.set("receipt", receipt);
  url.searchParams.set("state", codeChallenge);
  return url.href;
}

export function pkceMatches(codeVerifier: string, codeChallenge: string) {
  const computed = Buffer.from(createHash("sha256").update(codeVerifier, "ascii").digest("base64url"));
  const expected = Buffer.from(codeChallenge);
  return computed.length === expected.length && timingSafeEqual(computed, expected);
}

// Off unless the switch is on and the shared-read channel is configured; the
// business family joins only when its own channel is on. One-click needs its
// own switch on top.
export function readUnifiedLoginConfig(env: Readonly<Record<string, string | undefined>> = process.env) {
  if (env.HELM_AI_UNIFIED_LOGIN_ENABLED !== "true") return null;
  const shared = readAiDeviceConfig(env);
  if (!shared) return null;
  return {
    issuer: shared.issuer,
    verificationUri: `${shared.issuer}${UNIFIED_VERIFICATION_PATH}`,
    shared,
    business: readBusinessActionConfig(env),
    oneClick: env.HELM_AI_ONE_CLICK_CONFIRM_ENABLED === "true",
  };
}

const allowlist = z.object({ oneClickConfirmScopes: z.array(z.string().min(1).max(128)).max(512) });

// The workspace allowlist of scopes that may be confirmed without retyping the
// password. Written by the deployment; missing or malformed means empty, so
// every confirmation asks for the password.
export function readOneClickConfirmScopes(featureFlagsJson: string | null | undefined): readonly string[] {
  try {
    const parsed = allowlist.safeParse(JSON.parse(featureFlagsJson ?? "{}"));
    return parsed.success ? parsed.data.oneClickConfirmScopes : [];
  } catch {
    return [];
  }
}

export function readOneClickBaseline(scopesJson: string | null | undefined): readonly string[] | null {
  if (scopesJson === null || scopesJson === undefined) return null;
  try {
    const parsed = z.array(z.string()).safeParse(JSON.parse(scopesJson));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export type OneClickInput = {
  switchOn: boolean;
  callbackRegistered: boolean;
  passwordFresh: boolean;
  allowlist: readonly string[];
  // Every connection this confirmation would bind, with the scopes it would
  // carry and the scopes it was last bound with after a password (null: never).
  connections: readonly { scopes: readonly string[]; baseline: readonly string[] | null }[];
};

// A floor under the allowlist: only a capability named as a read can skip the
// password, whatever the allowlist holds. Until the capability registry records
// a read or write mark per capability, the naming convention is the mark; this
// then checks the registry instead.
export function isReadOnlyCapability(scope: string) {
  return scope.endsWith(".read");
}

// All must hold, otherwise the member types the password. Escalation is any
// scope beyond the last password-confirmed binding, so a connection's first
// unified binding always asks for the password. A scope on the shared list of
// scopes that always need the password never skips it.
export function oneClickAllowed(input: OneClickInput) {
  if (!input.switchOn || !input.callbackRegistered || !input.passwordFresh || input.connections.length === 0) return false;
  return input.connections.every(({ scopes, baseline }) =>
    scopes.length > 0 && baseline !== null && scopes.every((scope) =>
      isReadOnlyCapability(scope) && input.allowlist.includes(scope) && !sharedScopesRequirePassword([scope])
      && baseline.includes(scope)));
}
