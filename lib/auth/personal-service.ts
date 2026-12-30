import "server-only";
import type { Prisma } from "@prisma/client";
import { isWorkspaceAllowedForDeployment } from "@/lib/auth/deployment-entry";
import { AUTH_SESSION_PROVIDER_TYPES } from "@/lib/auth/provider-seam";
import { isSeatDeviceWorkspaceEnabled } from "@/lib/seat-device/contract";
import { hasPersonalSeatResolver } from "@/lib/seat-device/personal-identity";
import { classifyBusinessActionAccessToken, type BusinessActionCaller } from "@/lib/ai-device/business-action-device";
import { businessSessionEnd, readBusinessActionConfig, readBusinessActionPolicy, readStoredBusinessActionApproval } from "@/lib/ai-device/business-action-contract";
import { aiDeviceNow } from "@/lib/ai-device/device-clock";

type Tx = Prisma.TransactionClient;
type Owner = Readonly<{ userId: string; workspaceId: string; membershipId: string }>;
type Principal = Pick<Owner, "userId" | "workspaceId">;
type Live = Owner & { owner: string | null; role: string; status: string; accessScope: string | null;
  slug: string; systemKey: string | null; featureFlagsJson: string | null; joinedAt: Date; passwordSetAt: Date | null };
const valid = (s: unknown): s is string => typeof s === "string" && s.length > 0 && s.length <= 191;
const inTx = (tx: Tx) => !!tx && !("$transaction" in tx);
const direct = (actor: object) => !["sessionId", "actingRegistrationId", "actingTargetWorkspaceId",
  "pinnedTargetWorkspaceId", "cookie", "authorization"].some(k => k in actor);
const principal = ({ userId, workspaceId, membershipId }: Owner) => Object.freeze({ userId, workspaceId, membershipId });

// Read all members, including inactive ones. The original single-member invariant
// must still hold. Do not return the workspace policy or generation snapshots.
async function ownerRow(tx: Tx, who: Principal) {
  if (!inTx(tx) || !valid(who?.workspaceId) || !valid(who.userId)) return null;
  const rows = await tx.$queryRaw<Live[]>`SELECT w.personalOwnerUserId AS owner,w.slug,w.systemKey,w.featureFlagsJson,
    m.id AS membershipId,m.userId,m.workspaceId,m.status,m.role,m.accessScope,m.joinedAt,u.passwordSetAt
    FROM Workspace w JOIN Membership m ON m.workspaceId=w.id JOIN User u ON u.id=w.personalOwnerUserId
    WHERE w.id=${who.workspaceId} AND w.status='ACTIVE' AND u.phoneVerifiedAt IS NOT NULL AND u.phone<>''
    LIMIT 2 FOR SHARE`;
  const r = rows[0];
  if (rows.length !== 1 || r.workspaceId !== who.workspaceId || r.owner !== who.userId || r.userId !== who.userId ||
      r.status !== "ACTIVE" || r.role !== "OWNER" || r.accessScope !== null || !valid(r.membershipId) ||
      !isWorkspaceAllowedForDeployment(r)) return null;
  return r;
}

// A standing check for an already authenticated service. Never a login or a grant.
export async function readPersonalOwnerInTransaction(tx: Tx, who: Owner) {
  const r = await ownerRow(tx, who);
  return r && r.membershipId === who.membershipId ? principal(r) : null;
}

export async function readPersonalPasswordOwner(tx: Tx, sessionKey: string) {
  if (!inTx(tx) || !sessionKey) return null;
  const { readPasswordSessionForService } = await import("@/lib/auth/session");
  const s = await readPasswordSessionForService(sessionKey, tx);
  if (!s || s.role !== "OWNER") return null;
  const r = await ownerRow(tx, s);
  if (!r) return null;
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM AuthSession
    WHERE id=${s.sessionId} AND sessionKeyHash=${s.sessionKeyHash} AND userId=${r.userId}
    AND providerType=${AUTH_SESSION_PROVIDER_TYPES.PASSWORD} AND activeWorkspaceId=${r.workspaceId}
    AND revokedAt IS NULL AND expiresAt>UTC_TIMESTAMP(3) FOR SHARE`;
  return rows.length === 1 && rows[0].id === s.sessionId ? principal(r) : null;
}

type Device = Principal & { channel: string; deviceId: string; deviceTokenHash: string };
// Only after device classification, the host's route check and its active seat
// lookup. The expected pin comes from that lookup. This read cannot set a pin.
export async function recheckPersonalDevice(tx: Tx, actor: Device, expectedPin: string) {
  if (actor?.channel !== "seat_desktop" || !direct(actor) || !valid(expectedPin) || !valid(actor.deviceId) ||
      !/^[a-f0-9]{64}$/.test(actor.deviceTokenHash) || !hasPersonalSeatResolver()) return null;
  const r = await ownerRow(tx, actor);
  if (!r || !isSeatDeviceWorkspaceEnabled(r.featureFlagsJson)) return null;
  const rows = await tx.$queryRaw<{ id: string; version: number; audiencePin: string; membershipId: string }[]>`
    SELECT id,version,audiencePin,membershipId FROM SeatDeviceAuthorization
    WHERE id=${actor.deviceId} AND clientType='seat_desktop' AND status='active' AND revokedAt IS NULL
    AND workspaceId=${r.workspaceId} AND userId=${r.userId} AND decidedByUserId=${r.userId}
    AND membershipId=${r.membershipId} AND decidedAt>=${r.joinedAt} AND userPasswordSetAt <=> ${r.passwordSetAt}
    AND expiresAt>UTC_TIMESTAMP(3) AND ((accessTokenHash=${actor.deviceTokenHash} AND accessExpiresAt>UTC_TIMESTAMP(3))
      OR (previousAccessTokenHash=${actor.deviceTokenHash} AND previousAccessExpiresAt>UTC_TIMESTAMP(3))) FOR SHARE`;
  const d = rows[0];
  if (rows.length !== 1 || d.id !== actor.deviceId || d.membershipId !== r.membershipId || d.audiencePin !== expectedPin) return null;
  return Object.freeze({ ...principal(r), deviceId: d.id, version: d.version });
}

// Keep the original classifier behind the existing route resolver. An actor
// assembled from fields, a stale classification or one from another tx cannot
// substitute for the original request's recheck. Only a single-use, transaction-local classification is retained.
const checked = new WeakMap<object, { tx: Tx; verified: BusinessActionCaller }>();
export async function classifyPersonalOperator(value: string, options: { client?: Tx } = {}) {
  const result = await classifyBusinessActionAccessToken(value, { client: options.client });
  if (!result.ok) return result;
  const identity = Object.freeze({ ok: true as const, userId: result.userId, workspaceId: result.workspaceId,
    connectionId: result.connectionId, scopes: Object.freeze([...result.scopes]) });
  if (options.client && inTx(options.client)) checked.set(identity, { tx: options.client, verified: result });
  return identity;
}

type Operator = Principal & { channel: string; connectionId: string; capability: string;
  scopes: readonly string[]; recheck: (client: Tx) => Promise<unknown> };
export async function recheckPersonalOperator(tx: Tx, actor: Operator, capability: string) {
  const cfg = readBusinessActionConfig();
  if (!inTx(tx) || !cfg || actor?.channel !== "cli" || !direct(actor) || !valid(capability) ||
      actor.capability !== capability || actor.scopes?.length !== 1 || actor.scopes[0] !== capability ||
      typeof actor.recheck !== "function") return null;
  const identity = await actor.recheck(tx);
  if (!identity || typeof identity !== "object") return null;
  const stamp = checked.get(identity);
  checked.delete(identity);
  if (!stamp || stamp.tx !== tx) return null;
  const c = stamp.verified;
  if (c.externalScope !== null || c.userId !== actor.userId || c.workspaceId !== actor.workspaceId ||
      c.connectionId !== actor.connectionId || c.scopes.length !== 1 || c.scopes[0] !== capability) return null;
  const rows = await tx.$queryRaw<{ id: string; grantId: string; version: number; grantVersion: number;
    membershipJoinedAt: Date; passwordSetAt: Date | null; scopesJson: string;
    issuedAt: Date; lastRefreshAt: Date | null; expiresAt: Date }[]>`
    SELECT a.id,g.id AS grantId,a.version,g.version AS grantVersion,g.membershipJoinedAt,g.passwordSetAt,
      a.scopesJson,g.issuedAt,g.lastRefreshAt,g.expiresAt
    FROM MemberAgentConnection a JOIN AiDeviceGrant g ON g.connectionId=a.id
    WHERE a.id=${c.connectionId} AND a.clientType='operator_cli' AND a.resourceType='business_action'
    AND a.status='action_approved' AND a.revokedAt IS NULL AND a.claimDeadlineAt>UTC_TIMESTAMP(3)
    AND a.workspaceId=${c.workspaceId} AND a.userId=${c.userId} AND a.membershipId=${c.membershipId}
    AND g.id=${c.grantId} AND g.connectionVersion=a.version AND g.revokedAt IS NULL
    AND g.accessDigest=${c.accessDigest} AND g.audience=${cfg.audience}
    AND g.accessExpiresAt>UTC_TIMESTAMP(3) AND g.expiresAt>UTC_TIMESTAMP(3) FOR SHARE`;
  const pair = rows[0];
  if (rows.length !== 1 || pair.id !== c.connectionId || pair.grantId !== c.grantId) return null;
  const r = await ownerRow(tx, c);
  if (!r || r.membershipId !== c.membershipId || r.joinedAt.getTime() !== pair.membershipJoinedAt?.getTime() ||
      r.passwordSetAt?.getTime() !== pair.passwordSetAt?.getTime() ||
      !readBusinessActionPolicy(r.featureFlagsJson)?.capabilities.includes(capability)) return null;
  const approval = readStoredBusinessActionApproval(pair.scopesJson);
  const now = await aiDeviceNow(tx);
  if (!approval || approval.externalScope !== null || approval.capabilities.length !== 1 ||
      approval.capabilities[0] !== capability || !(c.expiresAt > now) || !(businessSessionEnd(pair, cfg) > now)) return null;
  return Object.freeze({ ok: true as const, ...principal(r), externalScope: null, scopes: Object.freeze([capability]),
    connectionId: pair.id, grantId: pair.grantId, connectionVersion: pair.version, grantVersion: pair.grantVersion,
    expiresAt: new Date(c.expiresAt) });
}
