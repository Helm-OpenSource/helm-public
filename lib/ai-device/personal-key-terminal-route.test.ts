import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mintAiDeviceSecret } from "./device-contract";
import { mintPersonalKey } from "./personal-key-contract";
import { PersonalKeyError, countPersonalKeyRefusal, personalKeyFailureKeys } from "./personal-key";
import { handlePersonalKeyTerminalRequest } from "./personal-key-routes";
import { listPersonalKeysForTerminal, revokePersonalKeyForTerminal } from "./personal-key-terminal";

vi.mock("./personal-key", async (actual) => ({ ...(await actual<typeof import("./personal-key")>()), countPersonalKeyRefusal: vi.fn() }));
vi.mock("./personal-key-terminal", () => ({ listPersonalKeysForTerminal: vi.fn(), revokePersonalKeyForTerminal: vi.fn() }));
const issuer = "https://issuer.example.test";
const terminal = (body: unknown, authorization?: string) => new Request(`${issuer}/api/public-auth/personal-key/terminal`, {
  method: "POST", body: JSON.stringify(body),
  headers: { "Content-Type": "application/json", ...(authorization !== undefined && { Authorization: authorization }) },
});

beforeEach(() => {
  vi.stubEnv("APP_URL", issuer);
  vi.stubEnv("HELM_MEMBER_MCP_ENABLED", "true");
  vi.stubEnv("HELM_SHARED_AI_DEVICE_ENABLED", "true");
  vi.stubEnv("HELM_SHARED_AI_DEVICE_RESOURCE", "https://gateway.example.test/mcp");
  vi.stubEnv("HELM_PERSONAL_KEY_ENABLED", "true");
});
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

it("is a bodiless 404 while the switch is off", async () => {
  vi.stubEnv("HELM_PERSONAL_KEY_ENABLED", "false");
  const answer = await handlePersonalKeyTerminalRequest(terminal({ action: "list" }, `Bearer ${mintAiDeviceSecret("access").value}`));
  expect(answer.status).toBe(404);
  expect(await answer.text()).toBe("");
});

it("accepts only a shared read access credential, never a key, a refresh token or nothing", async () => {
  const key = mintPersonalKey().value;
  for (const authorization of [undefined, "", `Bearer ${key}`, `Bearer ${mintAiDeviceSecret("refresh").value}`, `Basic ${key}`]) {
    const answer = await handlePersonalKeyTerminalRequest(terminal({ action: "list" }, authorization));
    expect(answer.status).toBe(401);
    expect(await answer.text()).not.toContain(key);
  }
  expect(listPersonalKeysForTerminal).not.toHaveBeenCalled();
});

it("lists and revokes with closed input and never generates", async () => {
  const access = mintAiDeviceSecret("access").value;
  for (const body of [{ action: "generate", label: "x" }, { action: "list", userId: "other" }, { action: "revoke" },
    { action: "revoke", keyId: "key-fixture", workspaceId: "other" }]) {
    expect((await handlePersonalKeyTerminalRequest(terminal(body, `Bearer ${access}`))).status).toBe(400);
  }
  expect(listPersonalKeysForTerminal).not.toHaveBeenCalled();
  expect(revokePersonalKeyForTerminal).not.toHaveBeenCalled();
  vi.mocked(listPersonalKeysForTerminal).mockResolvedValue({ keys: [] });
  const listed = await handlePersonalKeyTerminalRequest(terminal({ action: "list" }, `Bearer ${access}`));
  expect(listed.headers.get("Cache-Control")).toBe("no-store");
  expect(await listed.json()).toEqual({ keys: [] });
  expect(listPersonalKeysForTerminal).toHaveBeenCalledWith({ accessToken: access, source: null });
  vi.mocked(revokePersonalKeyForTerminal).mockResolvedValue({} as Awaited<ReturnType<typeof revokePersonalKeyForTerminal>>);
  await handlePersonalKeyTerminalRequest(terminal({ action: "revoke", keyId: "key-fixture" }, `Bearer ${access}`));
  expect(revokePersonalKeyForTerminal).toHaveBeenCalledWith({ accessToken: access, keyId: "key-fixture", source: null });
});

it("passes the trusted source, never a client-supplied hop, and answers a locked bucket like the exchange", async () => {
  vi.stubEnv("HELM_SEAT_DEVICE_TRUSTED_PROXY_HOPS", "1");
  const access = mintAiDeviceSecret("access").value;
  vi.mocked(listPersonalKeysForTerminal).mockResolvedValue({ keys: [] });
  const request = terminal({ action: "list" }, `Bearer ${access}`);
  request.headers.set("x-forwarded-for", "198.51.100.9, 203.0.113.5");
  await handlePersonalKeyTerminalRequest(request);
  expect(listPersonalKeysForTerminal).toHaveBeenCalledWith({ accessToken: access, source: "203.0.113.5" });
  vi.mocked(revokePersonalKeyForTerminal).mockRejectedValue(new PersonalKeyError("rate_limited", 900));
  const locked = await handlePersonalKeyTerminalRequest(terminal({ action: "revoke", keyId: "key-fixture" }, `Bearer ${access}`));
  expect(locked.status).toBe(429);
  expect(locked.headers.get("Retry-After")).toBe("900");
  expect(await locked.json()).toEqual({ error: { code: "rate_limited" } });
});

it("counts a credential that does not parse per trusted source, and not a bad body behind a well-formed one", async () => {
  vi.stubEnv("HELM_SEAT_DEVICE_TRUSTED_PROXY_HOPS", "1");
  const send = (body: unknown, authorization?: string) => {
    const request = terminal(body, authorization);
    request.headers.set("x-forwarded-for", "198.51.100.9, 203.0.113.5");
    return handlePersonalKeyTerminalRequest(request);
  };
  expect((await send({ action: "list" }, `Bearer ${mintPersonalKey().value}`)).status).toBe(401);
  expect(vi.mocked(countPersonalKeyRefusal).mock.calls).toEqual([[personalKeyFailureKeys("terminal", "203.0.113.5")]]);
  vi.mocked(countPersonalKeyRefusal).mockClear();
  expect((await send({ action: "generate" }, `Bearer ${mintAiDeviceSecret("access").value}`)).status).toBe(400);
  // No credential at all is what another site can make a browser send: refused, not counted.
  expect((await send({ action: "list" })).status).toBe(401);
  vi.stubEnv("HELM_PERSONAL_KEY_ENABLED", "false");
  expect((await send({ action: "list" }, "Bearer x")).status).toBe(404);
  vi.stubEnv("HELM_PERSONAL_KEY_ENABLED", "true");
  expect(countPersonalKeyRefusal).not.toHaveBeenCalled();
  vi.mocked(countPersonalKeyRefusal).mockRejectedValueOnce(new PersonalKeyError("rate_limited", 900));
  const locked = await send({ action: "list" }, "Bearer x");
  expect(locked.status).toBe(429);
  expect(locked.headers.get("Retry-After")).toBe("900");
});
