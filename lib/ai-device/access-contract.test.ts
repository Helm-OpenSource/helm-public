import { describe, expect, it } from "vitest";
import { SHARED_BUSINESS_SCOPES, aiAccessRequestSchema, readSharedBusinessDestinationPolicies } from "./access-contract";

const base = { action: "request", clientType: "codex", deviceLabel: "Office fixture" };
const shared = { ...base, resourceType: "shared_business_read", scopeIds: ["identity.read", "principal.read"] };

describe("AI access request contract", () => {
  it("preserves the legacy collaboration request and its explicit write opt-in", () => {
    expect(aiAccessRequestSchema.parse({ ...base, includeWrite: true })).toMatchObject({
      resourceType: "member_collaboration",
      includeWrite: true,
    });
  });

  it("accepts a shared request only with the reviewed read-only capability vocabulary", () => {
    expect(aiAccessRequestSchema.parse(shared)).toEqual(shared);
    for (const request of [
      { ...shared, scopeIds: ["identity.read", "principal.read", "principal.read"] },
      { ...shared, scopeIds: ["identity.read", "member:task:receipt"] },
      { ...shared, includeTasks: false },
      { ...shared, destinationPolicyRef: "user-supplied" },
      { ...base, scopeIds: ["identity.read"] },
      { ...base, resourceType: "other-resource" },
    ]) expect(aiAccessRequestSchema.safeParse(request).success).toBe(false);
  });

  it("issues every read scope the shared gateway registers, and only read scopes", () => {
    const gatewayScopes = [
      "identity.read", "principal.read", "ops.followup.read", "management.report.read", "ops.lines.read",
      "cases.assigned-counts.read", "finance.wallet-summary.read", "bd.my-opportunities.read", "seat.dial-status.read",
      "management.funnel.read",
    ];
    expect([...SHARED_BUSINESS_SCOPES].sort()).toEqual([...gatewayScopes].sort());
    expect(SHARED_BUSINESS_SCOPES.every((scope) => scope.endsWith(".read"))).toBe(true);
    expect(aiAccessRequestSchema.parse({ ...shared, scopeIds: gatewayScopes })).toEqual({ ...shared, scopeIds: gatewayScopes });
    expect(aiAccessRequestSchema.safeParse({ ...shared, scopeIds: ["identity.read", "cases.assigned-counts.write"] }).success)
      .toBe(false);
  });

  it("does not infer destination approval from the client being on the workspace allowlist", () => {
    const policy = { sharedBusinessAiAccess: true, sharedBusinessAiDestinationPolicies: { codex: "fixture.managed.v1" } };
    expect(readSharedBusinessDestinationPolicies(JSON.stringify(policy))).toEqual({ codex: "fixture.managed.v1" });
    expect(readSharedBusinessDestinationPolicies(JSON.stringify({ ...policy, sharedBusinessAiAccess: "true" }))).toEqual({});
    expect(readSharedBusinessDestinationPolicies(JSON.stringify({ sharedBusinessAiAccess: true }))).toEqual({});
    expect(readSharedBusinessDestinationPolicies("invalid json")).toEqual({});
  });
});
