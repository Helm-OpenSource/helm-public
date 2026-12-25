import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  PersonalKeyError, countPersonalKeyRefusal, exchangePersonalKey, generatePersonalKey, listPersonalKeys, personalKeyFailureKeys, revokePersonalKey,
} from "./personal-key";
import { mintPersonalKey } from "./personal-key-contract";
import { handlePersonalKeyExchangeRequest, handlePersonalKeyWebsiteRequest } from "./personal-key-routes";

vi.mock("./personal-key", async (actual) => ({
  ...(await actual<typeof import("./personal-key")>()),
  countPersonalKeyRefusal: vi.fn(), exchangePersonalKey: vi.fn(), generatePersonalKey: vi.fn(), listPersonalKeys: vi.fn(), revokePersonalKey: vi.fn(),
}));
const issuer = "https://issuer.example.test";
const website = (body: unknown, origin = issuer, site = "same-origin") => new Request(`${issuer}/api/settings/personal-keys`, {
  method: "POST", headers: { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": site }, body: JSON.stringify(body),
});
const exchange = (body: unknown) => new Request(`${issuer}/api/public-auth/personal-key/exchange`, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});
const actor = { authSessionId: "session-fixture", userId: "member-fixture", workspaceId: "workspace-fixture" };

beforeEach(() => {
  vi.stubEnv("APP_URL", issuer);
  vi.stubEnv("HELM_MEMBER_MCP_ENABLED", "true");
  vi.stubEnv("HELM_SHARED_AI_DEVICE_ENABLED", "true");
  vi.stubEnv("HELM_SHARED_AI_DEVICE_RESOURCE", "https://gateway.example.test/mcp");
  vi.stubEnv("HELM_PERSONAL_KEY_ENABLED", "true");
});
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

it("answers a bodiless 404 on both surfaces while the switch is off", async () => {
  vi.stubEnv("HELM_PERSONAL_KEY_ENABLED", "false");
  const session = vi.fn().mockResolvedValue(actor);
  const off = await handlePersonalKeyWebsiteRequest(website({ action: "list" }), session);
  expect(off.status).toBe(404);
  expect(await off.text()).toBe("");
  expect(session).not.toHaveBeenCalled();
  expect((await handlePersonalKeyExchangeRequest(exchange({ key: mintPersonalKey().value, hostDigest: "a".repeat(64) }))).status).toBe(404);
  expect(exchangePersonalKey).not.toHaveBeenCalled();
});

it("serves the website step to a same-origin browser session only, with closed input", async () => {
  const session = vi.fn().mockResolvedValue(actor);
  expect((await handlePersonalKeyWebsiteRequest(website({ action: "list" }, "https://other.example.test"), session)).status).toBe(403);
  expect((await handlePersonalKeyWebsiteRequest(website({ action: "list" }, issuer, "cross-site"), session)).status).toBe(403);
  expect(session).not.toHaveBeenCalled();
  expect((await handlePersonalKeyWebsiteRequest(website({ action: "list" }), vi.fn().mockResolvedValue(null))).status).toBe(401);
  expect((await handlePersonalKeyWebsiteRequest(website({ action: "list", userId: "other" }), session)).status).toBe(400);
  expect((await handlePersonalKeyWebsiteRequest(website({ action: "revoke", keyId: "k", workspaceId: "other" }), session)).status).toBe(400);
  expect(listPersonalKeys).not.toHaveBeenCalled();
  expect(revokePersonalKey).not.toHaveBeenCalled();
  vi.mocked(listPersonalKeys).mockResolvedValue({ keys: [], sources: [], maxActive: 2 });
  const listed = await handlePersonalKeyWebsiteRequest(website({ action: "list" }), session);
  expect(listed.headers.get("Cache-Control")).toBe("no-store");
  expect(await listed.json()).toEqual({ keys: [], sources: [], maxActive: 2 });
  expect(listPersonalKeys).toHaveBeenCalledWith(actor);
  // The session supplies identity and workspace; the body cannot.
  vi.mocked(generatePersonalKey).mockResolvedValue({} as Awaited<ReturnType<typeof generatePersonalKey>>);
  await handlePersonalKeyWebsiteRequest(website({
    action: "generate", sourceConnectionId: "source-fixture", scopeIds: ["identity.read"], label: "Fixture key", password: "x",
  }), session);
  expect(generatePersonalKey).toHaveBeenCalledWith(expect.objectContaining({ ...actor, ttlDays: 30 }));
});

it("gives every unusable key the same answer and never echoes the key", async () => {
  const key = mintPersonalKey().value;
  vi.mocked(exchangePersonalKey).mockResolvedValue(null);
  const refused = await handlePersonalKeyExchangeRequest(exchange({ key, hostDigest: "a".repeat(64) }));
  expect(refused.status).toBe(401);
  const text = await refused.text();
  expect(JSON.parse(text)).toEqual({ error: { code: "unauthenticated" } });
  expect(text).not.toContain(key);
  const malformed = await handlePersonalKeyExchangeRequest(exchange({ key: `${key}x`, hostDigest: "a".repeat(64) }));
  expect(malformed.status).toBe(400);
  expect(await malformed.text()).not.toContain(key);
});

it("logs an unexpected failure by its class name only and answers a plain 503", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const key = mintPersonalKey().value;
  const fault = Object.assign(new Error(`SELECT ... WHERE keyDigest = '${key}'`), { name: "PrismaClientKnownRequestError", code: "P2024" });
  vi.mocked(exchangePersonalKey).mockRejectedValueOnce(fault);
  const answer = await handlePersonalKeyExchangeRequest(exchange({ key, hostDigest: "a".repeat(64) }));
  expect(answer.status).toBe(503);
  expect(await answer.json()).toEqual({ error: { code: "unavailable" } });
  expect(log).toHaveBeenCalledTimes(1);
  const line = log.mock.calls.flat().join(" ");
  expect(line).toContain("PrismaClientKnownRequestError:P2024");
  expect(line).not.toContain(key);
  expect(line).not.toContain("SELECT");
  log.mockRestore();
});

it("counts an exchange that does not parse per trusted source before it answers, and never a parsed one here", async () => {
  vi.stubEnv("HELM_SEAT_DEVICE_TRUSTED_PROXY_HOPS", "1");
  const key = mintPersonalKey().value;
  const send = (body: string, type = "application/json") => handlePersonalKeyExchangeRequest(new Request(
    `${issuer}/api/public-auth/personal-key/exchange`,
    { method: "POST", headers: { "Content-Type": type, "x-forwarded-for": "198.51.100.9, 203.0.113.5" }, body },
  ));
  const valid = JSON.stringify({ key, hostDigest: "a".repeat(64) });
  for (const body of [JSON.stringify({ key: `${key}x`, hostDigest: "a".repeat(64) }), JSON.stringify({ key }), "{"]) {
    vi.mocked(countPersonalKeyRefusal).mockClear();
    expect((await send(body, "application/json; charset=utf-8")).status).toBe(400);
    // The trusted hop's bucket, the one the exchange itself counts in; never the hop the caller supplied.
    expect(vi.mocked(countPersonalKeyRefusal).mock.calls).toEqual([[personalKeyFailureKeys("exchange", "203.0.113.5")]]);
  }
  vi.mocked(countPersonalKeyRefusal).mockClear();
  // What another site can make a browser send without a preflight never spends the visitor's count.
  for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data"]) expect((await send(valid, type)).status).toBe(400);
  // Nor does anything while the switch is off.
  vi.stubEnv("HELM_PERSONAL_KEY_ENABLED", "false");
  expect((await send("{")).status).toBe(404);
  vi.stubEnv("HELM_PERSONAL_KEY_ENABLED", "true");
  expect(countPersonalKeyRefusal).not.toHaveBeenCalled();
  expect(exchangePersonalKey).not.toHaveBeenCalled();
  vi.mocked(exchangePersonalKey).mockResolvedValue(null);
  expect((await send(valid)).status).toBe(401);
  expect(countPersonalKeyRefusal).not.toHaveBeenCalled();

  vi.mocked(countPersonalKeyRefusal).mockRejectedValueOnce(new PersonalKeyError("rate_limited", 900));
  const locked = await send("{");
  expect(locked.status).toBe(429);
  expect(locked.headers.get("Retry-After")).toBe("900");
  // A count that cannot be written refuses the request instead of answering it uncounted.
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.mocked(countPersonalKeyRefusal).mockRejectedValueOnce(new Error("fixture"));
  expect((await send("{")).status).toBe(503);
  log.mockRestore();
});
