import "server-only";

import { randomInt } from "node:crypto";
import { Prisma } from "@prisma/client";
import { insertAuditLog } from "@/lib/audit";
import { hashLoginIdentifier, type FailureLimit } from "@/lib/auth/login-rate-limit";
import { AUTH_SESSION_PROVIDER_TYPES } from "@/lib/auth/provider-seam";
import { db } from "@/lib/db";
import { runWithWriteConflictRetry } from "@/lib/db/conflict-aware-write";
import {
  SeatDeviceAuthError, countCodeEntryFailureInTx, devicePasswordProofMatches, isCodeEntryConflict, openCodeEntryInTx,
  verifyDeviceConfirmationPassword,
} from "@/lib/seat-device/store-authorize";
import { seatDeviceSourceBucket } from "@/lib/seat-device/contract";
import { SHARED_ACTIVE, SHARED_APPROVED, SHARED_BUSINESS_READ_RESOURCE } from "./access-contract";
import { isPersonalKeyScope } from "./personal-key-scopes";
import {
  digestAiDeviceSecret, mintAiDeviceSecret, readAiDeviceIntrospectionCredential, type AiDeviceIdentity,
} from "./device-contract";
import { aiDeviceNow } from "./device-clock";
import {
  PERSONAL_KEY_ACCESS_TTL, PERSONAL_KEY_ACTIVE, PERSONAL_KEY_EXCHANGES_PER_KEY, PERSONAL_KEY_EXCHANGES_PER_SOURCE,
  PERSONAL_KEY_FAILURES_PER_SOURCE_BUCKET, PERSONAL_KEY_FAILURE_LOCK_SECONDS, PERSONAL_KEY_FAILURE_WINDOW_SECONDS,
  PERSONAL_KEY_MAX_ACTIVE_PER_MEMBER, PERSONAL_KEY_MAX_LIVE_TOKENS, PERSONAL_KEY_MAX_TTL_DAYS,
  PERSONAL_KEY_REVOKED, assertReadOnlyKeyScopes, mintPersonalKey, readPersonalKeyConfig, readStoredPersonalKeyScopes,
} from "./personal-key-contract";
import { readSharedDeviceStanding, sharedDeviceStandingSelect } from "./shared-device-standing";

const TX = { isolationLevel: Prisma.TransactionIsolationLevel.Serializable } as const;
const retries = { maxAttempts: 8, retryDelayMs: 50 } as const;

// Each retry after a conflict starts at a random offset, so transactions that collided do not collide again in step.
export function jittered<T>(thunk: () => Promise<T>) {
  let attempt = 0;
  return async () => {
    if (attempt++ > 0) await new Promise((resolve) => setTimeout(resolve, randomInt(0, 50)));
    return thunk();
  };
}
const DAY_MS = 86_400_000;
type KeyRow = Prisma.PersonalAccessKeyGetPayload<object>;
type Generations = { passwordSetAt: Date | null; membershipJoinedAt: Date | null };

export type PersonalKeyErrorCode =
  | "disabled" | "invalid_input" | "forbidden" | "reauthentication_required" | "password_invalid"
  | "rate_limited" | "state_conflict" | "key_limit" | "scope_exceeded" | "not_found" | "unavailable";

export class PersonalKeyError extends Error {
  constructor(readonly code: PersonalKeyErrorCode, readonly retryAfter?: number) {
    super(code);
    this.name = "PersonalKeyError";
  }
}

export const personalKeyErrorStatus: Record<PersonalKeyErrorCode, number> = {
  disabled: 404, invalid_input: 400, forbidden: 403, reauthentication_required: 401, password_invalid: 400,
  rate_limited: 429, state_conflict: 409, key_limit: 409, scope_exceeded: 403, not_found: 404, unavailable: 503,
};

function fromSeatSecurity(error: unknown): never {
  if (error instanceof SeatDeviceAuthError) {
    if (error.code === "rate_limited") throw new PersonalKeyError("rate_limited", error.retryAfterSeconds ?? 1);
    if (error.code === "password_invalid") throw new PersonalKeyError("password_invalid");
    if (error.code === "reauthentication_required") throw new PersonalKeyError("reauthentication_required");
  }
  throw error;
}

// Same comparison as the device grants: an account recovery or a re-joined
// membership ends every credential issued before it.
function sameGenerations(stored: Generations, live: Generations) {
  return stored.membershipJoinedAt !== null &&
    stored.membershipJoinedAt.getTime() === live.membershipJoinedAt?.getTime() &&
    (stored.passwordSetAt?.getTime() ?? null) === (live.passwordSetAt?.getTime() ?? null);
}

// ---------------------------------------------------------------------------
// Standing. Every exchange and every introspection re-reads the key, the
// approval it was generated from, the member, the password and membership
// generations and the workspace policy, so a revocation anywhere refuses the
// very next request.
// ---------------------------------------------------------------------------

// The approval keeps the key alive while it is approved or held by a device,
// and never past the approval's own effective end. Any other phase (revoked,
// rejected, unknown) ends the key at once.
const SOURCE_LIVE_PHASES: ReadonlySet<string> = new Set([SHARED_APPROVED, SHARED_ACTIVE]);
const sourceSelect = { ...sharedDeviceStandingSelect, status: true, claimDeadlineAt: true, expiresAt: true } as const;
type SourceRow = Prisma.MemberAgentConnectionGetPayload<{ select: typeof sourceSelect }>;

// The approval's effective end, in the phase semantics the connection already
// uses: an approval not yet claimed lives until its claim deadline; one held by
// a device lives until the device's absolute expiry (the claim window no longer
// applies once claimed). Missing means the approval cannot carry a key.
function sourceEndpoint(source: Pick<SourceRow, "status" | "claimDeadlineAt" | "expiresAt">): number | null {
  const end = source.status === SHARED_APPROVED ? source.claimDeadlineAt
    : source.status === SHARED_ACTIVE ? source.expiresAt : null;
  return end ? end.getTime() : null;
}

async function readKeyStanding(tx: Prisma.TransactionClient, key: KeyRow, audience: string, now: Date) {
  if (key.family !== SHARED_BUSINESS_READ_RESOURCE || key.status !== PERSONAL_KEY_ACTIVE || key.revokedAt || key.expiresAt <= now) return null;
  const source = await tx.memberAgentConnection.findUnique({ where: { id: key.sourceConnectionId }, select: sourceSelect });
  if (!source || !SOURCE_LIVE_PHASES.has(source.status) || source.resourceType !== key.family
    || source.userId !== key.userId || source.workspaceId !== key.workspaceId || source.membershipId !== key.membershipId
    || source.clientType !== key.clientType || source.destinationPolicyRef !== key.destinationPolicyRef) return null;
  const endpoint = sourceEndpoint(source);
  if (endpoint === null || endpoint <= now.getTime()) return null;
  const standing = await readSharedDeviceStanding(tx, source, audience, now);
  if (!standing || !sameGenerations(key, standing.generations)) return null;
  const scopes = readStoredPersonalKeyScopes(key.scopesJson).filter((scope) => standing.identity.scopes.includes(scope));
  if (scopes.length === 0) return null;
  const identity: AiDeviceIdentity = { ...standing.identity, connectionId: key.id, scopes };
  return { identity, notAfter: Math.min(standing.notAfter, key.expiresAt.getTime(), endpoint), generations: standing.generations };
}

// A key may be generated only from an approval that is itself live now.
async function readGenerationSource(tx: Prisma.TransactionClient, source: SourceRow, audience: string, now: Date) {
  const endpoint = sourceEndpoint(source);
  if (source.resourceType !== SHARED_BUSINESS_READ_RESOURCE || endpoint === null || endpoint <= now.getTime()) return null;
  const standing = await readSharedDeviceStanding(tx, source, audience, now);
  return standing && { ...standing, notAfter: Math.min(standing.notAfter, endpoint) };
}

// For the gateway's introspection: a key's exchanged access credential, or null.
export async function readPersonalKeyAccessIdentity(tx: Prisma.TransactionClient, accessDigest: string, audience: string, now: Date) {
  if (!readPersonalKeyConfig()) return null;
  const token = await tx.personalAccessKeyToken.findUnique({ where: { accessDigest }, include: { key: true } });
  if (!token || token.evictedAt || token.audience !== audience || token.expiresAt <= now || token.key.version !== token.keyVersion) return null;
  const standing = await readKeyStanding(tx, token.key, audience, now);
  if (!standing) return null;
  return { identity: standing.identity, exp: Math.floor(Math.min(token.expiresAt.getTime(), standing.notAfter) / 1000) };
}

// ---------------------------------------------------------------------------
// Website: generate (password re-checked), list, revoke.
// ---------------------------------------------------------------------------

export type PersonalKeyActor = { authSessionId: string; userId: string; workspaceId: string };

async function loadSession(tx: Prisma.TransactionClient, actor: PersonalKeyActor, now: Date, requirePassword: boolean) {
  const session = await tx.authSession.findUnique({
    where: { id: actor.authSessionId },
    select: { userId: true, activeWorkspaceId: true, providerType: true, revokedAt: true, expiresAt: true,
      user: { select: { name: true, passwordSetAt: true } } },
  });
  if (!session || session.userId !== actor.userId || session.revokedAt || session.expiresAt <= now
    || (requirePassword && session.providerType !== AUTH_SESSION_PROVIDER_TYPES.PASSWORD)) {
    throw new PersonalKeyError("reauthentication_required");
  }
  if (session.activeWorkspaceId !== actor.workspaceId) throw new PersonalKeyError("forbidden");
  return session;
}

export type GenerateInput = PersonalKeyActor & {
  sourceConnectionId: string; scopeIds: readonly string[]; ttlDays: number; label: string; password: string; now?: Date;
};

export async function generatePersonalKey(input: GenerateInput) {
  const config = readPersonalKeyConfig();
  if (!config) throw new PersonalKeyError("disabled");
  if (!Number.isInteger(input.ttlDays) || input.ttlDays < 1 || input.ttlDays > PERSONAL_KEY_MAX_TTL_DAYS) {
    throw new PersonalKeyError("invalid_input");
  }
  // Product decision: keys carry read-only scopes only. Asserted in code.
  try {
    assertReadOnlyKeyScopes(SHARED_BUSINESS_READ_RESOURCE, input.scopeIds);
  } catch {
    throw new PersonalKeyError("scope_exceeded");
  }
  const confirmTime = await aiDeviceNow(db, input.now);
  await loadSession(db, input, confirmTime, true);
  // The gateway must be able to introspect what the key will be exchanged for.
  if (!readAiDeviceIntrospectionCredential()) throw new PersonalKeyError("unavailable", 1);
  const proof = await verifyDeviceConfirmationPassword({
    userId: input.userId, authSessionId: input.authSessionId, password: input.password, now: confirmTime, stampSession: false,
  }).catch(fromSeatSecurity);
  const minted = mintPersonalKey();
  const row = await runWithWriteConflictRetry(() => db.$transaction(async (tx) => {
    const now = await aiDeviceNow(tx, input.now);
    const session = await loadSession(tx, input, now, true);
    const source = await tx.memberAgentConnection.findFirst({
      where: { id: input.sourceConnectionId, userId: input.userId, workspaceId: input.workspaceId }, select: sourceSelect,
    });
    const standing = source && await readGenerationSource(tx, source, config.audience, now);
    if (!source || !standing || !source.destinationPolicyRef) throw new PersonalKeyError("forbidden");
    if (!input.scopeIds.every((scope) => standing.identity.scopes.includes(scope))) throw new PersonalKeyError("scope_exceeded");
    // Row lock over the member's keys: two concurrent generations cannot both
    // see one free slot. The loser waits or deadlocks and is retried.
    await tx.$queryRaw`SELECT id FROM PersonalAccessKey WHERE workspaceId = ${input.workspaceId} AND userId = ${input.userId} FOR UPDATE`;
    const held = await tx.personalAccessKey.findMany({
      where: { workspaceId: input.workspaceId, userId: input.userId, status: PERSONAL_KEY_ACTIVE, expiresAt: { gt: now } },
      select: { passwordSetAt: true, membershipJoinedAt: true, sourceConnectionId: true },
    });
    // Keys that can never work again must not reserve the member's slots: those
    // of an earlier password or membership generation, and those whose approval
    // ended (listed as "source_ended", where the member is told to regenerate).
    const sourceIds = [...new Set(held.map((key) => key.sourceConnectionId))];
    const liveSources = new Set((await tx.memberAgentConnection.findMany({
      where: { id: { in: sourceIds } }, select: { id: true, status: true, claimDeadlineAt: true, expiresAt: true },
    })).filter((row) => SOURCE_LIVE_PHASES.has(row.status) && (sourceEndpoint(row) ?? 0) > now.getTime()).map((row) => row.id));
    const counted = held.filter((key) => sameGenerations(key, standing.generations) && liveSources.has(key.sourceConnectionId));
    if (counted.length >= PERSONAL_KEY_MAX_ACTIVE_PER_MEMBER) throw new PersonalKeyError("key_limit");
    // The key never outlives the approval it comes from: with less of the approval left than the chosen days, the
    // key ends with the approval (one with 24 hours left yields a key of at most 24 hours).
    const expiresAt = new Date(Math.min(now.getTime() + input.ttlDays * DAY_MS, standing.notAfter));
    if (expiresAt.getTime() <= now.getTime()) throw new PersonalKeyError("state_conflict");
    if (!devicePasswordProofMatches(proof, input.userId, session.user.passwordSetAt, now)) {
      throw new PersonalKeyError("reauthentication_required");
    }
    const scopes = [...input.scopeIds];
    const created = await tx.personalAccessKey.create({ data: {
      workspaceId: input.workspaceId, userId: input.userId, membershipId: source.membershipId,
      sourceConnectionId: source.id, family: SHARED_BUSINESS_READ_RESOURCE, clientType: source.clientType,
      destinationPolicyRef: source.destinationPolicyRef, label: input.label.trim(), scopesJson: JSON.stringify(scopes),
      keyDigest: minted.digest, keyPrefix: minted.prefix, status: PERSONAL_KEY_ACTIVE,
      passwordSetAt: standing.generations.passwordSetAt, membershipJoinedAt: standing.generations.membershipJoinedAt,
      issuedAt: now, expiresAt,
    } });
    await insertAuditLog({
      workspaceId: input.workspaceId, userId: input.userId, actor: session.user.name, actorType: "USER",
      actionType: "PERSONAL_ACCESS_KEY_CREATED", targetType: "PersonalAccessKey", targetId: created.id,
      summary: "生成个人访问密钥",
      payload: { keyPrefix: created.keyPrefix, scopes, expiresAt: expiresAt.toISOString(), sourceConnectionId: source.id },
    }, { client: tx });
    return created;
  }, TX), retries);
  // The only time the key leaves Core. Never logged, never stored in clear.
  return { key: minted.value, ...serializePersonalKey(row, "active") };
}

// "source_ended": the approval the key came from was revoked, rejected or ran
// out, so the key can never work again; "suspended": anything else in its
// standing (member, password, policy) currently refuses it.
export type PersonalKeyState = "active" | "suspended" | "source_ended" | "expired" | "revoked";

export function serializePersonalKey(row: KeyRow, state: PersonalKeyState) {
  return {
    id: row.id, label: row.label, prefix: row.keyPrefix, clientType: row.clientType,
    scopes: readStoredPersonalKeyScopes(row.scopesJson), state,
    issuedAt: row.issuedAt.toISOString(), expiresAt: row.expiresAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null, revokedAt: row.revokedAt?.toISOString() ?? null,
    hostBound: row.hostDigest !== null,
  };
}

const LIST_LIMIT = 50;

async function readKeyState(tx: Prisma.TransactionClient, row: KeyRow, audience: string, now: Date): Promise<PersonalKeyState> {
  if (row.status === PERSONAL_KEY_REVOKED) return "revoked";
  if (row.expiresAt <= now) return "expired";
  if (await readKeyStanding(tx, row, audience, now)) return "active";
  const source = await tx.memberAgentConnection.findUnique({
    where: { id: row.sourceConnectionId }, select: { status: true, claimDeadlineAt: true, expiresAt: true },
  });
  const endpoint = source && SOURCE_LIVE_PHASES.has(source.status) ? sourceEndpoint(source) : null;
  return endpoint === null || endpoint <= now.getTime() ? "source_ended" : "suspended";
}

// The member's keys in one workspace with their current state, shared by the website and the terminal. Active rows
// come first, so revoked history never pushes a usable key out of the page. `onlyKeyId` narrows it to one key.
export async function readOwnKeys(
  tx: Prisma.TransactionClient, owner: { workspaceId: string; userId: string }, audience: string, now: Date, onlyKeyId?: string,
) {
  const rows = await tx.personalAccessKey.findMany({
    where: { workspaceId: owner.workspaceId, userId: owner.userId, ...(onlyKeyId !== undefined && { id: onlyKeyId }) },
    orderBy: [{ status: "asc" }, { issuedAt: "desc" }, { id: "desc" }], take: LIST_LIMIT,
  });
  const keys = [];
  for (const row of rows) keys.push(serializePersonalKey(row, await readKeyState(tx, row, audience, now)));
  return keys;
}

// The member's own keys in their current workspace, and the approvals they may
// generate a key from now. Never a digest, never a key.
export async function listPersonalKeys(input: PersonalKeyActor & { now?: Date }) {
  const config = readPersonalKeyConfig();
  if (!config) throw new PersonalKeyError("disabled");
  return db.$transaction(async (tx) => {
    const now = await aiDeviceNow(tx, input.now);
    await loadSession(tx, input, now, false);
    const keys = await readOwnKeys(tx, input, config.audience, now);
    const candidates = await tx.memberAgentConnection.findMany({
      where: { workspaceId: input.workspaceId, userId: input.userId, resourceType: SHARED_BUSINESS_READ_RESOURCE,
        status: { in: [SHARED_APPROVED, SHARED_ACTIVE] } },
      select: { ...sourceSelect, deviceLabel: true }, orderBy: { requestedAt: "desc" }, take: LIST_LIMIT,
    });
    const sources = [];
    for (const row of candidates) {
      const standing = await readGenerationSource(tx, row, config.audience, now);
      // Only the scopes a key may carry: anything else would be refused on generation.
      const scopes = standing ? standing.identity.scopes.filter(isPersonalKeyScope) : [];
      if (scopes.length > 0) sources.push({ id: row.id, clientType: row.clientType, deviceLabel: row.deviceLabel, scopes });
    }
    return { keys, sources, maxActive: PERSONAL_KEY_MAX_ACTIVE_PER_MEMBER };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}

// Revoking raises the key's version, so every access credential exchanged from
// it stops at its next introspection, and deletes those credentials outright.
export async function revokePersonalKey(input: PersonalKeyActor & { keyId: string; now?: Date }) {
  if (!readPersonalKeyConfig()) throw new PersonalKeyError("disabled");
  return runWithWriteConflictRetry(jittered(() => db.$transaction(async (tx) => {
    const now = await aiDeviceNow(tx, input.now);
    const session = await loadSession(tx, input, now, false);
    // Locked before it is read, like the exchange, so the two queue on the key row instead of deadlocking.
    await tx.$queryRaw`SELECT id FROM PersonalAccessKey WHERE id = ${input.keyId} AND workspaceId = ${input.workspaceId} AND userId = ${input.userId} FOR UPDATE`;
    const row = await tx.personalAccessKey.findFirst({ where: { id: input.keyId, workspaceId: input.workspaceId, userId: input.userId } });
    if (!row) throw new PersonalKeyError("not_found");
    if (row.status !== PERSONAL_KEY_ACTIVE) throw new PersonalKeyError("state_conflict");
    const revoked = await revokeKeyInTx(tx, row, now, input.userId);
    await insertAuditLog({
      workspaceId: row.workspaceId, userId: input.userId, actor: session.user.name, actorType: "USER",
      actionType: "PERSONAL_ACCESS_KEY_REVOKED", targetType: "PersonalAccessKey", targetId: row.id,
      summary: "吊销个人访问密钥", payload: { keyPrefix: row.keyPrefix, reason: "member_revoked" },
    }, { client: tx });
    return serializePersonalKey(revoked, "revoked");
  }, TX)), retries);
}

export async function revokeKeyInTx(tx: Prisma.TransactionClient, row: KeyRow, now: Date, by: string) {
  // One atomic UPDATE carrying the pre-state: Prisma's updateMany on MySQL drops the predicate from the write, so
  // its count could not prove the key was still active at this version.
  const changed = await tx.$executeRaw`
    UPDATE \`PersonalAccessKey\`
       SET status = ${PERSONAL_KEY_REVOKED}, revokedAt = ${now}, revokedByUserId = ${by}, version = version + 1
     WHERE id = ${row.id} AND status = ${PERSONAL_KEY_ACTIVE} AND version = ${row.version}`;
  if (changed !== 1) throw new PersonalKeyError("state_conflict");
  await tx.personalAccessKeyToken.deleteMany({ where: { keyId: row.id } });
  return tx.personalAccessKey.findUniqueOrThrow({ where: { id: row.id } });
}

// ---------------------------------------------------------------------------
// Exchange: key in, one 900-second shared-read access credential out.
// ---------------------------------------------------------------------------

// Failed presentations per trusted source bucket, in the FailedLoginAttempt
// counters seat and shared AI code entry use (see PERSONAL_KEY_FAILURES_PER_SOURCE_BUCKET).
// A working credential never fails, so it is never counted and a locked bucket
// still serves it: a shared exit keeps working while one of its hosts retries a
// dead key. The lock changes only how a failure is answered: every unknown or
// unusable credential from a locked bucket gets the same rate_limited answer,
// so the answer tells nothing about which credentials exist. The count is
// written after the refusal (and any revocation it made) committed, in its own
// transaction, and the request is answered only once it is written: a failed
// write fails the request. Without a trusted source there is no bucket and
// nothing is counted, as for code entry: one shared counter would let any
// caller lock everyone out.
const SOURCE_FAILURE_LIMIT: FailureLimit = {
  windowMs: PERSONAL_KEY_FAILURE_WINDOW_SECONDS * 1000,
  maxAttempts: PERSONAL_KEY_FAILURES_PER_SOURCE_BUCKET,
  lockMs: PERSONAL_KEY_FAILURE_LOCK_SECONDS * 1000,
};

export function personalKeyFailureKeys(surface: "exchange" | "terminal", source: string | null | undefined) {
  const bucket = source ? seatDeviceSourceBucket(source) : null;
  return bucket ? [{ identifierHash: hashLoginIdentifier(`personal-key-${surface}:ip:${bucket}`), limit: SOURCE_FAILURE_LIMIT }] : [];
}

const failureRetries = { ...retries, isConflict: isCodeEntryConflict } as const;

// Counts one refused presentation; throws rate_limited while the bucket is locked.
export async function countPersonalKeyRefusal(keys: ReturnType<typeof personalKeyFailureKeys>, fixtureNow?: Date) {
  if (keys.length === 0) return;
  const identifierHashes = keys.map((key) => key.identifierHash);
  // The counter row exists before the counting transaction starts (an empty window from now; an existing row is left
  // as it is), so the transaction can take its write lock first. A shared read followed by the write would let two
  // concurrent refusals each hold a shared lock and deadlock when both upgrade it.
  const opened = await aiDeviceNow(db, fixtureNow);
  await db.failedLoginAttempt.createMany({
    data: identifierHashes.map((identifierHash) => ({ identifierHash, attemptCount: 0, windowStartedAt: opened })),
    skipDuplicates: true,
  });
  const lockedFor = await runWithWriteConflictRetry(jittered(() => db.$transaction(async (tx) => {
    const now = await aiDeviceNow(tx, fixtureNow);
    await tx.$queryRaw`SELECT id FROM FailedLoginAttempt WHERE identifierHash IN (${Prisma.join(identifierHashes)}) ORDER BY identifierHash FOR UPDATE`;
    let counters: Awaited<ReturnType<typeof openCodeEntryInTx>>;
    try {
      counters = await openCodeEntryInTx(tx, keys, now);
    } catch (error) {
      if (error instanceof SeatDeviceAuthError && error.code === "rate_limited") return error.retryAfterSeconds ?? 1;
      throw error;
    }
    await countCodeEntryFailureInTx(tx, keys, counters, now);
    return 0;
  }, TX)), failureRetries);
  if (lockedFor > 0) throw new PersonalKeyError("rate_limited", lockedFor);
}

export type PersonalKeyExchangeAnswer = {
  status: "issued";
  accessToken: string;
  expiresIn: number;
  keyExpiresAt: string;
  identity: AiDeviceIdentity;
};

export async function exchangePersonalKey(
  input: { key: string; hostDigest: string; source?: string | null; now?: Date },
): Promise<PersonalKeyExchangeAnswer | null> {
  const config = readPersonalKeyConfig();
  if (!config) throw new PersonalKeyError("disabled");
  if (!readAiDeviceIntrospectionCredential()) throw new PersonalKeyError("unavailable", 1);
  const keyDigest = digestAiDeviceSecret(input.key);
  const bucket = (input.source && seatDeviceSourceBucket(input.source)) || "unknown";
  const sourceDigest = digestAiDeviceSecret(`personal-key-source:${bucket}`);
  const failureKeys = personalKeyFailureKeys("exchange", input.source);
  const answer = await runWithWriteConflictRetry(jittered(() => db.$transaction(async (tx): Promise<PersonalKeyExchangeAnswer | null> => {
    const now = await aiDeviceNow(tx, input.now);
    // The key row is locked before it is read: concurrent exchanges and revocations of one key queue here instead of
    // each taking a shared lock and deadlocking when they upgrade it. Exchange and revocation take this lock first;
    // verifying an exchanged credential reads the credential row before the key row and is retried on a deadlock.
    await tx.$queryRaw`SELECT id FROM PersonalAccessKey WHERE keyDigest = ${keyDigest} FOR UPDATE`;
    const row = await tx.personalAccessKey.findUnique({ where: { keyDigest } });
    if (!row) return null;
    // The first exchange binds the key to its host. A different host later
    // means the key was copied: refuse and revoke (returned, so it commits).
    if (row.hostDigest !== null && row.hostDigest !== input.hostDigest) {
      if (row.status === PERSONAL_KEY_ACTIVE) {
        await revokeKeyInTx(tx, row, now, row.userId);
        await insertAuditLog({
          workspaceId: row.workspaceId, userId: row.userId, actor: "Personal access key", actorType: "USER",
          actionType: "PERSONAL_ACCESS_KEY_REVOKED", targetType: "PersonalAccessKey", targetId: row.id,
          summary: "吊销个人访问密钥", payload: { keyPrefix: row.keyPrefix, reason: "host_mismatch" },
        }, { client: tx });
      }
      return null;
    }
    const standing = await readKeyStanding(tx, row, config.audience, now);
    if (!standing) return null;
    // Retained rows (evicted ones included) until expiry are the exchange budget,
    // the same way pairing keeps spent rows so cancelling cannot evade its budget.
    await tx.personalAccessKeyToken.deleteMany({ where: { keyId: row.id, expiresAt: { lte: now } } });
    const fromSource = await tx.personalAccessKeyToken.count({ where: { keyId: row.id, sourceDigest } });
    const fromKey = await tx.personalAccessKeyToken.count({ where: { keyId: row.id } });
    if (fromSource >= PERSONAL_KEY_EXCHANGES_PER_SOURCE || fromKey >= PERSONAL_KEY_EXCHANGES_PER_KEY) {
      const oldest = await tx.personalAccessKeyToken.findFirst({
        where: fromSource >= PERSONAL_KEY_EXCHANGES_PER_SOURCE ? { keyId: row.id, sourceDigest } : { keyId: row.id },
        orderBy: { expiresAt: "asc" }, select: { expiresAt: true },
      });
      throw new PersonalKeyError("rate_limited", Math.max(1, Math.ceil(((oldest?.expiresAt ?? now).getTime() - now.getTime()) / 1000)));
    }
    // Every command line is a new process with no cached credential: a full key
    // evicts its oldest live credential instead of refusing, so live access
    // stays bounded at four.
    const live = await tx.personalAccessKeyToken.findMany({
      where: { keyId: row.id, evictedAt: null }, select: { accessDigest: true }, orderBy: [{ issuedAt: "asc" }, { accessDigest: "asc" }],
    });
    for (const stale of live.slice(0, Math.max(0, live.length - PERSONAL_KEY_MAX_LIVE_TOKENS + 1))) {
      await tx.$executeRaw`
        UPDATE \`PersonalAccessKeyToken\` SET evictedAt = ${now}
         WHERE accessDigest = ${stale.accessDigest} AND evictedAt IS NULL`;
    }
    const writeTime = await aiDeviceNow(tx, input.now);
    const expiresIn = Math.min(PERSONAL_KEY_ACCESS_TTL, Math.floor((standing.notAfter - writeTime.getTime()) / 1000));
    if (expiresIn < 1) return null;
    const access = mintAiDeviceSecret("access");
    await tx.personalAccessKeyToken.create({ data: {
      accessDigest: access.digest, keyId: row.id, keyVersion: row.version, audience: config.audience, sourceDigest,
      issuedAt: writeTime, expiresAt: new Date(writeTime.getTime() + expiresIn * 1000),
    } });
    // Native UPDATEs carrying the pre-state (see revokeKeyInTx). The first
    // exchange binds the host only while no host is bound yet.
    const touched = row.hostDigest === null
      ? await tx.$executeRaw`
        UPDATE \`PersonalAccessKey\` SET lastUsedAt = ${writeTime}, hostDigest = ${input.hostDigest}
         WHERE id = ${row.id} AND version = ${row.version} AND status = ${PERSONAL_KEY_ACTIVE} AND hostDigest IS NULL`
      : await tx.$executeRaw`
        UPDATE \`PersonalAccessKey\` SET lastUsedAt = ${writeTime}
         WHERE id = ${row.id} AND version = ${row.version} AND status = ${PERSONAL_KEY_ACTIVE} AND hostDigest = ${row.hostDigest}`;
    if (touched !== 1) throw new PersonalKeyError("state_conflict");
    if (row.hostDigest === null) {
      await insertAuditLog({
        workspaceId: row.workspaceId, userId: row.userId, actor: "Personal access key", actorType: "USER",
        actionType: "PERSONAL_ACCESS_KEY_HOST_BOUND", targetType: "PersonalAccessKey", targetId: row.id,
        summary: "个人访问密钥首次使用并绑定主机", payload: { keyPrefix: row.keyPrefix },
      }, { client: tx });
    }
    return {
      status: "issued", accessToken: access.value, expiresIn,
      keyExpiresAt: row.expiresAt.toISOString(), identity: standing.identity,
    };
  }, TX)), retries);
  if (answer) return answer;
  // Every unusable key gets the same answer, given only once its count is written.
  await countPersonalKeyRefusal(failureKeys, input.now);
  return null;
}
