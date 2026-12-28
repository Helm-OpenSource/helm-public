import { createHash, randomInt, randomUUID } from "node:crypto";
import { MembershipStatus, WorkspaceRole } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { hashPassword } from "@/lib/auth/formal-auth";
import { AUTH_SESSION_PROVIDER_TYPES } from "@/lib/auth/provider-seam";
import { authenticateMemberMcpToken, decideMemberAgentConnection, requestMemberAgentConnection, revokeMemberAgentConnection } from "@/lib/member-mcp/connection-service";
import { classifyBusinessActionAccessToken } from "./business-action-device";
import { digestAiDeviceSecret, mintAiDeviceSecret } from "./device-contract";
import * as grants from "./grants";
import { claimAiDevice, readAiDeviceIdentity } from "./grants";
import { requestAiDevicePairing } from "./pairing";
import { introspectAiDeviceRequest } from "./introspection";
import * as storeAuthorize from "@/lib/seat-device/store-authorize";
import * as personalKey from "./personal-key";
import {
  exchangePersonalKey, generatePersonalKey, listPersonalKeys, personalKeyFailureKeys, revokePersonalKey, PersonalKeyError,
} from "./personal-key";
import {
  PERSONAL_KEY_EXCHANGES_PER_SOURCE, PERSONAL_KEY_FAILURES_PER_SOURCE_BUCKET, PERSONAL_KEY_MAX_LIVE_TOKENS, PERSONAL_KEY_PREFIX,
  mintPersonalKey,
} from "./personal-key-contract";
import { listPersonalKeysForTerminal, revokePersonalKeyForTerminal } from "./personal-key-terminal";

const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
const mysql = databaseUrl ? describe.sequential : describe.skip;
const now = new Date("2026-12-16T08:00:00.000Z");
const DAY = 86_400_000;
const issuer = "https://issuer.example.test";
const audience = "https://gateway.example.test:8743/mcp";
const introspectionSecret = "b".repeat(43);
const suffix = `${process.pid.toString(36)}-${Date.now().toString(36)}`;
const password = "FIXTURE_KEY_PASSWORD_PLACEHOLDER";
const hostA = createHash("sha256").update("fixture-host-a").digest("hex");
const hostB = createHash("sha256").update("fixture-host-b").digest("hex");

mysql("personal access keys", () => {
  let workspaceId: string;
  let actor: { userId: string; name: string; role: WorkspaceRole; membershipActive: true };
  let membershipId: string;
  let sessionId: string;
  let otherWorkspaceSessionId: string;
  let otherWorkspaceId: string;
  let nonPasswordSessionId: string;
  let fixture = 0;

  async function newMember() {
    const user = await db.user.create({ data: {
      name: `Key fixture ${++fixture}`, email: `personal-key-${suffix}-${fixture}@example.test`,
      passwordHash: hashPassword(password), passwordSetAt: now,
    } });
    const membership = await db.membership.create({
      data: { workspaceId, userId: user.id, status: MembershipStatus.ACTIVE, role: WorkspaceRole.OWNER, joinedAt: now },
    });
    const session = async (scope: string | null, providerType: string = AUTH_SESSION_PROVIDER_TYPES.PASSWORD) => (await db.authSession.create({ data: {
      userId: user.id, activeWorkspaceId: scope, providerType,
      sessionKeyHash: createHash("sha256").update(randomUUID()).digest("hex"), expiresAt: new Date(now.getTime() + 365 * DAY),
    } })).id;
    return {
      actor: { userId: user.id, name: user.name, role: WorkspaceRole.OWNER, membershipActive: true as const },
      membershipId: membership.id, sessionId: await session(workspaceId), session,
    };
  }

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== databaseUrl) throw new Error("Use the isolated fixture database.");
    vi.stubEnv("HELM_MEMBER_MCP_ENABLED", "true");
    vi.stubEnv("HELM_SHARED_AI_DEVICE_ENABLED", "true");
    vi.stubEnv("HELM_PERSONAL_KEY_ENABLED", "true");
    vi.stubEnv("APP_URL", issuer);
    vi.stubEnv("HELM_SHARED_AI_DEVICE_RESOURCE", audience);
    vi.stubEnv("HELM_SHARED_AI_INTROSPECTION_SECRET", introspectionSecret);
    const workspace = await db.workspace.create({ data: {
      name: "Personal key fixture", slug: `personal-key-fixture-${suffix}`,
      featureFlagsJson: JSON.stringify({
        memberMcp: true, memberMcpApprovedClients: ["codex"], sharedBusinessAiAccess: true,
        sharedBusinessAiDestinationPolicies: { codex: "fixture.managed.v1" },
      }),
    } });
    workspaceId = workspace.id;
    const member = await newMember();
    ({ actor, membershipId, sessionId } = member);
    const other = await db.workspace.create({ data: { name: "Other fixture", slug: `personal-key-other-${suffix}` } });
    otherWorkspaceId = other.id;
    otherWorkspaceSessionId = await member.session(other.id);
    nonPasswordSessionId = await member.session(workspaceId, AUTH_SESSION_PROVIDER_TYPES.EMAIL_ENTRY);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.$disconnect();
  });

  type Member = { actor: typeof actor; membershipId: string; sessionId: string };
  const self = (): Member => ({ actor, membershipId, sessionId });

  async function approvedSource(member: Member = self(), scopeIds = ["identity.read", "principal.read"], inWorkspace = workspaceId) {
    const requested = await requestMemberAgentConnection({
      workspaceId: inWorkspace, membershipId: member.membershipId, actor: member.actor, clientType: "codex", deviceLabel: "Fixture server",
      resourceType: "shared_business_read", scopeIds, now,
    });
    await decideMemberAgentConnection({ workspaceId: inWorkspace, connectionId: requested.id, actor: member.actor, decision: "approve", now });
    return requested.id;
  }

  function generate(member: Member, sourceConnectionId: string, extra: Partial<Parameters<typeof generatePersonalKey>[0]> = {}) {
    return generatePersonalKey({
      authSessionId: member.sessionId, userId: member.actor.userId, workspaceId, sourceConnectionId,
      scopeIds: ["identity.read"], ttlDays: 30, label: "Fixture server key", password, now, ...extra,
    });
  }

  async function revokeAll(member: Member) {
    const rows = await db.personalAccessKey.findMany({ where: { userId: member.actor.userId, status: "active" } });
    for (const row of rows) await revokePersonalKey({ authSessionId: member.sessionId, userId: member.actor.userId, workspaceId, keyId: row.id, now });
  }

  const introspect = (token: string) => introspectAiDeviceRequest(new Request(`${issuer}/api/internal/ai-access/introspect`, {
    method: "POST", headers: { authorization: `Bearer ${introspectionSecret}`, "content-type": "application/json" },
    body: JSON.stringify({ token }),
  }));

  it("shows the key once, stores only its digest, and exchanges it for the key's own subset of the approval", async () => {
    const source = await approvedSource();
    const generated = await generate(self(), source);
    expect(generated.key.startsWith(PERSONAL_KEY_PREFIX)).toBe(true);
    expect(generated).toMatchObject({ prefix: generated.key.slice(0, 12), scopes: ["identity.read"], state: "active" });
    // 30 days asked, but an unclaimed approval ends at its 7-day claim deadline.
    expect(new Date(generated.expiresAt).getTime()).toBe(now.getTime() + 7 * DAY);
    const row = await db.personalAccessKey.findUniqueOrThrow({ where: { id: generated.id } });
    expect(row.keyDigest).toBe(digestAiDeviceSecret(generated.key));
    expect(JSON.stringify(row)).not.toContain(generated.key);

    const answer = await exchangePersonalKey({ key: generated.key, hostDigest: hostA, now });
    expect(answer).toMatchObject({ status: "issued", expiresIn: 900, identity: {
      subjectId: actor.userId, workspaceId, connectionId: generated.id, audience, scopes: ["identity.read"],
      destinationPolicyRef: "fixture.managed.v1",
    } });
    expect(JSON.stringify(answer)).not.toContain(generated.key);
    // Narrower than the approval it came from.
    expect(await readAiDeviceIdentity(answer!.accessToken, now)).toMatchObject({ connectionId: generated.id, scopes: ["identity.read"] });
    const used = await db.personalAccessKey.findUniqueOrThrow({ where: { id: generated.id } });
    expect(used.lastUsedAt?.getTime()).toBe(now.getTime());
    expect(used.hostDigest).toBe(hostA);
    await revokeAll(self());
  });

  it("refuses a revoked key at the very next introspection and at exchange", async () => {
    const generated = await generate(self(), await approvedSource());
    const answer = await exchangePersonalKey({ key: generated.key, hostDigest: hostA, now });
    expect(await readAiDeviceIdentity(answer!.accessToken, now)).not.toBeNull();
    const before = await db.personalAccessKey.findUniqueOrThrow({ where: { id: generated.id } });
    const revoked = await revokePersonalKey({ authSessionId: sessionId, userId: actor.userId, workspaceId, keyId: generated.id, now });
    expect(revoked.state).toBe("revoked");
    expect((await db.personalAccessKey.findUniqueOrThrow({ where: { id: generated.id } })).version).toBe(before.version + 1);
    expect(await readAiDeviceIdentity(answer!.accessToken, now)).toBeNull();
    expect(await (await introspect(answer!.accessToken)).json()).toEqual({ active: false });
    expect(await exchangePersonalKey({ key: generated.key, hostDigest: hostA, now })).toBeNull();
    await expect(revokePersonalKey({ authSessionId: sessionId, userId: actor.userId, workspaceId, keyId: generated.id, now }))
      .rejects.toMatchObject({ code: "state_conflict" });
  });

  it("refuses an expired key, and its exchanged credential never outlives the key", async () => {
    const generated = await generate(self(), await approvedSource(), { ttlDays: 1 });
    const late = new Date(now.getTime() + DAY - 300_000);
    const answer = await exchangePersonalKey({ key: generated.key, hostDigest: hostA, now: late });
    expect(answer?.expiresIn).toBe(300);
    expect(await readAiDeviceIdentity(answer!.accessToken, late)).toMatchObject({ exp: Math.floor((now.getTime() + DAY) / 1000) });
    const after = new Date(now.getTime() + DAY);
    expect(await readAiDeviceIdentity(answer!.accessToken, after)).toBeNull();
    expect(await exchangePersonalKey({ key: generated.key, hostDigest: hostA, now: after })).toBeNull();
    await revokeAll(self());
  });

  it("refuses scopes beyond the approval, write scopes, a non-live approval and lifetimes over 90 days", async () => {
    const source = await approvedSource(self(), ["identity.read"]);
    await expect(generate(self(), source, { scopeIds: ["identity.read", "principal.read"] })).rejects.toMatchObject({ code: "scope_exceeded" });
    await expect(generate(self(), source, { scopeIds: ["case.notes.write"] })).rejects.toMatchObject({ code: "scope_exceeded" });
    await expect(generate(self(), source, { ttlDays: 91 })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(generate(self(), source, { ttlDays: 0 })).rejects.toMatchObject({ code: "invalid_input" });
    const lapsed = new Date(now.getTime() + 8 * DAY);
    await expect(generate(self(), source, { now: lapsed })).rejects.toMatchObject({ code: "forbidden" });
    // 90 days is accepted as input; the key still ends with its approval (an unclaimed one at its 7-day deadline).
    const ninety = await generate(self(), source, { ttlDays: 90 });
    expect(new Date(ninety.expiresAt).getTime()).toBe(now.getTime() + 7 * DAY);
    await revokeAll(self());
    expect(await db.personalAccessKey.count({ where: { userId: actor.userId, scopesJson: { contains: "write" } } })).toBe(0);
  });

  it("needs a password session, the right password and the session's own workspace", async () => {
    const source = await approvedSource();
    await expect(generate(self(), source, { password: "FIXTURE_INVALID_PERSONAL_KEY_PASSWORD" })).rejects.toMatchObject({ code: "password_invalid" });
    await expect(generate({ ...self(), sessionId: nonPasswordSessionId }, source)).rejects.toMatchObject({ code: "reauthentication_required" });
    await expect(generate({ ...self(), sessionId: otherWorkspaceSessionId }, source)).rejects.toMatchObject({ code: "forbidden" });
    expect(await db.personalAccessKey.count({ where: { sourceConnectionId: source } })).toBe(0);
  });

  it("never stamps the website session with the password typed to generate a key", async () => {
    // A stamped session lets a terminal sign-in be confirmed without typing the password again;
    // a password typed for a key is for that key only, so the session's stamp columns stay as they were.
    const member = await newMember();
    const source = await approvedSource(member);
    const stamp = () => db.authSession.findUniqueOrThrow({
      where: { id: member.sessionId }, select: { passwordVerifiedAt: true, passwordSetAt: true },
    });
    const before = await stamp();
    await generate(member, source);
    expect(await stamp()).toEqual(before);
    await revokeAll(member);
  });

  it("holds at most two active keys per member, also under concurrent generation", async () => {
    const member = await newMember();
    const source = await approvedSource(member);
    await generate(member, source);
    const racing = await Promise.allSettled([generate(member, source), generate(member, source)]);
    expect(racing.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const refused = racing.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(refused.reason).toBeInstanceOf(PersonalKeyError);
    expect(refused.reason.code).toBe("key_limit");
    await expect(generate(member, source)).rejects.toMatchObject({ code: "key_limit" });
    expect(await db.personalAccessKey.count({ where: { userId: member.actor.userId, status: "active" } })).toBe(2);
    // Revoking one frees one slot.
    const [first] = await db.personalAccessKey.findMany({ where: { userId: member.actor.userId, status: "active" } });
    await revokePersonalKey({ authSessionId: member.sessionId, userId: member.actor.userId, workspaceId, keyId: first.id, now });
    await expect(generate(member, source)).resolves.toMatchObject({ state: "active" });
    // The two usable keys head the list, ahead of revoked history.
    const listed = await listPersonalKeys({ authSessionId: member.sessionId, userId: member.actor.userId, workspaceId, now });
    expect(listed.keys.slice(0, 2).map((key) => key.state)).toEqual(["active", "active"]);
    expect(listed.keys.at(-1)?.state).toBe("revoked");
  });

  it("ends the key when the member leaves, and a re-joined membership does not revive it", async () => {
    const member = await newMember();
    const generated = await generate(member, await approvedSource(member));
    const answer = await exchangePersonalKey({ key: generated.key, hostDigest: hostA, now });
    await db.membership.update({ where: { id: member.membershipId }, data: { status: MembershipStatus.INACTIVE } });
    expect(await readAiDeviceIdentity(answer!.accessToken, now)).toBeNull();
    expect(await exchangePersonalKey({ key: generated.key, hostDigest: hostA, now })).toBeNull();
    await db.membership.update({ where: { id: member.membershipId }, data: { status: MembershipStatus.ACTIVE, joinedAt: new Date(now.getTime() + 1000) } });
    expect(await exchangePersonalKey({ key: generated.key, hostDigest: hostA, now: new Date(now.getTime() + 2000) })).toBeNull();
  });

  it("ends the key when the password changes", async () => {
    const member = await newMember();
    const generated = await generate(member, await approvedSource(member));
    await db.user.update({ where: { id: member.actor.userId }, data: { passwordSetAt: new Date(now.getTime() + 1000) } });
    expect(await exchangePersonalKey({ key: generated.key, hostDigest: hostA, now: new Date(now.getTime() + 2000) })).toBeNull();
  });

  it("ends the key when its approval is revoked on the website", async () => {
    const member = await newMember();
    const source = await approvedSource(member);
    const generated = await generate(member, source);
    const answer = await exchangePersonalKey({ key: generated.key, hostDigest: hostA, now });
    await revokeMemberAgentConnection({ workspaceId, connectionId: source, actor: member.actor, now });
    expect(await readAiDeviceIdentity(answer!.accessToken, now)).toBeNull();
    expect(await exchangePersonalKey({ key: generated.key, hostDigest: hostA, now })).toBeNull();
    const listed = await listPersonalKeys({ authSessionId: member.sessionId, userId: member.actor.userId, workspaceId, now });
    expect(listed.keys.find((key) => key.id === generated.id)).toMatchObject({ state: "source_ended" });
    await revokeAll(member);
  });

  it("does not count keys whose approval ended toward the two-key limit", async () => {
    const member = await newMember();
    const ended = await approvedSource(member);
    await generate(member, ended);
    await generate(member, ended);
    await expect(generate(member, await approvedSource(member))).rejects.toMatchObject({ code: "key_limit" });
    await revokeMemberAgentConnection({ workspaceId, connectionId: ended, actor: member.actor, now });
    // Both keys now read "source_ended" and can never work again: the member can generate replacements.
    const fresh = await approvedSource(member);
    await expect(generate(member, fresh)).resolves.toMatchObject({ state: "active" });
    await expect(generate(member, fresh)).resolves.toMatchObject({ state: "active" });
    await expect(generate(member, fresh)).rejects.toMatchObject({ code: "key_limit" });
  });

  it("never outlives the approval it came from, at generation and at every later use", async () => {
    const member = await newMember();
    const source = await approvedSource(member);
    const generated = await generate(member, source, { ttlDays: 90 });
    expect(new Date(generated.expiresAt).getTime()).toBe(now.getTime() + 7 * DAY);
    // The approval's end moves earlier after generation: the key follows it.
    await db.memberAgentConnection.update({ where: { id: source }, data: { claimDeadlineAt: new Date(now.getTime() + 2 * DAY) } });
    const before = await exchangePersonalKey({ key: generated.key, hostDigest: hostA, now: new Date(now.getTime() + DAY) });
    expect(before).not.toBeNull();
    const later = new Date(now.getTime() + 2 * DAY + 1000);
    expect(await readAiDeviceIdentity(before!.accessToken, later)).toBeNull();
    expect(await exchangePersonalKey({ key: generated.key, hostDigest: hostA, now: later })).toBeNull();
    const listed = await listPersonalKeys({ authSessionId: member.sessionId, userId: member.actor.userId, workspaceId, now: later });
    expect(listed.keys.find((key) => key.id === generated.id)).toMatchObject({ state: "source_ended" });
  });

  it("ends a key with its approval when less than the chosen days remain, even under a day", async () => {
    const member = await newMember();
    const source = await approvedSource(member);
    await db.memberAgentConnection.update({ where: { id: source }, data: { claimDeadlineAt: new Date(now.getTime() + 12 * 3_600_000) } });
    const generated = await generate(member, source, { ttlDays: 30 });
    expect(new Date(generated.expiresAt).getTime()).toBe(now.getTime() + 12 * 3_600_000);
    const answer = await exchangePersonalKey({ key: generated.key, hostDigest: hostA, now });
    expect(answer?.expiresIn).toBe(900);
    // An approval already ended yields no key at all.
    await expect(generate(member, source, { now: new Date(now.getTime() + 12 * 3_600_000) })).rejects.toMatchObject({ code: "forbidden" });
    await revokeAll(member);
  });

  it("refuses and revokes a key presented from a different host", async () => {
    const member = await newMember();
    const generated = await generate(member, await approvedSource(member));
    const answer = await exchangePersonalKey({ key: generated.key, hostDigest: hostA, now });
    expect(await exchangePersonalKey({ key: generated.key, hostDigest: hostB, now })).toBeNull();
    const row = await db.personalAccessKey.findUniqueOrThrow({ where: { id: generated.id } });
    expect(row.status).toBe("revoked");
    expect(await readAiDeviceIdentity(answer!.accessToken, now)).toBeNull();
    expect(await exchangePersonalKey({ key: generated.key, hostDigest: hostA, now })).toBeNull();
  });

  it("is refused as a bearer credential everywhere but the exchange", async () => {
    const member = await newMember();
    const generated = await generate(member, await approvedSource(member));
    expect((await introspect(generated.key)).status).toBe(400);
    expect(await readAiDeviceIdentity(generated.key, now)).toBeNull();
    // Open the business channel so the key reaches its token check instead of the switch.
    vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "true");
    vi.stubEnv("HELM_BUSINESS_ACTION_RESOURCE", "https://gateway.example.test/business-actions");
    try {
      expect(await classifyBusinessActionAccessToken(generated.key, { now })).toMatchObject({ ok: false, code: "token_invalid" });
    } finally {
      vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "false");
    }
    await expect(authenticateMemberMcpToken(generated.key, now)).rejects.toThrow();
    await revokeAll(member);
  });

  it("stops honouring exchanged credentials as soon as the switch is off", async () => {
    const member = await newMember();
    const generated = await generate(member, await approvedSource(member));
    const answer = await exchangePersonalKey({ key: generated.key, hostDigest: hostA, now });
    vi.stubEnv("HELM_PERSONAL_KEY_ENABLED", "false");
    try {
      expect(await readAiDeviceIdentity(answer!.accessToken, now)).toBeNull();
      await expect(exchangePersonalKey({ key: generated.key, hostDigest: hostA, now })).rejects.toMatchObject({ code: "disabled" });
    } finally {
      vi.stubEnv("HELM_PERSONAL_KEY_ENABLED", "true");
    }
    await revokeAll(member);
  });

  it("serves every new process while at most four exchanged credentials stay live", async () => {
    const member = await newMember();
    const generated = await generate(member, await approvedSource(member));
    // Ten command lines in a row, each a new process with nothing cached.
    const tokens: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const at = new Date(now.getTime() + i * 1000);
      const answer = await exchangePersonalKey({ key: generated.key, hostDigest: hostA, source: "192.0.2.10", now: at });
      expect(answer).not.toBeNull();
      tokens.push(answer!.accessToken);
      const live = await db.personalAccessKeyToken.count({ where: { keyId: generated.id, evictedAt: null, expiresAt: { gt: at } } });
      expect(live).toBeLessThanOrEqual(PERSONAL_KEY_MAX_LIVE_TOKENS);
    }
    const at = new Date(now.getTime() + 10_000);
    // The oldest were evicted and stop at once; the newest four still work.
    for (const token of tokens.slice(0, 6)) expect(await readAiDeviceIdentity(token, at)).toBeNull();
    for (const token of tokens.slice(6)) expect(await readAiDeviceIdentity(token, at)).not.toBeNull();
    await revokeAll(member);
  });

  it("keeps an exchange budget per key and requesting source that eviction cannot reset", async () => {
    const member = await newMember();
    const generated = await generate(member, await approvedSource(member));
    for (let i = 0; i < PERSONAL_KEY_EXCHANGES_PER_SOURCE; i += 1) {
      expect(await exchangePersonalKey({ key: generated.key, hostDigest: hostA, source: "192.0.2.10", now })).not.toBeNull();
    }
    const refused = exchangePersonalKey({ key: generated.key, hostDigest: hostA, source: "192.0.2.10", now });
    await expect(refused).rejects.toMatchObject({ code: "rate_limited" });
    await expect(refused).rejects.toBeInstanceOf(PersonalKeyError);
    // Another source still has its own budget, and the first recovers once its rows expire.
    expect(await exchangePersonalKey({ key: generated.key, hostDigest: hostA, source: "198.51.100.20", now })).not.toBeNull();
    expect(await exchangePersonalKey({ key: generated.key, hostDigest: hostA, source: "192.0.2.10", now: new Date(now.getTime() + 901_000) })).not.toBeNull();
    await revokeAll(member);
  });

  // Distinct /24 buckets per run, so a rerun on the same database starts with fresh counters.
  const net = `10.${randomInt(256)}`;
  const inBucket = (bucket: number, host: number) => `${net}.${bucket}.${host}`;
  async function clearBuckets(surface: "exchange" | "terminal", ...sources: string[]) {
    const identifierHash = { in: sources.flatMap((source) => personalKeyFailureKeys(surface, source).map((key) => key.identifierHash)) };
    await db.failedLoginAttempt.deleteMany({ where: { identifierHash } });
  }

  it("locks a source bucket against unusable keys only, answers them alike, and keeps serving working keys", async () => {
    const member = await newMember();
    const generated = await generate(member, await approvedSource(member));
    for (let i = 0; i < PERSONAL_KEY_FAILURES_PER_SOURCE_BUCKET; i += 1) {
      expect(await exchangePersonalKey({ key: mintPersonalKey().value, hostDigest: hostA, source: inBucket(1, 7), now })).toBeNull();
    }
    // The same /24 while locked: an unknown key is refused as rate limited, a working key is still served.
    const unknown = await exchangePersonalKey({ key: mintPersonalKey().value, hostDigest: hostA, source: inBucket(1, 99), now }).catch((error) => error);
    expect(unknown).toBeInstanceOf(PersonalKeyError);
    expect(unknown).toMatchObject({ code: "rate_limited", retryAfter: 900 });
    expect(await exchangePersonalKey({ key: generated.key, hostDigest: hostA, source: inBucket(1, 99), now })).not.toBeNull();
    // Another bucket is not affected, and the lock lifts after 15 minutes.
    expect(await exchangePersonalKey({ key: mintPersonalKey().value, hostDigest: hostA, source: inBucket(2, 7), now })).toBeNull();
    expect(await exchangePersonalKey({ key: mintPersonalKey().value, hostDigest: hostA, source: inBucket(1, 7), now: new Date(now.getTime() + 901_000) })).toBeNull();
    await clearBuckets("exchange", inBucket(1, 7), inBucket(2, 7));
    await revokeAll(member);
  });

  it("counts a key presented from another host and a key whose standing is gone, and still revokes a copy while locked", async () => {
    const member = await newMember();
    const copied = await generate(member, await approvedSource(member));
    expect(await exchangePersonalKey({ key: copied.key, hostDigest: hostA, now })).not.toBeNull();
    const source = await approvedSource(member);
    const lapsed = await generate(member, source);
    await revokeMemberAgentConnection({ workspaceId, connectionId: source, actor: member.actor, now });
    for (let i = 0; i < PERSONAL_KEY_FAILURES_PER_SOURCE_BUCKET - 2; i += 1) {
      expect(await exchangePersonalKey({ key: mintPersonalKey().value, hostDigest: hostA, source: inBucket(3, 5), now })).toBeNull();
    }
    expect(await exchangePersonalKey({ key: lapsed.key, hostDigest: hostA, source: inBucket(3, 5), now })).toBeNull();
    expect(await exchangePersonalKey({ key: copied.key, hostDigest: hostB, source: inBucket(3, 5), now })).toBeNull();
    await expect(exchangePersonalKey({ key: lapsed.key, hostDigest: hostA, source: inBucket(3, 6), now })).rejects.toMatchObject({ code: "rate_limited" });
    const working = await generate(member, await approvedSource(member));
    expect(await exchangePersonalKey({ key: working.key, hostDigest: hostA, source: inBucket(3, 6), now })).not.toBeNull();
    const copiedAgain = await generate(member, await approvedSource(member));
    expect(await exchangePersonalKey({ key: copiedAgain.key, hostDigest: hostA, now })).not.toBeNull();
    await expect(exchangePersonalKey({ key: copiedAgain.key, hostDigest: hostB, source: inBucket(3, 6), now })).rejects.toMatchObject({ code: "rate_limited" });
    expect((await db.personalAccessKey.findUniqueOrThrow({ where: { id: copiedAgain.id } })).status).toBe("revoked");
    await clearBuckets("exchange", inBucket(3, 5));
    await revokeAll(member);
  });

  it("refuses rather than answers when the failure count cannot be written", async () => {
    const counting = vi.spyOn(storeAuthorize, "countCodeEntryFailureInTx").mockRejectedValueOnce(new Error("counter unavailable"));
    try {
      await expect(exchangePersonalKey({ key: mintPersonalKey().value, hostDigest: hostA, source: inBucket(4, 5), now })).rejects.toThrow("counter unavailable");
      expect(counting).toHaveBeenCalledTimes(1);
    } finally {
      counting.mockRestore();
    }
    // The counter row may exist (opened empty before counting); no failure was recorded in it.
    expect((await db.failedLoginAttempt.findMany({ where: { identifierHash: personalKeyFailureKeys("exchange", inBucket(4, 5))[0].identifierHash } }))
      .map((counter) => counter.attemptCount)).toEqual([0]);
  });

  it("keeps a copied key revoked when the failure count cannot be written afterwards", async () => {
    const member = await newMember();
    const generated = await generate(member, await approvedSource(member));
    const answer = await exchangePersonalKey({ key: generated.key, hostDigest: hostA, now });
    const counting = vi.spyOn(storeAuthorize, "countCodeEntryFailureInTx").mockRejectedValueOnce(new Error("counter unavailable"));
    try {
      await expect(exchangePersonalKey({ key: generated.key, hostDigest: hostB, source: inBucket(5, 5), now })).rejects.toThrow("counter unavailable");
      expect(counting).toHaveBeenCalledTimes(1);
    } finally {
      counting.mockRestore();
    }
    expect((await db.personalAccessKey.findUniqueOrThrow({ where: { id: generated.id } })).status).toBe("revoked");
    expect(await readAiDeviceIdentity(answer!.accessToken, now)).toBeNull();
    expect(await db.auditLog.count({ where: { targetType: "PersonalAccessKey", targetId: generated.id, actionType: "PERSONAL_ACCESS_KEY_REVOKED" } })).toBe(1);
    await clearBuckets("exchange", inBucket(5, 5));
  });

  it("answers a website revocation of another member's key, or of the member's key in another workspace, as if it did not exist", async () => {
    const owner = await newMember();
    const other = await newMember();
    const theirs = await generate(other, await approvedSource(other));
    const mine = await generate(owner, await approvedSource(owner));
    const { id: _id, ...template } = await db.personalAccessKey.findUniqueOrThrow({ where: { id: mine.id } });
    const minted = mintPersonalKey();
    const elsewhere = await db.personalAccessKey.create({ data: {
      ...template, workspaceId: otherWorkspaceId, keyDigest: minted.digest, keyPrefix: minted.prefix, hostDigest: null, lastUsedAt: null,
    } });
    const revokeAs = (keyId: string) => revokePersonalKey({ authSessionId: owner.sessionId, userId: owner.actor.userId, workspaceId, keyId, now })
      .then(() => null, (error: unknown) => error);
    const missing = await revokeAs("missing-key-fixture");
    expect(missing).toBeInstanceOf(PersonalKeyError);
    for (const keyId of [theirs.id, elsewhere.id]) {
      const answer = await revokeAs(keyId);
      expect(answer).toBeInstanceOf(PersonalKeyError);
      expect({ ...(answer as PersonalKeyError), message: (answer as Error).message })
        .toEqual({ ...(missing as PersonalKeyError), message: (missing as Error).message });
      expect(await db.personalAccessKey.findUniqueOrThrow({ where: { id: keyId } })).toMatchObject({ status: "active", revokedAt: null });
      expect(await db.auditLog.count({ where: { targetType: "PersonalAccessKey", targetId: keyId, actionType: "PERSONAL_ACCESS_KEY_REVOKED" } })).toBe(0);
    }
    await db.personalAccessKey.update({ where: { id: elsewhere.id }, data: { status: "revoked" } });
    await revokeAll(owner);
    await revokeAll(other);
  });

  it("queues concurrent exchanges of one key on its row instead of deadlocking", async () => {
    const member = await newMember();
    const generated = await generate(member, await approvedSource(member));
    const transactions = vi.spyOn(db, "$transaction");
    try {
      const answers = await Promise.all(Array.from({ length: 6 }, () => exchangePersonalKey({ key: generated.key, hostDigest: hostA, now })));
      expect(answers.map((answer) => answer?.status)).toEqual(Array(6).fill("issued"));
      // One transaction per exchange: none had to be retried after a deadlock.
      expect(transactions).toHaveBeenCalledTimes(6);
    } finally {
      transactions.mockRestore();
    }
    expect(await db.personalAccessKeyToken.count({ where: { keyId: generated.id, evictedAt: null, expiresAt: { gt: now } } }))
      .toBe(PERSONAL_KEY_MAX_LIVE_TOKENS);
    await revokeAll(member);
  });

  it("settles an exchange racing a revocation: the key ends revoked and no exchanged credential survives", async () => {
    const member = await newMember();
    const source = await approvedSource(member);
    for (let round = 0; round < 4; round += 1) {
      const generated = await generate(member, source);
      if (round % 2 === 1) await exchangePersonalKey({ key: generated.key, hostDigest: hostA, now });
      const transactions = vi.spyOn(db, "$transaction");
      let settled: [Awaited<ReturnType<typeof exchangePersonalKey>>, Awaited<ReturnType<typeof revokePersonalKey>>];
      try {
        settled = await Promise.all([
          exchangePersonalKey({ key: generated.key, hostDigest: hostA, now }),
          revokePersonalKey({ authSessionId: member.sessionId, userId: member.actor.userId, workspaceId, keyId: generated.id, now }),
        ]);
        expect(transactions).toHaveBeenCalledTimes(2);
      } finally {
        transactions.mockRestore();
      }
      const [answer, revoked] = settled;
      expect(revoked.state).toBe("revoked");
      if (answer) expect(await readAiDeviceIdentity(answer.accessToken, now)).toBeNull();
      expect(await db.personalAccessKeyToken.count({ where: { keyId: generated.id } })).toBe(0);
      expect(await exchangePersonalKey({ key: generated.key, hostDigest: hostA, now })).toBeNull();
    }
  });

  it("answers verification of an exchanged credential while its key is revoked, without a database error", async () => {
    const member = await newMember();
    const source = await approvedSource(member);
    const failures: unknown[] = [];
    for (let round = 0; round < 12; round += 1) {
      const generated = await generate(member, source);
      const tokens = [];
      for (let i = 0; i < 3; i += 1) tokens.push((await exchangePersonalKey({ key: generated.key, hostDigest: hostA, now }))!.accessToken);
      const settled = await Promise.allSettled([
        ...tokens.flatMap((token) => [readAiDeviceIdentity(token, now), readAiDeviceIdentity(token, now)]),
        revokePersonalKey({ authSessionId: member.sessionId, userId: member.actor.userId, workspaceId, keyId: generated.id, now }),
        exchangePersonalKey({ key: generated.key, hostDigest: hostA, now }),
      ]);
      failures.push(...settled.filter((result) => result.status === "rejected").map((result) => (result as PromiseRejectedResult).reason));
      for (const token of tokens) expect(await readAiDeviceIdentity(token, now)).toBeNull();
    }
    expect(failures.map((error) => String((error as Error)?.message ?? error).slice(0, 120))).toEqual([]);
  });

  it("counts concurrent refusals from one source exactly, without a deadlock between them", async () => {
    const source = inBucket(9, 5);
    await clearBuckets("exchange", source);
    const transactions = vi.spyOn(db, "$transaction");
    let answers: unknown[];
    try {
      answers = await Promise.all(Array.from({ length: 8 }, () =>
        exchangePersonalKey({ key: mintPersonalKey().value, hostDigest: hostA, source, now }).catch((error: unknown) => error)));
      // One exchange and one counting transaction per refusal: none had to be retried.
      expect(transactions).toHaveBeenCalledTimes(16);
    } finally {
      transactions.mockRestore();
    }
    expect(answers).toEqual(Array(8).fill(null));
    const counter = await db.failedLoginAttempt.findUniqueOrThrow({ where: { identifierHash: personalKeyFailureKeys("exchange", source)[0].identifierHash } });
    expect(counter.attemptCount).toBe(8);
    await clearBuckets("exchange", source);
  });

  it("never returns or records the key outside the one generation answer", async () => {
    const member = await newMember();
    const generated = await generate(member, await approvedSource(member));
    await exchangePersonalKey({ key: generated.key, hostDigest: hostA, now });
    const listed = await listPersonalKeys({ authSessionId: member.sessionId, userId: member.actor.userId, workspaceId, now });
    expect(listed.keys.find((key) => key.id === generated.id)).toMatchObject({ prefix: generated.prefix, state: "active", hostBound: true });
    expect(JSON.stringify(listed)).not.toContain(generated.key);
    expect(JSON.stringify(listed)).not.toContain(digestAiDeviceSecret(generated.key));
    await revokeAll(member);
    const audits = await db.auditLog.findMany({ where: { workspaceId, targetType: "PersonalAccessKey" } });
    expect(audits.length).toBeGreaterThan(0);
    expect(JSON.stringify(audits)).not.toContain(generated.key);
    expect(JSON.stringify(audits)).not.toContain(digestAiDeviceSecret(generated.key));
  });

  // The terminal lists and revokes with a shared read access credential.
  // A device paired with the member's password: Core's own claim path, with the website binding step stood in by
  // the bound row it writes (the website step has its own tests).
  // A random /24 per device and run, so reruns on the same database stay within the pairing budget per source.
  const deviceNet = `172.${16 + randomInt(16)}`;
  let deviceNetwork = randomInt(200);
  async function pairedDevice(member: Member, inWorkspace = workspaceId) {
    const source = await approvedSource(member, undefined, inWorkspace);
    const connection = await db.memberAgentConnection.findUniqueOrThrow({ where: { id: source } });
    const pair = await requestAiDevicePairing({ clientType: "codex", source: `${deviceNet}.${++deviceNetwork}.7`, deviceLabel: "Fixture device", now });
    const user = await db.user.findUniqueOrThrow({ where: { id: member.actor.userId } });
    const membership = await db.membership.findUniqueOrThrow({ where: { id: member.membershipId } });
    await db.aiDevicePairing.update({
      where: { pollDigest: digestAiDeviceSecret(pair.pollSecret) },
      data: { status: "bound", boundConnectionId: connection.id, boundVersion: connection.version, codeDigest: null,
        passwordSetAt: user.passwordSetAt, membershipJoinedAt: membership.joinedAt },
    });
    const claimed = await claimAiDevice(pair.pollSecret, now);
    if (claimed.status !== "claimed") throw new Error("Fixture device was not claimed");
    return { connectionId: source, accessToken: claimed.accessToken };
  }

  it("lets a key's credential list only that key, and a paired device list all of the member's keys", async () => {
    const member = await newMember();
    const first = await generate(member, await approvedSource(member));
    const second = await generate(member, await approvedSource(member));
    const fromKey = await exchangePersonalKey({ key: first.key, hostDigest: hostA, now });
    const other = await newMember();
    const othersKey = await generate(other, await approvedSource(other));

    const viaKey = await listPersonalKeysForTerminal({ accessToken: fromKey!.accessToken, now });
    expect(viaKey.keys.map((key) => [key.id, key.current])).toEqual([[first.id, true]]);
    expect(viaKey.keys[0]).toMatchObject({ prefix: first.prefix, state: "active" });

    const device = await pairedDevice(member);
    const viaDevice = await listPersonalKeysForTerminal({ accessToken: device.accessToken, now });
    const ids = viaDevice.keys.map((key) => key.id);
    expect(ids).toEqual(expect.arrayContaining([first.id, second.id]));
    expect(ids).not.toContain(othersKey.id);
    expect(viaDevice.keys.every((key) => key.current === false)).toBe(true);

    for (const secret of [first.key, second.key, digestAiDeviceSecret(first.key), fromKey!.accessToken, device.accessToken]) {
      expect(JSON.stringify([viaKey, viaDevice])).not.toContain(secret);
    }
    await expect(listPersonalKeysForTerminal({ accessToken: first.key, now })).rejects.toMatchObject({ code: "reauthentication_required" });
    await revokeAll(member);
    await revokeAll(other);
  });

  it("lets a key's credential revoke only its own key, and records who acted by reference", async () => {
    const member = await newMember();
    const mine = await generate(member, await approvedSource(member));
    const sibling = await generate(member, await approvedSource(member));
    const access = (await exchangePersonalKey({ key: mine.key, hostDigest: hostA, now }))!.accessToken;
    const other = await newMember();
    const othersKey = await generate(other, await approvedSource(other));
    for (const keyId of [othersKey.id, sibling.id]) {
      await expect(revokePersonalKeyForTerminal({ accessToken: access, keyId, now })).rejects.toMatchObject({ code: "not_found" });
    }
    expect((await db.personalAccessKey.findUniqueOrThrow({ where: { id: othersKey.id } })).status).toBe("active");
    expect((await db.personalAccessKey.findUniqueOrThrow({ where: { id: sibling.id } })).status).toBe("active");

    const answer = await revokePersonalKeyForTerminal({ accessToken: access, keyId: mine.id, now });
    expect(answer.key).toMatchObject({ id: mine.id, state: "revoked", current: true });
    expect(await readAiDeviceIdentity(access, now)).toBeNull();
    await expect(listPersonalKeysForTerminal({ accessToken: access, now })).rejects.toMatchObject({ code: "reauthentication_required" });
    const audit = await db.auditLog.findFirstOrThrow({ where: { targetId: mine.id, actionType: "PERSONAL_ACCESS_KEY_REVOKED" } });
    expect(JSON.parse(audit.payload ?? "{}")).toMatchObject({
      reason: "member_revoked", channel: "terminal", actorCredential: "personal_key", actorConnectionId: mine.id,
    });
    expect(audit.payload).not.toContain(access);
    expect(audit.payload).not.toContain(digestAiDeviceSecret(access));
    await revokeAll(member);
    await revokeAll(other);
  });

  it("lets a paired device revoke any of the member's own keys, never twice and never after the member left", async () => {
    const member = await newMember();
    const source = await approvedSource(member);
    const first = await generate(member, source);
    const second = await generate(member, source);
    const device = await pairedDevice(member);
    await revokePersonalKeyForTerminal({ accessToken: device.accessToken, keyId: second.id, now });
    const audit = await db.auditLog.findFirstOrThrow({ where: { targetId: second.id, actionType: "PERSONAL_ACCESS_KEY_REVOKED" } });
    expect(JSON.parse(audit.payload ?? "{}")).toMatchObject({ actorCredential: "device", actorConnectionId: device.connectionId });
    await expect(revokePersonalKeyForTerminal({ accessToken: device.accessToken, keyId: second.id, now })).rejects.toMatchObject({ code: "state_conflict" });
    const access = (await exchangePersonalKey({ key: first.key, hostDigest: hostA, now }))!.accessToken;
    await db.membership.update({ where: { id: member.membershipId }, data: { status: MembershipStatus.INACTIVE } });
    await expect(revokePersonalKeyForTerminal({ accessToken: access, keyId: first.id, now })).rejects.toMatchObject({ code: "reauthentication_required" });
    await expect(revokePersonalKeyForTerminal({ accessToken: device.accessToken, keyId: first.id, now })).rejects.toMatchObject({ code: "reauthentication_required" });
    expect((await db.personalAccessKey.findUniqueOrThrow({ where: { id: first.id } })).status).toBe("active");
  });

  it("answers a device's revocation of another member's key, or of the member's key in another workspace, as if it did not exist", async () => {
    const owner = await newMember();
    const other = await newMember();
    const device = await pairedDevice(owner);
    const theirs = await generate(other, await approvedSource(other));
    const mine = await generate(owner, await approvedSource(owner));
    const { id: _id, ...template } = await db.personalAccessKey.findUniqueOrThrow({ where: { id: mine.id } });
    const minted = mintPersonalKey();
    const elsewhere = await db.personalAccessKey.create({ data: {
      ...template, workspaceId: otherWorkspaceId, keyDigest: minted.digest, keyPrefix: minted.prefix, hostDigest: null, lastUsedAt: null,
    } });
    const revokeAs = (keyId: string) => revokePersonalKeyForTerminal({ accessToken: device.accessToken, keyId, now })
      .then(() => null, (error: unknown) => error);
    const missing = await revokeAs("missing-key-fixture");
    expect(missing).toBeInstanceOf(PersonalKeyError);
    for (const keyId of [theirs.id, elsewhere.id]) {
      const answer = await revokeAs(keyId);
      expect(answer).toBeInstanceOf(PersonalKeyError);
      expect({ ...(answer as PersonalKeyError), message: (answer as Error).message })
        .toEqual({ ...(missing as PersonalKeyError), message: (missing as Error).message });
      expect(await db.personalAccessKey.findUniqueOrThrow({ where: { id: keyId } })).toMatchObject({ status: "active", revokedAt: null });
      expect(await db.auditLog.count({ where: { targetType: "PersonalAccessKey", targetId: keyId, actionType: "PERSONAL_ACCESS_KEY_REVOKED" } })).toBe(0);
    }
    await db.personalAccessKey.update({ where: { id: elsewhere.id }, data: { status: "revoked" } });
    await revokeAll(owner);
    await revokeAll(other);
  });

  it("settles a terminal revocation racing an exchange of the same key without deadlock or a surviving credential", async () => {
    const member = await newMember();
    const source = await approvedSource(member);
    const device = await pairedDevice(member);
    for (let round = 0; round < 4; round += 1) {
      const generated = await generate(member, source);
      const access = (await exchangePersonalKey({ key: generated.key, hostDigest: hostA, now }))!.accessToken;
      // Alternate the revoking credential: the paired device, then the key's own exchanged credential.
      const accessToken = round % 2 === 0 ? device.accessToken : access;
      const transactions = vi.spyOn(db, "$transaction");
      let settled: [Awaited<ReturnType<typeof exchangePersonalKey>>, Awaited<ReturnType<typeof revokePersonalKeyForTerminal>>];
      try {
        settled = await Promise.all([
          exchangePersonalKey({ key: generated.key, hostDigest: hostA, now }),
          revokePersonalKeyForTerminal({ accessToken, keyId: generated.id, now }),
        ]);
        // The exchange, and the revocation's unlocked pre-read and locking transaction: none was retried.
        expect(transactions).toHaveBeenCalledTimes(3);
      } finally {
        transactions.mockRestore();
      }
      const [answer, revoked] = settled;
      expect(revoked.key.state).toBe("revoked");
      if (answer) expect(await readAiDeviceIdentity(answer.accessToken, now)).toBeNull();
      expect(await readAiDeviceIdentity(access, now)).toBeNull();
      expect(await db.personalAccessKeyToken.count({ where: { keyId: generated.id } })).toBe(0);
    }
  });

  it("lists in one Repeatable Read snapshot, pre-reads a revocation unlocked and revokes in a Serializable transaction", async () => {
    const member = await newMember();
    const key = await generate(member, await approvedSource(member));
    const access = (await exchangePersonalKey({ key: key.key, hostDigest: hostA, now }))!.accessToken;
    const transactions = vi.spyOn(db, "$transaction");
    try {
      expect((await listPersonalKeysForTerminal({ accessToken: access, now })).keys).toHaveLength(1);
      await revokePersonalKeyForTerminal({ accessToken: access, keyId: key.id, now });
      expect(transactions.mock.calls.map((call) => (call[1] as { isolationLevel?: string } | undefined)?.isolationLevel))
        .toEqual(["RepeatableRead", "RepeatableRead", "Serializable"]);
    } finally {
      transactions.mockRestore();
    }
  });

  it("locks no key row or index gap for a terminal revocation it refuses", async () => {
    const owner = await newMember();
    const mine = await generate(owner, await approvedSource(owner));
    const template = await db.personalAccessKey.findUniqueOrThrow({ where: { id: mine.id } });
    const ownDevice = await pairedDevice(owner);
    const other = await newMember();
    const othersDevice = await pairedDevice(other);
    const othersKey = await generate(other, await approvedSource(other));
    const ownKeyAccess = (await exchangePersonalKey({ key: mine.key, hostDigest: hostA, now }))!.accessToken;
    // The same member, paired in a second workspace.
    const second = await db.workspace.create({ data: {
      name: "Second key fixture", slug: `personal-key-second-${suffix}-${randomInt(1_000_000)}`,
      featureFlagsJson: JSON.stringify({
        memberMcp: true, memberMcpApprovedClients: ["codex"], sharedBusinessAiAccess: true,
        sharedBusinessAiDestinationPolicies: { codex: "fixture.managed.v1" },
      }),
    } });
    const secondMembership = await db.membership.create({ data: {
      workspaceId: second.id, userId: owner.actor.userId, status: MembershipStatus.ACTIVE, role: WorkspaceRole.OWNER, joinedAt: now,
    } });
    const elsewhereDevice = await pairedDevice({ ...owner, membershipId: secondMembership.id }, second.id);
    const missing = `missing-${randomUUID()}`;

    // Another connection tries the target row, or for a missing target inserts it into the index gap, while the
    // refused revocation is identifying its caller.
    const lockConflict = (error: unknown) => /\b(3572|1205)\b|NOWAIT|Lock wait timeout/u.test(`${(error as Error)?.message} ${JSON.stringify((error as { meta?: unknown })?.meta ?? {})}`);
    async function probe(keyId: string) {
      if (keyId !== missing) {
        return db.$queryRaw`SELECT id FROM PersonalAccessKey WHERE id = ${keyId} FOR UPDATE NOWAIT`
          .then(() => "free", (error) => lockConflict(error) ? "locked" : Promise.reject(error));
      }
      const minted = mintPersonalKey();
      let outcome = "free";
      await db.$transaction(async (tx) => {
        await tx.$executeRaw`SET SESSION innodb_lock_wait_timeout = 1`;
        try {
          await tx.personalAccessKey.create({ data: { ...template, id: missing, keyDigest: minted.digest, keyPrefix: minted.prefix } });
        } catch (error) {
          if (!lockConflict(error)) throw error;
          outcome = "locked";
        } finally {
          await tx.$executeRaw`SET SESSION innodb_lock_wait_timeout = DEFAULT`;
        }
        throw new Error("probe rolled back");
      }).catch((error: Error) => { if (error.message !== "probe rolled back") throw error; });
      return outcome;
    }
    const original = grants.readAiDeviceIdentityInTransaction;
    const cases = [
      { name: "forged credential", accessToken: mintAiDeviceSecret("access").value, keyId: mine.id, code: "reauthentication_required" },
      { name: "another member's device", accessToken: othersDevice.accessToken, keyId: mine.id, code: "not_found" },
      { name: "own device in another workspace", accessToken: elsewhereDevice.accessToken, keyId: mine.id, code: "not_found" },
      { name: "missing target", accessToken: ownDevice.accessToken, keyId: missing, code: "not_found" },
      { name: "own key's credential at another member's key", accessToken: ownKeyAccess, keyId: othersKey.id, code: "not_found" },
    ];
    const seen: Array<[string, string[]]> = [];
    for (const entry of cases) {
      const probes: string[] = [];
      const reading = vi.spyOn(grants, "readAiDeviceIdentityInTransaction").mockImplementation(async (...args) => {
        probes.push(await probe(entry.keyId));
        return original(...args);
      });
      try {
        await expect(revokePersonalKeyForTerminal({ accessToken: entry.accessToken, keyId: entry.keyId, source: null, now }))
          .rejects.toMatchObject({ code: entry.code });
      } finally {
        reading.mockRestore();
      }
      seen.push([entry.name, probes]);
    }
    expect(seen).toEqual(cases.map((entry) => [entry.name, ["free"]]));
    expect(await db.personalAccessKey.findUniqueOrThrow({ where: { id: mine.id } })).toMatchObject({ status: "active" });
    expect(await db.personalAccessKey.findUniqueOrThrow({ where: { id: othersKey.id } })).toMatchObject({ status: "active" });
    expect(await db.personalAccessKey.findUnique({ where: { id: missing } })).toBeNull();
    await revokeAll(owner);
    await revokeAll(other);
  });

  it("identifies the terminal caller in the same transaction as the revocation it authorizes", async () => {
    const member = await newMember();
    const key = await generate(member, await approvedSource(member));
    const access = (await exchangePersonalKey({ key: key.key, hostDigest: hostA, now }))!.accessToken;
    const outside = vi.spyOn(grants, "readAiDeviceIdentity");
    const inside = vi.spyOn(grants, "readAiDeviceIdentityInTransaction");
    const revoking = vi.spyOn(personalKey, "revokeKeyInTx");
    try {
      await revokePersonalKeyForTerminal({ accessToken: access, keyId: key.id, now });
      expect(outside).not.toHaveBeenCalled();
      expect(inside).toHaveBeenCalledTimes(2);
      expect(revoking).toHaveBeenCalledTimes(1);
      // The unlocked pre-read runs first; the revocation shares the transaction of the second, locking read.
      expect(revoking.mock.calls[0][0]).toBe(inside.mock.calls[1][0]);
      inside.mockClear();
      await expect(listPersonalKeysForTerminal({ accessToken: access, now })).rejects.toMatchObject({ code: "reauthentication_required" });
      expect(inside).toHaveBeenCalledTimes(1);
      expect(outside).not.toHaveBeenCalled();
    } finally {
      outside.mockRestore();
      inside.mockRestore();
      revoking.mockRestore();
    }
  });

  it("locks a source bucket against terminal credentials that identify no one, and keeps serving working ones", async () => {
    const member = await newMember();
    const key = await generate(member, await approvedSource(member));
    const access = (await exchangePersonalKey({ key: key.key, hostDigest: hostA, now }))!.accessToken;
    for (let i = 0; i < PERSONAL_KEY_FAILURES_PER_SOURCE_BUCKET; i += 1) {
      const forged = i % 2 === 0
        ? listPersonalKeysForTerminal({ accessToken: mintAiDeviceSecret("access").value, source: inBucket(5, 5), now })
        : revokePersonalKeyForTerminal({ accessToken: mintAiDeviceSecret("access").value, keyId: key.id, source: inBucket(5, 5), now });
      await expect(forged).rejects.toMatchObject({ code: "reauthentication_required" });
    }
    // The same bucket while locked: unknown credentials are refused as rate limited; the working one still lists.
    const unknown = mintAiDeviceSecret("access").value;
    await expect(listPersonalKeysForTerminal({ accessToken: unknown, source: inBucket(5, 200), now })).rejects.toMatchObject({ code: "rate_limited", retryAfter: 900 });
    await expect(revokePersonalKeyForTerminal({ accessToken: unknown, keyId: key.id, source: inBucket(5, 200), now })).rejects.toMatchObject({ code: "rate_limited" });
    expect((await db.personalAccessKey.findUniqueOrThrow({ where: { id: key.id } })).status).toBe("active");
    expect((await listPersonalKeysForTerminal({ accessToken: access, source: inBucket(5, 200), now })).keys).toHaveLength(1);
    // Another bucket, and the exchange's own counter for this bucket, are separate.
    await expect(listPersonalKeysForTerminal({ accessToken: unknown, source: inBucket(6, 5), now })).rejects.toMatchObject({ code: "reauthentication_required" });
    expect(await exchangePersonalKey({ key: mintPersonalKey().value, hostDigest: hostA, source: inBucket(5, 5), now })).toBeNull();
    await clearBuckets("terminal", inBucket(5, 5), inBucket(6, 5));
    await clearBuckets("exchange", inBucket(5, 5));
    await revokeAll(member);
  });

  it("refuses a terminal call rather than answers when its failure count cannot be written", async () => {
    const counting = vi.spyOn(storeAuthorize, "countCodeEntryFailureInTx").mockRejectedValueOnce(new Error("counter unavailable"));
    try {
      await expect(listPersonalKeysForTerminal({ accessToken: mintAiDeviceSecret("access").value, source: inBucket(7, 5), now }))
        .rejects.toThrow("counter unavailable");
    } finally {
      counting.mockRestore();
    }
    // The counter row may exist (opened empty before counting); no failure was recorded in it.
    expect((await db.failedLoginAttempt.findMany({ where: { identifierHash: personalKeyFailureKeys("terminal", inBucket(7, 5))[0].identifierHash } }))
      .map((counter) => counter.attemptCount)).toEqual([0]);
  });
});
