import "server-only";

import { Prisma } from "@prisma/client";
import { writeAuditLog } from "@/lib/audit";
import { db } from "@/lib/db";
import { runWithWriteConflictRetry } from "@/lib/db/conflict-aware-write";
import {
  SHARED_ACTIVE,
  SHARED_APPROVED,
  SHARED_BUSINESS_READ_RESOURCE,
} from "./access-contract";
import {
  AI_DEVICE_ABSOLUTE_TTL,
  AI_DEVICE_ACCESS_TTL,
  AI_DEVICE_MAX_ACTIVE_PER_MEMBER,
  AI_DEVICE_POLL_INTERVAL,
  aiDeviceSchemas,
  digestAiDeviceSecret,
  mintAiDeviceSecret,
  readAiDeviceConfig,
  readAiDeviceIntrospectionCredential,
  storageAnswer,
  storageClassNotAfter,
  type AiDeviceGrantAnswer,
  type AiDeviceIdentity,
} from "./device-contract";
import { AiDeviceError } from "./pairing";
import { jittered, readPersonalKeyAccessIdentity } from "./personal-key";
import { aiDeviceNow } from "./device-clock";
import { readSharedDeviceStanding } from "./shared-device-standing";

const TX = { isolationLevel: Prisma.TransactionIsolationLevel.Serializable } as const;
const retries = { maxAttempts: 8, retryDelayMs: 50 } as const;
type Grant = Prisma.AiDeviceGrantGetPayload<object>;
type Generations = { passwordSetAt: Date | null; membershipJoinedAt: Date | null };

export function sameGenerations(stored: Generations, live: Generations) {
  return stored.membershipJoinedAt !== null &&
    stored.membershipJoinedAt.getTime() === live.membershipJoinedAt?.getTime() &&
    (stored.passwordSetAt?.getTime() ?? null) === (live.passwordSetAt?.getTime() ?? null);
}

export type Claim = AiDeviceGrantAnswer | { status: "pending" | "expired" | "cancelled" };

export async function claimAiDevice(pollSecret: string, fixtureTime?: Date): Promise<Claim> {
  const config = readAiDeviceConfig();
  if (!config) throw new AiDeviceError("disabled");
  return runWithWriteConflictRetry(() => db.$transaction(async (tx): Promise<Claim> => {
    const pair = await tx.aiDevicePairing.findUnique({ where: { pollDigest: digestAiDeviceSecret(pollSecret) } });
    const now = await aiDeviceNow(tx, fixtureTime);
    if (!pair || pair.expiresAt <= now || pair.audience !== config.audience || pair.status === "claimed") return { status: "expired" };
    if (pair.status === "cancelled") return { status: "cancelled" };
    const delay = pair.lastPollAt ? AI_DEVICE_POLL_INTERVAL * 1000 - (now.getTime() - pair.lastPollAt.getTime()) : 0;
    if (delay > 0) throw new AiDeviceError("rate_limited", Math.ceil(delay / 1000));
    if (pair.status === "pending") {
      const changed = await tx.aiDevicePairing.updateMany({
        where: { id: pair.id, status: "pending", version: pair.version },
        data: { lastPollAt: now, version: { increment: 1 } },
      });
      if (changed.count !== 1) throw new AiDeviceError("state_conflict");
      return { status: "pending" };
    }
    return claimBoundAiDevicePairInTx(tx, pair, config, now, fixtureTime);
  }, TX), retries);
}

type Pairing = Prisma.AiDevicePairingGetPayload<object>;

// Issues the credential for a pairing already bound on the website. Callers
// hold a Serializable transaction and have already checked the poll.
export async function claimBoundAiDevicePairInTx(
  tx: Prisma.TransactionClient, pair: Pairing, config: { audience: string }, now: Date, fixtureTime?: Date,
): Promise<Claim> {
    if (pair.status !== "bound" || !pair.boundConnectionId) return { status: "expired" };
    const connection = await tx.memberAgentConnection.findUnique({ where: { id: pair.boundConnectionId } });
    if (!connection || connection.status !== SHARED_APPROVED || connection.version !== pair.boundVersion
      || connection.clientType !== pair.clientType || !connection.claimDeadlineAt || connection.claimDeadlineAt <= now) return { status: "expired" };
    const standing = await readSharedDeviceStanding(tx, connection, config.audience, now);
    if (!standing || !sameGenerations(pair, standing.generations)) return { status: "expired" };
    const { identity, notAfter, generations } = standing;
    // A declared Linux file store caps the grant at 24 hours from pairing; refreshes never extend expiresAt.
    const expiresAt = new Date(Math.min(pair.createdAt.getTime() + AI_DEVICE_ABSOLUTE_TTL * 1000, notAfter,
      storageClassNotAfter(pair.storageClass, pair.createdAt)));
    const expiresIn = Math.min(AI_DEVICE_ACCESS_TTL, Math.floor((expiresAt.getTime() - now.getTime()) / 1000));
    if (expiresIn < 1) return { status: "expired" };
    const activeConnections = await tx.memberAgentConnection.findMany({ where: {
      workspaceId: identity.workspaceId, membershipId: identity.membershipId,
      resourceType: SHARED_BUSINESS_READ_RESOURCE, status: SHARED_ACTIVE, expiresAt: { gt: now },
    }, select: { id: true } });
    // Account recovery invalidates the old epoch; those grants must not
    // silently reserve all of the user’s new device slots.
    const active = await tx.aiDeviceGrant.count({ where: {
      connectionId: { in: activeConnections.map(row => row.id) }, ...generations,
      revokedAt: null, expiresAt: { gt: now },
    } });
    if (active >= AI_DEVICE_MAX_ACTIVE_PER_MEMBER) throw new AiDeviceError("state_conflict");
    if (!readAiDeviceIntrospectionCredential()) throw new AiDeviceError("unavailable", 1);
    const claimDeadline = Math.min(connection.claimDeadlineAt.getTime(), pair.expiresAt.getTime(), notAfter);
    const writeTime = await aiDeviceNow(tx, fixtureTime);
    if (writeTime.getTime() >= claimDeadline) return { status: "expired" };
    // The conditional-update guard cannot see the caller's transaction, so this
    // is one statement whose own WHERE carries the pre-state.
    const paired = await tx.$executeRaw`UPDATE AiDevicePairing
      SET status = 'claimed', lastPollAt = ${now}, version = version + 1
      WHERE id = ${pair.id} AND status = 'bound' AND version = ${pair.version} AND expiresAt > ${writeTime}`;
    if (paired !== 1) throw new AiDeviceError("state_conflict");
    const activated = await tx.$executeRaw`UPDATE MemberAgentConnection
      SET status = ${SHARED_ACTIVE}, expiresAt = ${expiresAt}, issuedAt = ${now}, version = version + 1, updatedAt = ${now}
      WHERE id = ${connection.id} AND status = ${SHARED_APPROVED} AND resourceType = ${SHARED_BUSINESS_READ_RESOURCE}
        AND version = ${connection.version} AND claimDeadlineAt > ${writeTime}`;
    if (activated !== 1) throw new AiDeviceError("state_conflict");
    const access = mintAiDeviceSecret("access");
    const refresh = mintAiDeviceSecret("refresh");
    await tx.aiDeviceGrant.create({ data: {
      connectionId: connection.id, connectionVersion: connection.version + 1, audience: config.audience,
      accessDigest: access.digest, refreshDigest: refresh.digest, issuedAt: now, expiresAt,
      accessExpiresAt: new Date(now.getTime() + expiresIn * 1000),
      ...generations,
    } });
    await writeAuditLog({
      workspaceId: identity.workspaceId, userId: identity.subjectId, actor: "Shared AI device", actorType: "USER",
      actionType: "SHARED_AI_DEVICE_CLAIMED", targetType: "MemberAgentConnection", targetId: identity.connectionId,
      summary: "领取共享 AI 设备凭据",
      payload: {
        scopes: identity.scopes, destinationPolicyRef: identity.destinationPolicyRef,
        ...(pair.storageClass && { storageClass: pair.storageClass }),
      },
    }, { client: tx });
    // A write that waited on another transaction must not commit a claim
    // that expired while it was waiting.
    if ((await aiDeviceNow(tx, fixtureTime)).getTime() >= claimDeadline) throw new AiDeviceError("state_conflict");
    return {
      status: "claimed", accessToken: access.value, refreshToken: refresh.value, expiresIn, identity,
      // Only a terminal that declared its storage gets the end back, so it can check the cap; others see no new field.
      ...storageAnswer(pair.storageClass, expiresAt),
    };
}

export async function readAiDeviceIdentity(token: string, fixtureTime?: Date): Promise<(AiDeviceIdentity & { exp: number }) | null> {
  if (!readAiDeviceConfig()) return null;
  // A credential exchanged from a personal key is read before its key row, while exchange and revocation lock the
  // key row first: the two orders can deadlock, so a conflicting verification is retried, at most 8 attempts each
  // starting at a random offset like the other key paths (at most about 0.7 s of waiting in all).
  return runWithWriteConflictRetry(jittered(() => db.$transaction((tx) => readAiDeviceIdentityInTransaction(tx, token, fixtureTime), TX)), retries);
}

// Run once per request in the caller's transaction. A caller whose work writes
// (an audit row, a revocation) must run it Serializable so a concurrent
// revocation is ordered with that work. A caller that only reads may use one
// Repeatable Read snapshot: the identity and its dependent reads then come
// from the same snapshot.
export async function readAiDeviceIdentityInTransaction(
  tx: Prisma.TransactionClient, token: string, fixtureTime?: Date,
): Promise<(AiDeviceIdentity & { exp: number }) | null> {
  const config = readAiDeviceConfig();
  if (!config || !aiDeviceSchemas.introspect.shape.token.safeParse(token).success) return null;
  const accessDigest = digestAiDeviceSecret(token);
  const grant = await tx.aiDeviceGrant.findUnique({ where: { accessDigest } });
  const now = await aiDeviceNow(tx, fixtureTime);
  // An access credential exchanged from a personal key lives in its own table
  // and answers the same identity; it is off with the key switch.
  if (!grant) {
    const keyed = await readPersonalKeyAccessIdentity(tx, accessDigest, config.audience, now);
    if (!keyed || keyed.exp * 1000 <= (await aiDeviceNow(tx, fixtureTime)).getTime()) return null;
    return { ...keyed.identity, exp: keyed.exp };
  }
  if (grant.audience !== config.audience || grant.revokedAt || grant.expiresAt <= now || grant.accessExpiresAt <= now) return null;
  const row = await tx.memberAgentConnection.findUnique({ where: { id: grant.connectionId } });
  if (!row || row.status !== SHARED_ACTIVE || row.version !== grant.connectionVersion) return null;
  const standing = await readSharedDeviceStanding(tx, row, config.audience, now);
  if (!standing || !sameGenerations(grant, standing.generations)) return null;
  const exp = Math.floor(Math.min(grant.accessExpiresAt.getTime(), standing.notAfter) / 1000);
  if (exp * 1000 <= (await aiDeviceNow(tx, fixtureTime)).getTime()) return null;
  return { ...standing.identity, exp };
}

export async function findRefreshGrant(tx: Prisma.TransactionClient, digest: string) {
  const current = await tx.aiDeviceGrant.findUnique({ where: { refreshDigest: digest } });
  if (current) return { grant: current, retired: false } as const;
  const history = await tx.aiDeviceRetiredRefresh.findUnique({ where: { digest }, include: { grant: true } });
  return history ? { grant: history.grant, retired: true } as const : null;
}

async function revokeGrantInTx(tx: Prisma.TransactionClient, grant: Grant, now: Date, reason: "device_logout" | "refresh_reuse") {
  if (grant.revokedAt) return;
  const row = await tx.memberAgentConnection.findUnique({ where: { id: grant.connectionId } });
  // Another credential family's grant shares this table; its own revoke path owns it.
  if (row && row.resourceType !== SHARED_BUSINESS_READ_RESOURCE) return;
  await tx.aiDeviceGrant.update({
    where: { id: grant.id, version: grant.version, revokedAt: null },
    data: { revokedAt: now, version: { increment: 1 } },
  });
  if (!row) return;
  if (row.status === SHARED_ACTIVE) {
    await tx.memberAgentConnection.update({
      where: { id: row.id, status: SHARED_ACTIVE, version: row.version },
      data: { status: "revoked", revokedAt: now, revokedByUserId: row.userId, version: { increment: 1 } },
    });
  }
  await writeAuditLog({
    workspaceId: row.workspaceId, userId: row.userId, actor: "Shared AI device", actorType: "USER",
    actionType: "SHARED_AI_DEVICE_REVOKED", targetType: "MemberAgentConnection", targetId: row.id,
    summary: "撤销共享 AI 设备凭据", payload: { reason },
  }, { client: tx });
}

// What a credential family supplies to the shared refresh rotation.
export type RotatingFamily<Identity> = {
  audience: string;
  // The connection's live standing, including its family's own status check.
  standing: (tx: Prisma.TransactionClient, row: Prisma.MemberAgentConnectionGetPayload<object>, now: Date) =>
    Promise<{ identity: Identity; notAfter: number; generations: Generations } | null>;
  ready: () => boolean;
  mint: (kind: "access" | "refresh") => { value: string; digest: string };
  accessTtl: number;
  // When set, a grant not refreshed (or, if never refreshed, not issued) within
  // this many seconds has ended: it refreshes no more and the member pairs again.
  idleSeconds?: number;
  // When set, the grant also ends this many seconds after its issue, read from
  // today's configuration, so a shortened limit applies to issued grants too.
  sessionSeconds?: number;
  revoke: (tx: Prisma.TransactionClient, grant: Grant, now: Date, reason: "refresh_reuse") => Promise<void>;
};

// Rotation never extends a session: the new access credential is capped by the
// grant's own expiry and the family's deadline. A retired refresh credential
// presented again is treated as theft and revokes through the family.
export async function rotateDeviceGrant<Identity>(family: RotatingFamily<Identity>, token: string, fixtureTime?: Date) {
  const digest = digestAiDeviceSecret(token);
  return runWithWriteConflictRetry(() => db.$transaction(async (tx) => {
    const hit = await findRefreshGrant(tx, digest);
    const now = await aiDeviceNow(tx, fixtureTime);
    if (!hit || hit.grant.audience !== family.audience || hit.grant.revokedAt || hit.grant.expiresAt <= now) return null;
    if (hit.retired) {
      // Return (rather than throw) so the revocation and audit commit.
      await family.revoke(tx, hit.grant, now, "refresh_reuse");
      return null;
    }
    const grant = hit.grant;
    if (family.idleSeconds !== undefined &&
      now.getTime() - (grant.lastRefreshAt ?? grant.issuedAt).getTime() >= family.idleSeconds * 1000) return null;
    const absoluteEnd = Math.min(grant.expiresAt.getTime(),
      family.sessionSeconds === undefined ? Infinity : grant.issuedAt.getTime() + family.sessionSeconds * 1000);
    if (absoluteEnd <= now.getTime()) return null;
    if (grant.lastRefreshAt && now.getTime() - grant.lastRefreshAt.getTime() < 10_000) {
      throw new AiDeviceError("rate_limited", Math.max(1, Math.ceil((grant.lastRefreshAt.getTime() + 10_000 - now.getTime()) / 1000)));
    }
    const connection = await tx.memberAgentConnection.findUnique({ where: { id: grant.connectionId } });
    if (!connection || connection.version !== grant.connectionVersion) return null;
    const standing = await family.standing(tx, connection, now);
    if (!standing || !sameGenerations(grant, standing.generations)) return null;
    const { identity, notAfter } = standing;
    if (!family.ready()) throw new AiDeviceError("unavailable", 1);
    const deadline = Math.min(absoluteEnd, notAfter);
    const writeTime = await aiDeviceNow(tx, fixtureTime);
    const expiresIn = Math.min(family.accessTtl, Math.floor((deadline - writeTime.getTime()) / 1000));
    if (expiresIn < 1) return null;
    const access = family.mint("access");
    const refresh = family.mint("refresh");
    await tx.aiDeviceGrant.update({
      where: { id: grant.id, version: grant.version, refreshDigest: digest, revokedAt: null },
      data: {
        accessDigest: access.digest, refreshDigest: refresh.digest, lastRefreshAt: writeTime,
        accessExpiresAt: new Date(writeTime.getTime() + expiresIn * 1000), version: { increment: 1 },
      },
    });
    await tx.aiDeviceRetiredRefresh.create({ data: { digest, grantId: grant.id } });
    if ((await aiDeviceNow(tx, fixtureTime)).getTime() >= deadline) throw new AiDeviceError("state_conflict");
    return { status: "claimed" as const, accessToken: access.value, refreshToken: refresh.value, expiresIn, identity };
  }, TX), retries);
}

export async function refreshAiDevice(token: string, fixtureTime?: Date): Promise<AiDeviceGrantAnswer | null> {
  const config = readAiDeviceConfig();
  if (!config) return null;
  return rotateDeviceGrant<AiDeviceIdentity>({
    audience: config.audience,
    standing: async (tx, row, now) => row.status === SHARED_ACTIVE ? readSharedDeviceStanding(tx, row, config.audience, now) : null,
    ready: () => readAiDeviceIntrospectionCredential() !== null,
    mint: mintAiDeviceSecret,
    accessTtl: AI_DEVICE_ACCESS_TTL,
    revoke: revokeGrantInTx,
  }, token, fixtureTime);
}

export async function revokeAiDevice(token: string, now = new Date()) {
  await runWithWriteConflictRetry(() => db.$transaction(async (tx) => {
    const hit = await findRefreshGrant(tx, digestAiDeviceSecret(token));
    if (hit) await revokeGrantInTx(tx, hit.grant, now, "device_logout");
  }, TX), retries);
}
