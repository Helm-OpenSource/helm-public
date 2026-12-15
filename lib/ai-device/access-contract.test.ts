import { describe, expect, it } from "vitest";
import { aiAccessRequestSchema, readSharedBusinessDestinationPolicies } from "./access-contract";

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

  it("does not infer destination approval from the client being on the workspace allowlist", () => {
    const policy = { sharedBusinessAiAccess: true, sharedBusinessAiDestinationPolicies: { codex: "fixture.managed.v1" } };
    expect(readSharedBusinessDestinationPolicies(JSON.stringify(policy))).toEqual({ codex: "fixture.managed.v1" });
    expect(readSharedBusinessDestinationPolicies(JSON.stringify({ ...policy, sharedBusinessAiAccess: "true" }))).toEqual({});
    expect(readSharedBusinessDestinationPolicies(JSON.stringify({ sharedBusinessAiAccess: true }))).toEqual({});
    expect(readSharedBusinessDestinationPolicies("invalid json")).toEqual({});
  });
});
