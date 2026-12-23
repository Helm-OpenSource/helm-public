import { describe, expect, it } from "vitest";
import { generateSeatDevicePairingCode } from "@/lib/seat-device/contract";
import { businessActionDeviceSchemas, mintBusinessActionSecret } from "./business-action-contract";
import { aiDeviceSchemas, mintAiDeviceSecret } from "./device-contract";
import { SHARED_BUSINESS_SCOPES } from "./access-contract";
import { PERSONAL_KEY_SCOPES } from "./personal-key-scopes";
import {
  PERSONAL_KEY_DEFAULT_TTL_DAYS, PERSONAL_KEY_PREFIX, assertReadOnlyKeyScopes, isPersonalKeyShaped, mintPersonalKey,
  personalKeySchemas, readPersonalKeyConfig,
} from "./personal-key-contract";

const host = "a".repeat(64);
const env = {
  HELM_MEMBER_MCP_ENABLED: "true",
  HELM_SHARED_AI_DEVICE_ENABLED: "true",
  HELM_PERSONAL_KEY_ENABLED: "true",
  APP_URL: "https://issuer.example.test",
  HELM_SHARED_AI_DEVICE_RESOURCE: "https://mcp.example.test:8743/mcp",
};

describe("personal access key contract", () => {
  it("is a credential family of its own in both directions", () => {
    const key = mintPersonalKey();
    expect(key.value.startsWith(PERSONAL_KEY_PREFIX)).toBe(true);
    expect(key.prefix).toBe(key.value.slice(0, 12));
    expect(key.digest).not.toContain(key.value.slice(PERSONAL_KEY_PREFIX.length));
    expect(personalKeySchemas.exchange.safeParse({ key: key.value, hostDigest: host }).success).toBe(true);
    for (const other of [
      mintAiDeviceSecret("access").value, mintAiDeviceSecret("refresh").value, mintAiDeviceSecret("poll").value,
      mintBusinessActionSecret("access").value, mintBusinessActionSecret("refresh").value,
      generateSeatDevicePairingCode(), "hsda_" + "A".repeat(43), "hmcp_" + "A".repeat(43),
    ]) {
      expect(isPersonalKeyShaped(other)).toBe(false);
      expect(personalKeySchemas.exchange.safeParse({ key: other, hostDigest: host }).success).toBe(false);
    }
    // The key itself is never an access credential the gateway or a business route accepts.
    expect(aiDeviceSchemas.introspect.safeParse({ token: key.value }).success).toBe(false);
    expect(aiDeviceSchemas.refresh.safeParse({ refreshToken: key.value }).success).toBe(false);
    expect(businessActionDeviceSchemas.accessToken.safeParse(key.value).success).toBe(false);
  });

  it("requires a host digest at exchange and refuses any other field", () => {
    const key = mintPersonalKey().value;
    expect(personalKeySchemas.exchange.safeParse({ key }).success).toBe(false);
    expect(personalKeySchemas.exchange.safeParse({ key, hostDigest: "not-a-digest" }).success).toBe(false);
    expect(personalKeySchemas.exchange.safeParse({ key, hostDigest: host, scopes: ["identity.read"] }).success).toBe(false);
  });

  it("generates with a password, at most 90 days, defaulting to 30, and read scopes only", () => {
    const base = { action: "generate", sourceConnectionId: "connection-fixture", scopeIds: ["identity.read"], label: "Fixture key", password: "x" };
    expect(personalKeySchemas.website.parse(base)).toMatchObject({ ttlDays: PERSONAL_KEY_DEFAULT_TTL_DAYS });
    expect(personalKeySchemas.website.safeParse({ ...base, ttlDays: 90 }).success).toBe(true);
    for (const ttlDays of [0, 91, 1.5]) expect(personalKeySchemas.website.safeParse({ ...base, ttlDays }).success).toBe(false);
    expect(personalKeySchemas.website.safeParse({ ...base, password: undefined }).success).toBe(false);
    for (const scopeIds of [[], ["case.notes.write"], ["identity.read", "identity.read"]]) {
      expect(personalKeySchemas.website.safeParse({ ...base, scopeIds }).success).toBe(false);
    }
    expect(personalKeySchemas.website.safeParse({ ...base, keyDigest: "a".repeat(64) }).success).toBe(false);
  });

  it("lists exactly the five read scopes a key may carry, each still a shared read scope", () => {
    expect([...PERSONAL_KEY_SCOPES]).toEqual(["identity.read", "principal.read", "ops.followup.read", "management.report.read", "ops.lines.read"]);
    for (const scope of PERSONAL_KEY_SCOPES) expect(SHARED_BUSINESS_SCOPES as readonly string[]).toContain(scope);
  });

  it("asserts read-only scopes in code", () => {
    expect(() => assertReadOnlyKeyScopes("shared_business_read", ["identity.read", "principal.read"])).not.toThrow();
    expect(() => assertReadOnlyKeyScopes("business_action", ["identity.read"])).toThrow();
    expect(() => assertReadOnlyKeyScopes("shared_business_read", ["case.notes.write"])).toThrow();
    expect(() => assertReadOnlyKeyScopes("shared_business_read", [])).toThrow();
  });

  it("is off unless its own switch and the shared-read channel are both on", () => {
    expect(readPersonalKeyConfig(env)).toMatchObject({ audience: env.HELM_SHARED_AI_DEVICE_RESOURCE });
    expect(readPersonalKeyConfig({ ...env, HELM_PERSONAL_KEY_ENABLED: undefined })).toBeNull();
    expect(readPersonalKeyConfig({ ...env, HELM_SHARED_AI_DEVICE_ENABLED: "false" })).toBeNull();
  });

  it("opens only on the literal string true", () => {
    for (const value of ["TRUE", "1", " true", "true ", "True", "yes", ""]) {
      expect(readPersonalKeyConfig({ ...env, HELM_PERSONAL_KEY_ENABLED: value })).toBeNull();
    }
    expect(readPersonalKeyConfig({ ...env, HELM_PERSONAL_KEY_ENABLED: "true" })).not.toBeNull();
  });

  // Cross-repository contract: the gateway refuses bearer credentials by the case-sensitive literal prefix "hpk_".
  // Every key Core generates must therefore start with exactly that lowercase prefix.
  it("generates keys that start with the literal lowercase hpk_ the gateway refuses", () => {
    expect(PERSONAL_KEY_PREFIX).toBe("hpk_");
    for (let i = 0; i < 64; i += 1) {
      const minted = mintPersonalKey();
      expect(minted.value.slice(0, 4)).toBe("hpk_");
      expect(minted.prefix.slice(0, 4)).toBe("hpk_");
      expect(isPersonalKeyShaped(minted.value.replace(/^hpk_/, "HPK_"))).toBe(false);
    }
  });
});
