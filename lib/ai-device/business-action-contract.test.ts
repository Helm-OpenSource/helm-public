import { describe, expect, it } from "vitest";
import { MEMBER_MCP_CLIENT_TYPES, OPERATOR_CLI_CLIENT_TYPE } from "@/lib/member-mcp/client-types";
import { MEMBER_MCP_TOKEN_PREFIX } from "@/lib/member-mcp/contract";
import { mintSeatDeviceToken } from "@/lib/seat-device/contract";
import { aiAccessRequestSchema } from "./access-contract";
import {
  BUSINESS_ACTION_RESOURCE,
  businessActionDeviceSchemas,
  businessActionRequestSchema,
  grantedBusinessCapabilities,
  isCapabilityId,
  mintBusinessActionSecret,
  businessSessionIdle,
  readBusinessActionConfig,
  readBusinessActionSessionLimits,
  businessSessionAbsoluteEnd,
  businessSessionEnd,
  readBusinessActionPolicy,
  readStoredBusinessActionScopes,
  readStoredBusinessActionApproval,
  BUSINESS_ACTION_EXTERNAL_APPROVAL_SCHEMA,
} from "./business-action-contract";
import { aiDeviceSchemas, digestAiDeviceSecret, mintAiDeviceSecret, readAiDeviceConfig } from "./device-contract";

const request = {
  action: "request", resourceType: "business_action", clientType: "operator_cli",
  deviceLabel: "Fixture terminal", scopeIds: ["fixture.record.read", "fixture.record-change.submit"],
};
const policy = {
  businessActionAccess: true,
  businessActionCapabilities: ["fixture.record.read", "fixture.record-change.submit", "fixture.record.approve"],
};

describe("business action capability IDs", () => {
  it("accepts dotted lowercase words joined by single hyphens", () => {
    for (const id of ["principal.read", "fixture.record-change.submit", "a.b.c.d"]) expect(isCapabilityId(id)).toBe(true);
  });

  it("refuses wildcards, expansion words and anything outside the format", () => {
    for (const id of [
      "single", "fixture.*", "*.read", "fixture.record.*", "fixture.all", "all.read", "fixture.any.submit",
      "Fixture.read", "fixture..read", "fixture.read.", ".fixture.read", "fixture.-read", "fixture.read-",
      "fixture.re--ad", "fixture_record.read", "fixture.record2.read", "fixture.record read", "fixture:record.read",
      `fixture.${"a".repeat(80)}`,
    ]) expect(isCapabilityId(id), id).toBe(false);
  });
});

describe("business action request contract", () => {
  it("accepts only the operator terminal, the business resource and well-formed unique capabilities", () => {
    expect(businessActionRequestSchema.parse(request)).toEqual(request);
    for (const body of [
      { ...request, clientType: "codex" },
      { ...request, resourceType: "shared_business_read" },
      { ...request, scopeIds: [] },
      { ...request, scopeIds: ["fixture.record.read", "fixture.record.read"] },
      { ...request, scopeIds: ["fixture.*"] },
      { ...request, includeWrite: true },
      { ...request, destinationPolicyRef: "user-supplied" },
    ]) expect(businessActionRequestSchema.safeParse(body).success).toBe(false);
  });

  it("keeps the operator terminal and the AI-client resources apart in both directions", () => {
    expect(MEMBER_MCP_CLIENT_TYPES).not.toContain(OPERATOR_CLI_CLIENT_TYPE);
    expect(aiAccessRequestSchema.safeParse(request).success).toBe(false);
    expect(aiAccessRequestSchema.safeParse({ ...request, resourceType: "shared_business_read", scopeIds: ["identity.read"] }).success).toBe(false);
    expect(aiAccessRequestSchema.safeParse({ action: "request", clientType: "operator_cli", deviceLabel: "Fixture terminal" }).success).toBe(false);
    expect(aiDeviceSchemas.pair.safeParse({ clientType: "operator_cli", deviceLabel: "Fixture terminal" }).success).toBe(false);
    expect(BUSINESS_ACTION_RESOURCE.length).toBeLessThanOrEqual(32);
  });
});

describe("business action workspace policy", () => {
  it("is the closed set of capabilities and needs the explicit opt-in", () => {
    expect(readBusinessActionPolicy(JSON.stringify(policy))).toEqual({ capabilities: policy.businessActionCapabilities });
    for (const raw of [
      JSON.stringify({ ...policy, businessActionAccess: "true" }),
      JSON.stringify({ businessActionAccess: true }),
      JSON.stringify({ ...policy, businessActionCapabilities: [] }),
      JSON.stringify({ ...policy, businessActionCapabilities: ["fixture.record.read", "fixture.*"] }),
      JSON.stringify({ sharedBusinessAiAccess: true, sharedBusinessAiDestinationPolicies: { codex: "fixture.v1" } }),
      "invalid json", null,
    ]) expect(readBusinessActionPolicy(raw)).toBeNull();
  });

  it("grants only what was approved and is still offered, by exact match", () => {
    const offered = readBusinessActionPolicy(JSON.stringify(policy));
    if (!offered) throw new Error("fixture policy did not parse");
    const stored = readStoredBusinessActionScopes(JSON.stringify(["fixture.record.read", "fixture.record.submit", "fixture.record"]));
    expect(stored).toEqual(["fixture.record.read", "fixture.record.submit", "fixture.record"]);
    expect(grantedBusinessCapabilities(stored, offered)).toEqual(["fixture.record.read"]);
    expect(readStoredBusinessActionScopes(JSON.stringify(["fixture.*"]))).toEqual([]);
    expect(readStoredBusinessActionScopes("not json")).toEqual([]);
  });
});

// Capability IDs take no digits, so the index is spelled in letters; every ID is
// padded to the 80-character ceiling.
function capabilityIds(count: number) {
  const letters = (n: number) => {
    let word = "";
    do { word = String.fromCharCode(97 + (n % 26)) + word; n = Math.floor(n / 26); } while (n > 0);
    return word;
  };
  return Array.from({ length: count }, (_, index) => {
    const tail = `.${letters(index)}`;
    return `fixture.${"x".repeat(80 - "fixture.".length - tail.length)}${tail}`;
  });
}

describe("business action capacity", () => {
  it("takes up to 512 requested capabilities and refuses 513", () => {
    const ids = capabilityIds(513);
    expect(ids.every(isCapabilityId) && new Set(ids).size === 513 && ids.every((id) => id.length === 80)).toBe(true);
    expect(businessActionRequestSchema.safeParse({ ...request, scopeIds: ids.slice(0, 512) }).success).toBe(true);
    expect(businessActionRequestSchema.safeParse({ ...request, scopeIds: ids }).success).toBe(false);
    expect(readStoredBusinessActionScopes(JSON.stringify(ids.slice(0, 512)))).toEqual(ids.slice(0, 512));
    expect(readStoredBusinessActionScopes(JSON.stringify(ids))).toEqual([]);
  });

  it("takes up to 1024 offered capabilities and refuses 1025", () => {
    const ids = capabilityIds(1025);
    const raw = (capabilities: string[]) => JSON.stringify({ ...policy, businessActionCapabilities: capabilities });
    expect(readBusinessActionPolicy(raw(ids.slice(0, 1024)))).toEqual({ capabilities: ids.slice(0, 1024) });
    expect(readBusinessActionPolicy(raw(ids))).toBeNull();
  });
});

describe("business action deployment switch", () => {
  const env = {
    HELM_MEMBER_MCP_ENABLED: "true",
    HELM_BUSINESS_ACTION_ENABLED: "true",
    APP_URL: "https://issuer.example.test",
    HELM_BUSINESS_ACTION_RESOURCE: "https://site.example.test/business-actions",
  };

  it("reads the session limits: 7 days absolute and 24 hours idle unless a deployment shortens them", () => {
    expect(readBusinessActionSessionLimits({})).toEqual({ sessionSeconds: 604800, idleSeconds: 86400 });
    expect(readBusinessActionSessionLimits({ HELM_BUSINESS_ACTION_SESSION_SECONDS: "43200", HELM_BUSINESS_ACTION_IDLE_SECONDS: "3600" }))
      .toEqual({ sessionSeconds: 43200, idleSeconds: 3600 });
    expect(readBusinessActionSessionLimits({ HELM_BUSINESS_ACTION_IDLE_SECONDS: "900" })).toEqual({ sessionSeconds: 604800, idleSeconds: 900 });
    // Shortening only the session below the default idle limit shortens the idle limit with it.
    expect(readBusinessActionSessionLimits({ HELM_BUSINESS_ACTION_SESSION_SECONDS: "43200" })).toEqual({ sessionSeconds: 43200, idleSeconds: 43200 });
    expect(readBusinessActionSessionLimits({ HELM_BUSINESS_ACTION_SESSION_SECONDS: "172800" })).toEqual({ sessionSeconds: 172800, idleSeconds: 86400 });
    // Empty, as copied from the example file, is unset.
    expect(readBusinessActionSessionLimits({ HELM_BUSINESS_ACTION_SESSION_SECONDS: "", HELM_BUSINESS_ACTION_IDLE_SECONDS: "" }))
      .toEqual({ sessionSeconds: 604800, idleSeconds: 86400 });
    // Set but malformed or out of range: refused, never a longer fallback.
    for (const bad of [
      { HELM_BUSINESS_ACTION_SESSION_SECONDS: "604801" }, { HELM_BUSINESS_ACTION_SESSION_SECONDS: "899" },
      { HELM_BUSINESS_ACTION_IDLE_SECONDS: "899" }, { HELM_BUSINESS_ACTION_IDLE_SECONDS: "1e5" },
      { HELM_BUSINESS_ACTION_IDLE_SECONDS: "86400.5" }, { HELM_BUSINESS_ACTION_IDLE_SECONDS: "0x3c" },
      { HELM_BUSINESS_ACTION_IDLE_SECONDS: "-1" }, { HELM_BUSINESS_ACTION_IDLE_SECONDS: " 3600" },
      { HELM_BUSINESS_ACTION_SESSION_SECONDS: "3600", HELM_BUSINESS_ACTION_IDLE_SECONDS: "7200" },
      // The idle limit can only be shortened from 24 hours, even under the 7-day absolute limit.
      { HELM_BUSINESS_ACTION_IDLE_SECONDS: "86401" },
    ]) {
      expect(readBusinessActionSessionLimits(bad)).toBeNull();
      expect(readBusinessActionConfig({ ...env, ...bad })).toBeNull();
    }
  });

  it("ends a session at the earlier of today's absolute limit from its issue and its idle cut-off", () => {
    const t = (seconds: number) => new Date(Date.UTC(2026, 0, 1) + seconds * 1000);
    const limits = { sessionSeconds: 7 * 86400, idleSeconds: 86400 };
    // Never refreshed: idle counts from the issue.
    expect(businessSessionEnd({ issuedAt: t(0), lastRefreshAt: null, expiresAt: t(7 * 86400) }, limits)).toEqual(t(86400));
    // Refreshed: idle counts from the refresh, capped by the expiry written at the claim.
    expect(businessSessionEnd({ issuedAt: t(0), lastRefreshAt: t(7 * 86400 - 60), expiresAt: t(7 * 86400) }, limits)).toEqual(t(7 * 86400));
    // A shortened absolute limit cuts an expiry written under the longer one.
    const shortened = { sessionSeconds: 3600, idleSeconds: 900 };
    expect(businessSessionAbsoluteEnd({ issuedAt: t(0), expiresAt: t(7 * 86400) }, shortened)).toEqual(t(3600));
    expect(businessSessionEnd({ issuedAt: t(0), lastRefreshAt: t(3000), expiresAt: t(7 * 86400) }, shortened)).toEqual(t(3600));
  });

  it("ends a session idle for the whole idle limit, counted from its last refresh or else its issue", () => {
    const limits = { sessionSeconds: 604800, idleSeconds: 86400 };
    const issuedAt = new Date("2026-01-01T00:00:00.000Z");
    const at = (seconds: number) => new Date(issuedAt.getTime() + seconds * 1000);
    expect(businessSessionIdle({ issuedAt, lastRefreshAt: null }, at(86399), limits)).toBe(false);
    expect(businessSessionIdle({ issuedAt, lastRefreshAt: null }, at(86400), limits)).toBe(true);
    expect(businessSessionIdle({ issuedAt, lastRefreshAt: at(80000) }, at(86400), limits)).toBe(false);
    expect(businessSessionIdle({ issuedAt, lastRefreshAt: at(80000) }, at(80000 + 86400), limits)).toBe(true);
  });

  it("is off by default and needs both switches and one canonical HTTPS audience", () => {
    expect(readBusinessActionConfig({})).toBeNull();
    expect(readBusinessActionConfig(env)).toEqual({
      issuer: "https://issuer.example.test",
      audience: "https://site.example.test/business-actions",
      verificationUri: "https://issuer.example.test/operator-device",
      sessionSeconds: 7 * 86400,
      idleSeconds: 86400,
    });
    expect(readBusinessActionConfig({ ...env, HELM_BUSINESS_ACTION_ENABLED: undefined })).toBeNull();
    expect(readBusinessActionConfig({ ...env, HELM_MEMBER_MCP_ENABLED: "false" })).toBeNull();
    expect(readBusinessActionConfig({ ...env, APP_URL: "http://issuer.example.test" })).toBeNull();
    for (const resource of [
      "http://site.example.test/business-actions", "https://user@site.example.test/business-actions",
      "https://site.example.test/business-actions?x=1", "https://site.example.test/business-actions/",
      "https://site.example.test/", "https://site.example.test/mcp", "https://site.example.test:443/business-actions",
    ]) expect(readBusinessActionConfig({ ...env, HELM_BUSINESS_ACTION_RESOURCE: resource }), resource).toBeNull();
  });

  it("cannot share the read-only resource's audience", () => {
    const shared = "https://site.example.test/mcp";
    const both = { ...env, HELM_SHARED_AI_DEVICE_ENABLED: "true", HELM_SHARED_AI_DEVICE_RESOURCE: shared };
    expect(readAiDeviceConfig(both)?.audience).toBe(shared);
    expect(readBusinessActionConfig({ ...both, HELM_BUSINESS_ACTION_RESOURCE: shared })).toBeNull();
    expect(readBusinessActionConfig(both)?.audience).not.toBe(readAiDeviceConfig(both)?.audience);
  });
});

describe("business action credential family", () => {
  it("parses only its own purpose-specific secrets and none of the other families'", () => {
    const poll = mintBusinessActionSecret("poll");
    const access = mintBusinessActionSecret("access");
    const refresh = mintBusinessActionSecret("refresh");
    expect(poll.digest).toBe(digestAiDeviceSecret(poll.value));
    expect(businessActionDeviceSchemas.claim.safeParse({ pollSecret: poll.value }).success).toBe(true);
    expect(businessActionDeviceSchemas.refresh.safeParse({ refreshToken: refresh.value }).success).toBe(true);
    expect(businessActionDeviceSchemas.accessToken.safeParse(access.value).success).toBe(true);
    const others = [
      mintAiDeviceSecret("poll").value, mintAiDeviceSecret("access").value, mintAiDeviceSecret("refresh").value,
      mintSeatDeviceToken("access").token, mintSeatDeviceToken("refresh").token, `${MEMBER_MCP_TOKEN_PREFIX}${"A".repeat(43)}`,
    ];
    for (const value of [...others, refresh.value, poll.value]) {
      expect(businessActionDeviceSchemas.accessToken.safeParse(value).success, value.slice(0, 5)).toBe(false);
    }
    for (const value of [...others, access.value]) {
      expect(businessActionDeviceSchemas.refresh.safeParse({ refreshToken: value }).success, value.slice(0, 5)).toBe(false);
      expect(businessActionDeviceSchemas.claim.safeParse({ pollSecret: value }).success, value.slice(0, 5)).toBe(false);
    }
    expect(aiDeviceSchemas.introspect.safeParse({ token: access.value }).success).toBe(false);
    expect(aiDeviceSchemas.refresh.safeParse({ refreshToken: refresh.value }).success).toBe(false);
    expect(aiDeviceSchemas.claim.safeParse({ pollSecret: poll.value }).success).toBe(false);
  });

  it("pairs only the operator terminal and refuses client-supplied scope or audience", () => {
    const base = { clientType: "operator_cli", deviceLabel: "Fixture terminal" };
    expect(businessActionDeviceSchemas.pair.safeParse(base).success).toBe(true);
    for (const body of [
      { ...base, clientType: "codex" }, { ...base, scopeIds: ["fixture.record.read"] },
      { ...base, audience: "https://site.example.test/business-actions" }, { ...base, connectionId: "other" },
    ]) expect(businessActionDeviceSchemas.pair.safeParse(body).success).toBe(false);
  });
});

it("treats stored legacy approvals as internal and rejects malformed external approvals", () => {
  const capabilities = ["fixture.record.read"];
  expect(readStoredBusinessActionApproval(JSON.stringify(capabilities))).toEqual({ capabilities, externalScope: null });
  const external = { schema: BUSINESS_ACTION_EXTERNAL_APPROVAL_SCHEMA, externalScope: "fixture-surface", capabilities };
  expect(readStoredBusinessActionApproval(JSON.stringify(external))).toEqual({ capabilities, externalScope: "fixture-surface" });
  expect(readStoredBusinessActionScopes(JSON.stringify(external))).toEqual(capabilities);
  for (const malformed of [
    { ...external, schema: "unknown-version" }, { ...external, externalScope: "unknown" },
    { ...external, externalScope: "" }, { ...external, externalScope: " Fixture" },
    { ...external, capabilities: ["fixture.*"] }, { ...external, extra: true },
  ]) expect(readStoredBusinessActionApproval(JSON.stringify(malformed))).toBeNull();
});
