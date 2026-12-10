import "server-only";

import { Prisma } from "@prisma/client";
import { writeAuditLog } from "@/lib/audit";
import { db } from "@/lib/db";
import { runWithWriteConflictRetry } from "@/lib/db/conflict-aware-write";
import { OPERATOR_CLI_CLIENT_TYPE } from "@/lib/member-mcp/client-types";
import { decideDevicePairing, lookupDevicePairing, type PairingFamily } from "./binding";
import {
  ACTION_APPROVED,
  BUSINESS_ACTION_ACCESS_TTL,
  BUSINESS_ACTION_RESOURCE,
  BUSINESS_ACTION_SESSION_TTL,
  grantedBusinessCapabilities,
  mintBusinessActionSecret,
  readBusinessActionConfig,
  readBusinessActionPolicy,
  readStoredBusinessActionScopes,
} from "./business-action-contract";
import { AI_DEVICE_POLL_INTERVAL, digestAiDeviceSecret } from "./device-contract";
import { aiDeviceNow } from "./device-clock";
import { sameGenerations } from "./grants";
import { AiDeviceError, createDevicePairing } from "./pairing";
import { readDeviceMemberStanding } from "./shared-device-standing";

const TX = { isolationLevel: Prisma.TransactionIsolationLevel.Serializable } as const;
const retries = { maxAttempts: 8, retryDelayMs: 50 } as const;
type ConnectionRow = Prisma.MemberAgentConnectionGetPayload<object>;

export type BusinessActionIdentity = {
  subjectId: string;
  membershipId: string;
  workspaceId: string;
  connectionId: string;
  audience: string;
  scopes: readonly string[];
};

// What a business-action credential needs from its connection at this moment:
// an approval still in force, the same active internal membership, and the
// capabilities both approved and still offered by the workspace.
export async function readBusinessActionStanding(tx: Prisma.TransactionClient, row: ConnectionRow, audience: string, now: Date) {
  if (row.resourceType !== BUSINESS_ACTION_RESOURCE || row.clientType !== OPERATOR_CLI_CLIENT_TYPE
    || row.status !== ACTION_APPROVED || !row.claimDeadlineAt || row.claimDeadlineAt <= now) return null;
  const member = await readDeviceMemberStanding(tx, row);
  const policy = member && readBusinessActionPolicy(member.featureFlagsJson);
  const scopes = policy ? grantedBusinessCapabilities(readStoredBusinessActionScopes(row.scopesJson), policy) : [];
  if (!member || scopes.length === 0) return null;
  const identity: BusinessActionIdentity = {
    subjectId: row.userId, membershipId: row.membershipId, workspaceId: row.workspaceId,
    connectionId: row.id, audience, scopes,
  };
  return { identity, notAfter: row.claimDeadlineAt.getTime(), generations: member.generations };
}

export async function requestBusinessActionPairing(input: { deviceLabel: string; source: string | null; now?: Date }) {
  const config = readBusinessActionConfig();
  if (!config) throw new AiDeviceError("disabled");
  return createDevicePairing(config, () => mintBusinessActionSecret("poll"), { ...input, clientType: OPERATOR_CLI_CLIENT_TYPE });
}

const BUSINESS_ACTION: PairingFamily = {
  config: readBusinessActionConfig,
  async approved(tx, row, audience, now) {
    const standing = await readBusinessActionStanding(tx, row, audience, now);
    return standing && { ...standing, approvalDeadline: new Date(standing.notAfter) };
  },
  // The business site reads these credentials in process; no introspection peer.
  bindReady: () => true,
  audit: {
    bound: "BUSINESS_ACTION_DEVICE_BOUND", rejected: "BUSINESS_ACTION_DEVICE_REJECTED",
    boundSummary: "确认业务操作终端配对", rejectedSummary: "拒绝业务操作终端配对",
  },
};

type BindingInput = Parameters<typeof lookupDevicePairing>[1];

export function lookupBusinessActionPairing(input: BindingInput) {
  return lookupDevicePairing(BUSINESS_ACTION, input);
}

export function bindBusinessActionPairing(input: BindingInput & { pairingId: string; password: string }) {
  return decideDevicePairing(BUSINESS_ACTION, input, { kind: "bind", password: input.password });
}

export function rejectBusinessActionPairing(input: BindingInput & { pairingId: string }) {
  return decideDevicePairing(BUSINESS_ACTION, input, { kind: "reject" });
}

export type BusinessActionGrantAnswer = {
  status: "claimed";
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  identity: BusinessActionIdentity;
};

type Claim = BusinessActionGrantAnswer | { status: "pending" | "expired" | "cancelled" };

// One live session per approval. The approval is not consumed: once a session
// has ended (expired or logged out) a new password-confirmed pairing replaces
// its grant row, and the ended session's tokens can never match again.
export async function claimBusinessActionDevice(pollSecret: string, fixtureTime?: Date): Promise<Claim> {
  const config = readBusinessActionConfig();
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
    if (pair.status !== "bound" || !pair.boundConnectionId) return { status: "expired" };
    const connection = await tx.memberAgentConnection.findUnique({ where: { id: pair.boundConnectionId } });
    const standing = connection && connection.version === pair.boundVersion && connection.clientType === pair.clientType
      ? await readBusinessActionStanding(tx, connection, config.audience, now) : null;
    if (!connection || !standing || !sameGenerations(pair, standing.generations)) return { status: "expired" };
    const previous = await tx.aiDeviceGrant.findUnique({ where: { connectionId: connection.id } });
    if (previous && !previous.revokedAt && previous.expiresAt > now) throw new AiDeviceError("state_conflict");
    const expiresAt = new Date(Math.min(pair.createdAt.getTime() + BUSINESS_ACTION_SESSION_TTL * 1000, standing.notAfter));
    const expiresIn = Math.min(BUSINESS_ACTION_ACCESS_TTL, Math.floor((expiresAt.getTime() - now.getTime()) / 1000));
    if (expiresIn < 1) return { status: "expired" };
    const claimDeadline = Math.min(pair.expiresAt.getTime(), standing.notAfter);
    const writeTime = await aiDeviceNow(tx, fixtureTime);
    if (writeTime.getTime() >= claimDeadline) return { status: "expired" };
    const paired = await tx.aiDevicePairing.updateMany({
      where: { id: pair.id, status: "bound", version: pair.version, expiresAt: { gt: writeTime } },
      data: { status: "claimed", lastPollAt: now, version: { increment: 1 } },
    });
    if (paired.count !== 1) throw new AiDeviceError("state_conflict");
    // Its retired refresh digests go with it (cascade).
    if (previous) await tx.aiDeviceGrant.delete({ where: { id: previous.id, version: previous.version } });
    const access = mintBusinessActionSecret("access");
    const refresh = mintBusinessActionSecret("refresh");
    await tx.aiDeviceGrant.create({ data: {
      connectionId: connection.id, connectionVersion: connection.version, audience: config.audience,
      accessDigest: access.digest, refreshDigest: refresh.digest, issuedAt: now, expiresAt,
      accessExpiresAt: new Date(now.getTime() + expiresIn * 1000), ...standing.generations,
    } });
    const { identity } = standing;
    await writeAuditLog({
      workspaceId: identity.workspaceId, userId: identity.subjectId, actor: "Operator terminal", actorType: "USER",
      actionType: "BUSINESS_ACTION_DEVICE_CLAIMED", targetType: "MemberAgentConnection", targetId: identity.connectionId,
      summary: "领取业务操作终端凭据", payload: { scopes: identity.scopes, replacedEndedSession: previous !== null },
    }, { client: tx });
    // A write that waited on another transaction must not commit a claim
    // that expired while it was waiting.
    if ((await aiDeviceNow(tx, fixtureTime)).getTime() >= claimDeadline) throw new AiDeviceError("state_conflict");
    return { status: "claimed", accessToken: access.value, refreshToken: refresh.value, expiresIn, identity };
  }, TX), retries);
}
