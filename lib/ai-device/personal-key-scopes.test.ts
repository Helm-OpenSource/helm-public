import { describe, expect, it, vi } from "vitest";

// A later release adds a read scope to the shared base list: a key must not carry it until its own list says so.
vi.mock("./access-contract", async (actual) => {
  const real = await actual<typeof import("./access-contract")>();
  return { ...real, SHARED_BUSINESS_SCOPES: [...real.SHARED_BUSINESS_SCOPES, "future.ledger.read"] };
});

const { SHARED_BUSINESS_READ_RESOURCE, SHARED_BUSINESS_SCOPES } = await import("./access-contract");
const { assertReadOnlyKeyScopes, personalKeySchemas } = await import("./personal-key-contract");
const { PERSONAL_KEY_SCOPES } = await import("./personal-key-scopes");

describe("personal access key scope list", () => {
  it("is kept by hand, so a read scope added to the shared base list does not reach a key", () => {
    expect(SHARED_BUSINESS_SCOPES).toContain("future.ledger.read");
    expect(() => assertReadOnlyKeyScopes(SHARED_BUSINESS_READ_RESOURCE, ["future.ledger.read"])).toThrow();
    expect(() => assertReadOnlyKeyScopes(SHARED_BUSINESS_READ_RESOURCE, ["identity.read", "future.ledger.read"])).toThrow();
    expect(personalKeySchemas.website.safeParse({
      action: "generate", sourceConnectionId: "source-fixture", scopeIds: ["future.ledger.read"], ttlDays: 1,
      label: "Fixture key", password: "FIXTURE_PASSWORD_PLACEHOLDER",
    }).success).toBe(false);
    for (const scope of PERSONAL_KEY_SCOPES) {
      expect(() => assertReadOnlyKeyScopes(SHARED_BUSINESS_READ_RESOURCE, [scope])).not.toThrow();
    }
  });
});
