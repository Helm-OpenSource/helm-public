import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  mintUnifiedSecret, oneClickAllowed, parseLoopbackCallback, pkceMatches, readOneClickBaseline,
  readOneClickConfirmScopes, readUnifiedLoginConfig, unifiedSchemas,
} from "./unified-contract";

const shared = {
  HELM_MEMBER_MCP_ENABLED: "true", HELM_SHARED_AI_DEVICE_ENABLED: "true",
  HELM_SHARED_AI_DEVICE_RESOURCE: "https://site.example.test/mcp", APP_URL: "https://issuer.example.test",
};

describe("unified sign-in contract", () => {
  it("is off unless its switch and the shared-read channel are on; one click needs its own switch", () => {
    expect(readUnifiedLoginConfig({ ...shared })).toBeNull();
    expect(readUnifiedLoginConfig({ HELM_AI_UNIFIED_LOGIN_ENABLED: "true" })).toBeNull();
    const on = readUnifiedLoginConfig({ ...shared, HELM_AI_UNIFIED_LOGIN_ENABLED: "true" });
    expect(on).toMatchObject({ verificationUri: "https://issuer.example.test/ai-device/unified", business: null, oneClick: false });
    expect(readUnifiedLoginConfig({ ...shared, HELM_AI_UNIFIED_LOGIN_ENABLED: "true", HELM_AI_ONE_CLICK_CONFIRM_ENABLED: "true" })?.oneClick).toBe(true);
    expect(readUnifiedLoginConfig({ ...shared, HELM_AI_UNIFIED_LOGIN_ENABLED: "1" })).toBeNull();
  });

  it("accepts only the exact loopback callback forms", () => {
    for (const ok of ["http://127.0.0.1:53682/callback", "http://[::1]:1024/callback", "http://127.0.0.1:65535/callback"]) {
      expect(parseLoopbackCallback(ok)).toBe(ok);
    }
    for (const bad of [
      "http://localhost:53682/callback", "https://127.0.0.1:53682/callback", "http://127.0.0.1/callback",
      "http://127.0.0.1:80/callback", "http://127.0.0.1:1023/callback", "http://127.0.0.1:65536/callback",
      "http://127.0.0.1:053682/callback", "http://127.0.0.1:53682/callback/", "http://127.0.0.1:53682/other",
      "http://127.0.0.1:53682/callback?x=1", "http://127.0.0.1:53682/callback#x", "http://user@127.0.0.1:53682/callback",
      "http://127.0.0.2:53682/callback", "http://[::ffff:127.0.0.1]:53682/callback", "http://example.test:53682/callback",
      "http://127.0.0.1:53682/%63allback", " http://127.0.0.1:53682/callback",
    ]) expect(parseLoopbackCallback(bad), bad).toBeNull();
  });

  it("pairs with a callback only together with an S256 challenge, and rejects unknown fields", () => {
    const base = { clientType: "codex", deviceLabel: "Fixture laptop" };
    const challenge = "A".repeat(43);
    expect(unifiedSchemas.pair.safeParse(base).success).toBe(true);
    expect(unifiedSchemas.pair.safeParse({ ...base, callbackUri: "http://127.0.0.1:53682/callback", codeChallenge: challenge }).success).toBe(true);
    expect(unifiedSchemas.pair.safeParse({ ...base, callbackUri: "http://127.0.0.1:53682/callback" }).success).toBe(false);
    expect(unifiedSchemas.pair.safeParse({ ...base, codeChallenge: challenge }).success).toBe(false);
    expect(unifiedSchemas.pair.safeParse({ ...base, redirect: "x" }).success).toBe(false);
    expect(unifiedSchemas.pair.safeParse({ ...base, storageClass: "linux-file" }).success).toBe(true);
    expect(unifiedSchemas.pair.safeParse({ ...base, storageClass: "keychain" }).success).toBe(false);
    const poll = mintUnifiedSecret("poll").value;
    expect(poll).toMatch(/^hup_/);
    expect(unifiedSchemas.claim.safeParse({ pollSecret: poll, receipt: mintUnifiedSecret("receipt").value, codeVerifier: "v".repeat(43) }).success).toBe(true);
    expect(unifiedSchemas.claim.safeParse({ pollSecret: mintUnifiedSecret("receipt").value }).success).toBe(false);
    expect(unifiedSchemas.claim.safeParse({ pollSecret: poll, codeVerifier: "v".repeat(42) }).success).toBe(false);
  });

  it("checks the PKCE verifier against its S256 challenge", () => {
    const verifier = "fixture-verifier-".padEnd(64, "x");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    expect(pkceMatches(verifier, challenge)).toBe(true);
    expect(pkceMatches(`${verifier}y`, challenge)).toBe(false);
    expect(pkceMatches(verifier, verifier)).toBe(false);
  });

  it("reads the workspace allowlist and the baseline, empty or absent when malformed", () => {
    expect(readOneClickConfirmScopes(JSON.stringify({ oneClickConfirmScopes: ["a.read"], other: 1 }))).toEqual(["a.read"]);
    for (const bad of [null, undefined, "", "{", "[]", JSON.stringify({ oneClickConfirmScopes: "a.read" }), JSON.stringify({ oneClickConfirmScopes: [1] })]) {
      expect(readOneClickConfirmScopes(bad)).toEqual([]);
    }
    expect(readOneClickBaseline(JSON.stringify(["a.read"]))).toEqual(["a.read"]);
    expect(readOneClickBaseline(null)).toBeNull();
    expect(readOneClickBaseline("{")).toBeNull();
  });

  it("allows one click only when every condition holds", () => {
    const yes = {
      switchOn: true, callbackRegistered: true, passwordFresh: true, allowlist: ["a.read", "b.read", "diag.db.read"],
      connections: [{ scopes: ["a.read"], baseline: ["a.read", "b.read"] }],
    };
    expect(oneClickAllowed(yes)).toBe(true);
    expect(oneClickAllowed({ ...yes, switchOn: false })).toBe(false);
    expect(oneClickAllowed({ ...yes, callbackRegistered: false })).toBe(false);
    expect(oneClickAllowed({ ...yes, passwordFresh: false })).toBe(false);
    expect(oneClickAllowed({ ...yes, allowlist: [] })).toBe(false);
    expect(oneClickAllowed({ ...yes, connections: [] })).toBe(false);
    // Never confirmed with a password before: no record, so the password is needed.
    expect(oneClickAllowed({ ...yes, connections: [{ scopes: ["a.read"], baseline: null }] })).toBe(false);
    // Escalation: more than the last password-confirmed binding.
    expect(oneClickAllowed({ ...yes, connections: [{ scopes: ["a.read", "c.read"], baseline: ["a.read"] }] })).toBe(false);
    // Outside the allowlist, even though the baseline holds it.
    expect(oneClickAllowed({ ...yes, connections: [{ scopes: ["c.read"], baseline: ["c.read"] }] })).toBe(false);
    // Diagnostic scopes always need the password, whatever the allowlist says.
    expect(oneClickAllowed({ ...yes, connections: [{ scopes: ["diag.db.read"], baseline: ["diag.db.read"] }] })).toBe(false);
    // Every connection must pass.
    expect(oneClickAllowed({ ...yes, connections: [...yes.connections, { scopes: ["b.read"], baseline: [] }] })).toBe(false);
    expect(oneClickAllowed({ ...yes, connections: [{ scopes: [], baseline: [] }] })).toBe(false);
  });
});
