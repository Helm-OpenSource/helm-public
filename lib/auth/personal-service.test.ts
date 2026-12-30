import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { classifyPersonalOperator, readPersonalOwnerInTransaction, readPersonalPasswordOwner,
  recheckPersonalDevice, recheckPersonalOperator } from "./personal-service";

const classified = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ai-device/business-action-device", () => ({ classifyBusinessActionAccessToken: classified }));
vi.mock("@/lib/seat-device/personal-identity", () => ({ hasPersonalSeatResolver: () => true }));

const who = { userId: "u", workspaceId: "w", membershipId: "m" };
const cap = "sample.statement.read";
const now = new Date(), future = new Date(+now + 60000);
const device = { ...who, deviceId: "d", channel: "seat_desktop", deviceTokenHash: "0".repeat(64) };
const operator = { ...who, channel: "cli", connectionId: "c", capability: cap, scopes: [cap],
  recheck: (client: Prisma.TransactionClient) => classifyPersonalOperator("fixture", { client }) };

function fixture() {
  const owner = { ...who, owner: "u", slug: "unit", systemKey: null, role: "OWNER", accessScope: null as string | null,
    status: "ACTIVE", joinedAt: now, passwordSetAt: now, featureFlagsJson: JSON.stringify({
      seatDesktop: true, businessActionAccess: true, businessActionCapabilities: [cap],
    }) };
  const session = { id: "s", userId: "u", activeWorkspaceId: "w", providerType: "PASSWORD", revokedAt: null, expiresAt: future };
  const pair = { id: "c", grantId: "g", version: 2, grantVersion: 1, membershipJoinedAt: now, passwordSetAt: now,
    issuedAt: now, expiresAt: future, lastRefreshAt: null, scopesJson: JSON.stringify([cap]) };
  const data = { owners: [owner], device: [{ id: "d", version: 4, audiencePin: "registration:one", membershipId: "m" }],
    sessions: [{ id: "s" }], pairs: [pair], time: now };
  const tx = {
    authSession: { findUnique: async () => session },
    membership: { findUnique: async () => ({ ...owner, workspace: { ...owner } }) },
    async $queryRaw(parts: TemplateStringsArray) {
      const sql = parts.join("?");
      if (sql.includes("AS now")) return [{ now: data.time }];
      expect(sql).toContain("FOR SHARE");
      if (sql.includes("FROM Workspace")) return data.owners;
      if (sql.includes("FROM SeatDeviceAuthorization")) {
        expect(sql).toMatch(/userPasswordSetAt <=>/);
        expect(sql).toContain("accessExpiresAt>UTC_TIMESTAMP(3)");
        return data.device;
      }
      if (sql.includes("FROM AuthSession")) {
        expect(sql).toContain("revokedAt IS NULL");
        return data.sessions;
      }
      expect(sql).toContain("g.connectionVersion=a.version");
      expect(sql).toContain("g.revokedAt IS NULL");
      return data.pairs;
    },
  } as unknown as Prisma.TransactionClient;
  const live = { ok: true, ...who, connectionId: "c", grantId: "g", accessDigest: "internal", externalScope: null,
    expiresAt: future, scopes: [cap] };
  classified.mockResolvedValue(live);
  return { tx, owner, session, pair, data, live };
}
beforeEach(() => {
  vi.stubEnv("HELM_SEAT_DEVICE_AUTH_ENABLED", "true");
  vi.stubEnv("HELM_MEMBER_MCP_ENABLED", "true");
  vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "true");
  vi.stubEnv("APP_URL", "https://service.example.invalid");
  vi.stubEnv("HELM_BUSINESS_ACTION_RESOURCE", "https://service.example.invalid/business-actions");
});
afterEach(() => { vi.unstubAllEnvs(); classified.mockReset(); });

it("requires a sole active internal personal owner in a transaction", async () => {
  const { tx, owner, data } = fixture();
  expect(await readPersonalOwnerInTransaction(tx, who)).toEqual(who);
  expect(await readPersonalOwnerInTransaction(tx, { ...who, membershipId: "other" })).toBeNull();
  data.owners.push({ ...owner });
  expect(await readPersonalOwnerInTransaction(tx, who)).toBeNull();
  data.owners.pop();
  owner.owner = "changed";
  expect(await readPersonalOwnerInTransaction(tx, who)).toBeNull();
  owner.owner = "u";
  owner.accessScope = "external";
  expect(await readPersonalOwnerInTransaction(tx, who)).toBeNull();
  data.owners.length = 0;
  expect(await readPersonalOwnerInTransaction(tx, who)).toBeNull();
});
it("checks the password session again under lock without switching workspace", async () => {
  const { tx, data, session } = fixture();
  expect(await readPersonalPasswordOwner(tx, "fixture")).toEqual(who);
  session.providerType = "PHONE_CODE";
  expect(await readPersonalPasswordOwner(tx, "fixture")).toBeNull();
  session.providerType = "PASSWORD";
  session.activeWorkspaceId = "other";
  expect(await readPersonalPasswordOwner(tx, "fixture")).toBeNull();
  session.activeWorkspaceId = "w";
  data.sessions.length = 0;
  expect(await readPersonalPasswordOwner(tx, "fixture")).toBeNull();
});
it("requires live device, deployment, original membership and pinned seat", async () => {
  const { tx, data, owner } = fixture();
  const read = () => recheckPersonalDevice(tx, device, "registration:one");
  expect(await read()).toEqual({ ...who, deviceId: "d", version: 4 });
  expect(await recheckPersonalDevice(tx, device, "registration:other")).toBeNull();
  expect(await recheckPersonalDevice(tx, { ...device, channel: "cli" }, "registration:one")).toBeNull();
  const delegated = { ...device, actingRegistrationId: "impersonated" };
  expect(await recheckPersonalDevice(tx, delegated, "registration:one")).toBeNull();
  vi.stubEnv("HELM_SEAT_DEVICE_AUTH_ENABLED", "false");
  expect(await read()).toBeNull();
  vi.stubEnv("HELM_SEAT_DEVICE_AUTH_ENABLED", "true");
  data.device[0].membershipId = "rejoined";
  expect(await read()).toBeNull();
  data.device.length = 0;
  expect(await read()).toBeNull();
  owner.featureFlagsJson = "{}";
  expect(await read()).toBeNull();
});
it("operator recheck is bound to one transaction and never discloses the digest", async () => {
  const { tx, live, data } = fixture();
  const result = await recheckPersonalOperator(tx, operator, cap);
  expect(result).toMatchObject({ ...who, grantId: "g", grantVersion: 1, connectionVersion: 2 });
  expect(result).not.toHaveProperty("accessDigest");
  expect(await recheckPersonalOperator(tx, { ...operator, recheck: async () => live }, cap)).toBeNull();
  const cached = await operator.recheck(tx);
  expect(cached).not.toHaveProperty("accessDigest");
  const use = { ...operator, recheck: async () => cached };
  expect(await recheckPersonalOperator(tx, use, cap)).toEqual(result);
  expect(await recheckPersonalOperator(tx, use, cap)).toBeNull();
  const other = await operator.recheck({ ...tx });
  expect(await recheckPersonalOperator(tx, { ...operator, recheck: async () => other }, cap)).toBeNull();
  data.pairs.length = 0;
  expect(await recheckPersonalOperator(tx, operator, cap)).toBeNull();
});
it("refuses changes to channel, standing, scope, time and authorization", async () => {
  const { tx, data, pair, owner, live } = fixture();
  const read = () => recheckPersonalOperator(tx, operator, cap);
  expect(await recheckPersonalOperator(tx, { ...operator, channel: "seat_desktop" }, cap)).toBeNull();
  expect(await recheckPersonalOperator(tx, operator, "another.read")).toBeNull();
  vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "false");
  expect(await read()).toBeNull();
  expect(classified).not.toHaveBeenCalled();
  vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "true");
  live.userId = "other";
  expect(await read()).toBeNull();
  live.userId = "u";
  pair.passwordSetAt = new Date(+now - 1);
  expect(await read()).toBeNull();
  pair.passwordSetAt = now;
  data.time = future;
  expect(await read()).toBeNull();
  data.time = now;
  owner.featureFlagsJson = "{}";
  expect(await read()).toBeNull();
  classified.mockResolvedValue({ ok: false, code: "credential_revoked" });
  expect(await read()).toBeNull();
});
