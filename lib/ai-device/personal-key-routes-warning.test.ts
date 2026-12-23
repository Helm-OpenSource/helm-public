import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("./personal-key", async (actual) => ({
  ...(await actual<typeof import("./personal-key")>()),
  exchangePersonalKey: vi.fn().mockResolvedValue(null),
}));
const issuer = "https://issuer.example.test";
const exchange = () => new Request(`${issuer}/api/public-auth/personal-key/exchange`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ key: `hpk_${"A".repeat(43)}`, hostDigest: "a".repeat(64) }),
});

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("APP_URL", issuer);
  vi.stubEnv("HELM_MEMBER_MCP_ENABLED", "true");
  vi.stubEnv("HELM_SHARED_AI_DEVICE_ENABLED", "true");
  vi.stubEnv("HELM_SHARED_AI_DEVICE_RESOURCE", "https://gateway.example.test/mcp");
  vi.stubEnv("HELM_PERSONAL_KEY_ENABLED", "true");
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it("warns operators once, with fixed text, when the switch is on and no proxy hop is trusted", async () => {
  vi.stubEnv("HELM_SEAT_DEVICE_TRUSTED_PROXY_HOPS", "0");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const { handlePersonalKeyExchangeRequest } = await import("./personal-key-routes");
  for (let i = 0; i < 3; i += 1) expect((await handlePersonalKeyExchangeRequest(exchange())).status).toBe(401);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0]).toEqual(["[personal-key]", JSON.stringify({
    event: "personal_key_source_limit_inactive",
    detail: "HELM_SEAT_DEVICE_TRUSTED_PROXY_HOPS is 0, so failed key presentations are not limited per source",
  })]);
});

it("stays quiet with a trusted proxy hop, and while the switch is off", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.stubEnv("HELM_SEAT_DEVICE_TRUSTED_PROXY_HOPS", "1");
  const { handlePersonalKeyExchangeRequest } = await import("./personal-key-routes");
  await handlePersonalKeyExchangeRequest(exchange());
  vi.stubEnv("HELM_SEAT_DEVICE_TRUSTED_PROXY_HOPS", "0");
  vi.stubEnv("HELM_PERSONAL_KEY_ENABLED", "false");
  expect((await handlePersonalKeyExchangeRequest(exchange())).status).toBe(404);
  expect(warn).not.toHaveBeenCalled();
});

it("warns from the terminal entry too, whose failed credentials share the same per-source limit", async () => {
  vi.doMock("./personal-key-terminal", () => ({
    listPersonalKeysForTerminal: vi.fn().mockResolvedValue({ keys: [] }), revokePersonalKeyForTerminal: vi.fn(),
  }));
  vi.stubEnv("HELM_SEAT_DEVICE_TRUSTED_PROXY_HOPS", "0");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const { handlePersonalKeyTerminalRequest } = await import("./personal-key-routes");
  const { mintAiDeviceSecret } = await import("./device-contract");
  const answer = await handlePersonalKeyTerminalRequest(new Request(`${issuer}/api/public-auth/personal-key/terminal`, {
    method: "POST", body: JSON.stringify({ action: "list" }),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${mintAiDeviceSecret("access").value}` },
  }));
  expect(answer.status).toBe(200);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0][1]).toContain("personal_key_source_limit_inactive");
  vi.doUnmock("./personal-key-terminal");
});
