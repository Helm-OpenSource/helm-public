import { describe, expect, it } from "vitest";
import {
  ALL_SHARED_SCOPES, CALL_QC_READOUT_SCOPE, DISPATCH_HEALTH_SCOPE, OUTSOURCE_AGENCY_LIST_SCOPE, PASSWORD_REQUIRED_SHARED_SCOPES, POLICY_SHARED_SCOPES, SEAT_ROSTER_DIRECTORY_SCOPE,
  SHARED_BUSINESS_SCOPES, aiAccessRequestSchema,
  effectiveSharedScopes, readOfferedSharedScopes, readSharedBusinessDestinationPolicies, readStoredSharedBusinessScopes,
  sharedScopeAllowedForRole, sharedScopesRequirePassword,
} from "./access-contract";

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

  it("offers additional named read scopes only by explicit workspace policy", () => {
    expect(SHARED_BUSINESS_SCOPES).toContain("ops.lines.read");
    expect(POLICY_SHARED_SCOPES).toEqual(["diag.production.read", "tenant.analytics.read", "ops.alerts.read", "cases.material.list",
      "seat.call-note.list", "ops.call-qc.readout", "imports.template.read", "cases.legal-files-online.read", "cases.seat-roster.directory", "cases.outsource-agency.list", "management.funnel.read",
      "ops.dispatch-coverage.read", "ops.dispatch-why.read", "ops.dispatch-plans.read", "ops.dispatch-queue.read", "ops.dispatch-health.read"]);
    expect(POLICY_SHARED_SCOPES.some((scope) => (SHARED_BUSINESS_SCOPES as readonly string[]).includes(scope))).toBe(false);
    const policy = { sharedBusinessAiAccess: true, sharedBusinessAiDestinationPolicies: { codex: "fixture.managed.v1" } };
    expect(readOfferedSharedScopes(JSON.stringify(policy))).toEqual([...SHARED_BUSINESS_SCOPES]);
    expect(readOfferedSharedScopes(JSON.stringify({ ...policy, sharedBusinessAiPolicyScopes: ["ops.alerts.read", "diag.production.read"] })))
      .toEqual([...SHARED_BUSINESS_SCOPES, "diag.production.read", "ops.alerts.read"]);
    for (const scope of ["cases.material.list", "seat.call-note.list", CALL_QC_READOUT_SCOPE, "imports.template.read",
      "cases.legal-files-online.read", SEAT_ROSTER_DIRECTORY_SCOPE, OUTSOURCE_AGENCY_LIST_SCOPE, "management.funnel.read",
      "ops.dispatch-coverage.read", "ops.dispatch-why.read", "ops.dispatch-plans.read", "ops.dispatch-queue.read", DISPATCH_HEALTH_SCOPE]) {
      const offered = [...SHARED_BUSINESS_SCOPES, scope];
      expect(readOfferedSharedScopes(JSON.stringify({ ...policy, sharedBusinessAiPolicyScopes: [scope] }))).toEqual(offered);
      expect(effectiveSharedScopes(["ops.alerts.read"], offered)).toEqual([]);
    }
    // An unregistered or repeated entry makes the policy unreadable: nothing is offered, nothing widens.
    for (const bad of [["ops.alerts.read", "unregistered.scope.read"], ["ops.alerts.read", "ops.alerts.read"], ["identity.read"], "ops.alerts.read"]) {
      expect(readOfferedSharedScopes(JSON.stringify({ ...policy, sharedBusinessAiPolicyScopes: bad }))).toEqual([]);
      expect(readSharedBusinessDestinationPolicies(JSON.stringify({ ...policy, sharedBusinessAiPolicyScopes: bad }))).toEqual({});
    }
    expect(readOfferedSharedScopes(null)).toEqual([]);
  });

  it.each([CALL_QC_READOUT_SCOPE, SEAT_ROSTER_DIRECTORY_SCOPE, OUTSOURCE_AGENCY_LIST_SCOPE, DISPATCH_HEALTH_SCOPE])("reserves %s for the current workspace owner or admin", (scope) => {
    for (const role of ["OWNER", "ADMIN"]) expect(sharedScopeAllowedForRole(scope, role)).toBe(true);
    for (const role of ["MEMBER", "OPERATOR", "BILLING_ADMIN", null]) {
      expect(sharedScopeAllowedForRole(scope, role)).toBe(false);
      expect(sharedScopeAllowedForRole("identity.read", role)).toBe(true);
    }
  });

  it("keeps only approved scopes the workspace still offers, and never registers an unknown one", () => {
    expect(effectiveSharedScopes(["identity.read", "diag.production.read", "ops.alerts.read"], [...SHARED_BUSINESS_SCOPES, "ops.alerts.read"]))
      .toEqual(["identity.read", "ops.alerts.read"]);
    expect(effectiveSharedScopes(["diag.production.read"], SHARED_BUSINESS_SCOPES)).toEqual([]);
    expect(readStoredSharedBusinessScopes(JSON.stringify(["identity.read", "diag.production.read"]))).toEqual(["identity.read", "diag.production.read"]);
    expect(readStoredSharedBusinessScopes(JSON.stringify(["identity.read", "unregistered.scope.read"]))).toEqual([]);
    expect(aiAccessRequestSchema.safeParse({ ...shared, scopeIds: [...ALL_SHARED_SCOPES] }).success).toBe(true);
    expect(aiAccessRequestSchema.safeParse({ ...shared, scopeIds: ["identity.read", "unregistered.scope.read"] }).success).toBe(false);
  });

  it("always asks for the login password before binding production diagnostics", () => {
    expect(PASSWORD_REQUIRED_SHARED_SCOPES).toEqual(["diag.production.read"]);
    expect(sharedScopesRequirePassword(["identity.read", "diag.production.read"])).toBe(true);
    for (const scopes of [["identity.read"], ["tenant.analytics.read", "ops.alerts.read", "ops.lines.read"], []]) {
      expect(sharedScopesRequirePassword(scopes)).toBe(false);
    }
  });
});
