import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mintAiDeviceSecret } from "./device-contract";
import { introspectAiDeviceRequest } from "./introspection";
import { readAiDeviceIdentity } from "./grants";

vi.mock("./grants", () => ({ readAiDeviceIdentity: vi.fn() }));

const issuer = "https://issuer.example.test";
const audience = "https://gateway.example.test/mcp";
const serverKey = "a".repeat(43);
const token = mintAiDeviceSecret("access").value;
const call = (key: string | null, body: unknown = { token }) => introspectAiDeviceRequest(new Request(`${issuer}/api/internal/ai-access/introspect`, {
  method: "POST",
  headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
  body: JSON.stringify(body),
}));

describe("shared AI introspection service boundary", () => {
  beforeEach(() => {
    vi.stubEnv("HELM_MEMBER_MCP_ENABLED", "true");
    vi.stubEnv("HELM_SHARED_AI_DEVICE_ENABLED", "true");
    vi.stubEnv("HELM_SHARED_AI_DEVICE_RESOURCE", audience);
    vi.stubEnv("HELM_SHARED_AI_INTROSPECTION_SECRET", serverKey);
    vi.stubEnv("APP_URL", issuer);
    vi.mocked(readAiDeviceIdentity).mockReset();
  });
  afterEach(() => vi.unstubAllEnvs());

  it("requires the independent service identity before looking up an access token", async () => {
    expect((await call(null)).status).toBe(401);
    expect((await call(token)).status).toBe(401);
    expect((await call(serverKey, { token, audience: "other" })).status).toBe(400);
    expect(readAiDeviceIdentity).not.toHaveBeenCalled();
  });

  it("uses no-store and returns only the configured resource principal", async () => {
    vi.mocked(readAiDeviceIdentity).mockResolvedValue({
      subjectId: "member", workspaceId: "workspace", membershipId: "membership", connectionId: "grant",
      audience, scopes: ["identity.read"], destinationPolicyRef: "fixture.v1", exp: 1796210000,
    });
    const response = await call(serverKey);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({
      active: true, iss: issuer, sub: "member", workspace: "workspace",
      membership: "membership", connection: "grant", audience, scopes: ["identity.read"],
      destinationPolicy: "fixture.v1", exp: 1796210000,
    });
    vi.mocked(readAiDeviceIdentity).mockResolvedValue(null);
    expect(await (await call(serverKey)).json()).toEqual({ active: false });
    vi.mocked(readAiDeviceIdentity).mockRejectedValue(new Error("private error"));
    expect((await call(serverKey)).status).toBe(503);
  });
});
