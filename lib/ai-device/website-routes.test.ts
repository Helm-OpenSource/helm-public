import { afterEach, expect, it, vi } from "vitest";
import { handleAiDeviceWebsiteRequest, handleBusinessActionWebsiteRequest } from "./website-routes";
import { lookupAiDevicePairing } from "./binding";
import { lookupBusinessActionPairing } from "./business-action-device";

vi.mock("./binding", () => ({ bindAiDevicePairing: vi.fn(), lookupAiDevicePairing: vi.fn(), rejectAiDevicePairing: vi.fn() }));
vi.mock("./business-action-device", () => ({
  bindBusinessActionPairing: vi.fn(), lookupBusinessActionPairing: vi.fn(), rejectBusinessActionPairing: vi.fn(),
}));
const issuer = "https://issuer.example.test";
const request = (origin: string, body: unknown) => new Request(`${issuer}/api/settings/ai-device`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "same-origin" },
  body: JSON.stringify(body),
});

afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

it("requires a configured same-origin browser and session before exposing the binding store", async () => {
  vi.stubEnv("APP_URL", issuer);
  vi.stubEnv("HELM_MEMBER_MCP_ENABLED", "true");
  vi.stubEnv("HELM_SHARED_AI_DEVICE_ENABLED", "true");
  vi.stubEnv("HELM_SHARED_AI_DEVICE_RESOURCE", "https://gateway.example.test/mcp");
  const session = vi.fn().mockResolvedValue({ authSessionId: "session-fixture", userId: "member-fixture" });
  const body = { action: "lookup", workspaceId: "work", connectionId: "request", userCode: "BCDF-GHJK" };
  expect((await handleAiDeviceWebsiteRequest(request("https://other.example.test", body), session)).status).toBe(403);
  expect(session).not.toHaveBeenCalled();
  expect((await handleAiDeviceWebsiteRequest(request(issuer, { ...body, userId: "other" }), session)).status).toBe(400);
  expect(lookupAiDevicePairing).not.toHaveBeenCalled();
  const view = {
    pairingId: "fixture-pair", connectionId: "request", clientType: "codex", deviceLabel: "Fixture",
    requestedAt: "2026-12-02T08:00:00.000Z", workspaceId: "work", scopes: ["identity.read"], destinationPolicyRef: "fixture.v1",
  };
  vi.mocked(lookupAiDevicePairing).mockResolvedValue(view);
  const result = await handleAiDeviceWebsiteRequest(request(issuer, body), session);
  expect(result.headers.get("Cache-Control")).toBe("no-store");
  expect(await result.json()).toEqual(view);
  expect(lookupAiDevicePairing).toHaveBeenCalledWith(expect.objectContaining({ userId: "member-fixture", connectionId: "request" }));
});

it("serves each family's website step only behind that family's own switch", async () => {
  vi.stubEnv("APP_URL", issuer);
  vi.stubEnv("HELM_MEMBER_MCP_ENABLED", "true");
  vi.stubEnv("HELM_SHARED_AI_DEVICE_ENABLED", "true");
  vi.stubEnv("HELM_SHARED_AI_DEVICE_RESOURCE", "https://gateway.example.test/mcp");
  vi.stubEnv("HELM_BUSINESS_ACTION_RESOURCE", "https://gateway.example.test/business-actions");
  const session = vi.fn().mockResolvedValue({ authSessionId: "session-fixture", userId: "member-fixture" });
  const body = { action: "lookup", workspaceId: "work", connectionId: "request", userCode: "BCDF-GHJK" };
  expect((await handleBusinessActionWebsiteRequest(request(issuer, body), session)).status).toBe(404);
  vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "true");
  vi.stubEnv("HELM_SHARED_AI_DEVICE_ENABLED", "false");
  expect((await handleAiDeviceWebsiteRequest(request(issuer, body), session)).status).toBe(404);
  expect((await handleBusinessActionWebsiteRequest(request("https://other.example.test", body), session)).status).toBe(403);
  const view = {
    pairingId: "fixture-pair", connectionId: "request", clientType: "operator_cli", deviceLabel: "Fixture",
    requestedAt: "2026-12-02T08:00:00.000Z", workspaceId: "work", scopes: ["fixture.record.read"],
  };
  vi.mocked(lookupBusinessActionPairing).mockResolvedValue(view);
  expect(await (await handleBusinessActionWebsiteRequest(request(issuer, body), session)).json()).toEqual(view);
  expect(lookupBusinessActionPairing).toHaveBeenCalledWith(expect.objectContaining({ userId: "member-fixture", connectionId: "request" }));
  expect(lookupAiDevicePairing).not.toHaveBeenCalled();
});
