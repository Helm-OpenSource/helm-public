import { createHash, randomInt, randomUUID } from "node:crypto";
import { MembershipStatus, WorkspaceRole } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { hashPassword } from "@/lib/auth/formal-auth";
import { AUTH_SESSION_PROVIDER_TYPES } from "@/lib/auth/provider-seam";
import { authenticateMemberMcpToken, decideMemberAgentConnection, requestMemberAgentConnection, revokeMemberAgentConnection } from "@/lib/member-mcp/connection-service";
import { classifyBusinessActionAccessToken } from "./business-action-device";
import { digestAiDeviceSecret } from "./device-contract";
import { readAiDeviceIdentity } from "./grants";
import { introspectAiDeviceRequest } from "./introspection";
import * as storeAuthorize from "@/lib/seat-device/store-authorize";
import {
  exchangePersonalKey, generatePersonalKey, listPersonalKeys, personalKeyFailureKeys, revokePersonalKey, PersonalKeyError,
} from "./personal-key";
import {
  PERSONAL_KEY_EXCHANGES_PER_SOURCE, PERSONAL_KEY_FAILURES_PER_SOURCE_BUCKET, PERSONAL_KEY_MAX_LIVE_TOKENS, PERSONAL_KEY_PREFIX,
  mintPersonalKey,
} from "./personal-key-contract";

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

  async function approvedSource(member: Member = self(), scopeIds = ["identity.read", "principal.read"]) {
    const requested = await requestMemberAgentConnection({
      workspaceId, membershipId: member.membershipId, actor: member.actor, clientType: "codex", deviceLabel: "Fixture server",
      resourceType: "shared_business_read", scopeIds, now,
    });
    await decideMemberAgentConnection({ workspaceId, connectionId: requested.id, actor: member.actor, decision: "approve", now });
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
    await expect(generate(self(), source, { password: "wrong-fixture-password" })).rejects.toMatchObject({ code: "password_invalid" });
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
});
