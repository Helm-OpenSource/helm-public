import "server-only";

import { Prisma } from "@prisma/client";
import { writeAuditLog } from "@/lib/audit";
import { AUTH_SESSION_PROVIDER_TYPES } from "@/lib/auth/provider-seam";
import { db } from "@/lib/db";
import { hashSeatDevicePairingCode } from "@/lib/seat-device/contract";
import {
  SeatDeviceAuthError, codeEntryKeys, countCodeEntryFailureInTx, devicePasswordProofMatches,
  isCodeEntryConflict, openCodeEntryInTx, retried, verifyDeviceConfirmationPassword,
} from "@/lib/seat-device/store-authorize";
import { SHARED_APPROVED } from "./access-contract";
import { readAiDeviceConfig, readAiDeviceIntrospectionCredential } from "./device-contract";
import { aiDeviceNow } from "./device-clock";
import { readSharedDeviceStanding } from "./shared-device-standing";
import { AiDeviceError } from "./pairing";

const TX = { isolationLevel: Prisma.TransactionIsolationLevel.Serializable } as const;
type BindingInput = {
  authSessionId: string;
  userId: string;
  workspaceId: string;
  connectionId: string;
  userCode: string;
  source: string | null;
  now?: Date;
};

async function loadPasswordSession(tx: Prisma.TransactionClient, input: BindingInput, now: Date) {
  const session = await tx.authSession.findUnique({
    where: { id: input.authSessionId },
    select: {
      userId: true, activeWorkspaceId: true, providerType: true, revokedAt: true, expiresAt: true,
      user: { select: { name: true, passwordSetAt: true } },
    },
  });
  if (!session || session.userId !== input.userId || session.revokedAt || session.expiresAt <= now ||
    session.providerType !== AUTH_SESSION_PROVIDER_TYPES.PASSWORD) throw new AiDeviceError("reauthentication_required");
  if (session.activeWorkspaceId !== input.workspaceId) throw new AiDeviceError("forbidden");
  return session;
}

async function loadApprovedConnection(tx: Prisma.TransactionClient, input: BindingInput, audience: string, now: Date) {
  const row = await tx.memberAgentConnection.findFirst({
    where: { id: input.connectionId, userId: input.userId, workspaceId: input.workspaceId },
  });
  if (!row || row.status !== SHARED_APPROVED || !row.claimDeadlineAt || row.claimDeadlineAt <= now) {
    throw new AiDeviceError("forbidden");
  }
  const standing = await readSharedDeviceStanding(tx, row, audience, now);
  if (!standing) throw new AiDeviceError("forbidden");
  return { row, approvalDeadline: row.claimDeadlineAt, ...standing };
}

function fromSeatSecurity(error: unknown): never {
  if (error instanceof SeatDeviceAuthError) {
    if (error.code === "rate_limited") throw new AiDeviceError("rate_limited", error.retryAfterSeconds ?? 1);
    if (error.code === "password_invalid") throw new AiDeviceError("password_invalid");
    if (error.code === "reauthentication_required") throw new AiDeviceError("reauthentication_required");
  }
  throw error;
}

export async function lookupAiDevicePairing(input: BindingInput) {
  const config = readAiDeviceConfig();
  if (!config) throw new AiDeviceError("disabled");
  const keys = codeEntryKeys(input.userId, input.source, "shared-ai-code");
  const digest = hashSeatDevicePairingCode(input.userCode);
  const result = await retried(() => db.$transaction(async (tx) => {
    const now = await aiDeviceNow(tx, input.now);
    await loadPasswordSession(tx, input, now);
    const { row, identity } = await loadApprovedConnection(tx, input, config.audience, now);
    const counters = await openCodeEntryInTx(tx, keys, now);
    const pair = digest && await tx.aiDevicePairing.findUnique({ where: { codeDigest: digest } });
    if (!pair || pair.status !== "pending" || pair.expiresAt <= now || pair.audience !== config.audience || pair.clientType !== row.clientType) {
      await countCodeEntryFailureInTx(tx, keys, counters, now);
      return null;
    }
    return {
      pairingId: pair.id, connectionId: row.id, clientType: pair.clientType,
      deviceLabel: pair.deviceLabel, requestedAt: pair.createdAt.toISOString(),
      workspaceId: row.workspaceId, scopes: identity.scopes, destinationPolicyRef: identity.destinationPolicyRef,
    };
  }, TX), "rate_limited", isCodeEntryConflict).catch(fromSeatSecurity);
  if (!result) throw new AiDeviceError("pairing_code_invalid");
  return result;
}

type DecisionInput = BindingInput & { pairingId: string };

export function bindAiDevicePairing(input: DecisionInput & { password: string }) {
  return decideAiDevicePairing(input, { kind: "bind", password: input.password });
}

export function rejectAiDevicePairing(input: DecisionInput) {
  return decideAiDevicePairing(input, { kind: "reject" });
}

async function decideAiDevicePairing(input: DecisionInput, decision: { kind: "bind"; password: string } | { kind: "reject" }) {
  const config = readAiDeviceConfig();
  if (!config) throw new AiDeviceError("disabled");
  const confirmTime = await aiDeviceNow(db, input.now);
  await loadPasswordSession(db, input, confirmTime);
  if (decision.kind === "bind" && !readAiDeviceIntrospectionCredential()) throw new AiDeviceError("unavailable", 1);
  const proof = decision.kind === "bind" ? await verifyDeviceConfirmationPassword({
    userId: input.userId, password: decision.password, now: confirmTime,
  }).catch(fromSeatSecurity) : null;
  const keys = codeEntryKeys(input.userId, input.source, "shared-ai-code");
  const digest = hashSeatDevicePairingCode(input.userCode);
  const bound = await retried(() => db.$transaction(async (tx) => {
    const now = await aiDeviceNow(tx, input.now);
    const session = await loadPasswordSession(tx, input, now);
    const { row, identity, generations, notAfter, approvalDeadline } = await loadApprovedConnection(tx, input, config.audience, now);
    const counters = await openCodeEntryInTx(tx, keys, now);
    const pair = digest && await tx.aiDevicePairing.findUnique({ where: { codeDigest: digest } });
    if (!pair || pair.id !== input.pairingId || pair.status !== "pending" ||
      pair.expiresAt <= now || pair.audience !== config.audience || pair.clientType !== row.clientType) {
      await countCodeEntryFailureInTx(tx, keys, counters, now);
      return null;
    }
    const writeTime = await aiDeviceNow(tx, input.now);
    const deadline = Math.min(pair.expiresAt.getTime(), approvalDeadline.getTime(), session.expiresAt.getTime(), notAfter);
    if (writeTime.getTime() >= deadline) throw new AiDeviceError("state_conflict");
    if (decision.kind === "bind" && !devicePasswordProofMatches(proof, input.userId, session.user.passwordSetAt, writeTime)) {
      throw new AiDeviceError("reauthentication_required");
    }
    const status = decision.kind === "bind" ? "bound" : "cancelled";
    const changed = await tx.aiDevicePairing.updateMany({
      where: { id: pair.id, status: "pending", version: pair.version, codeDigest: digest, expiresAt: { gt: writeTime } },
      data: decision.kind === "bind"
        ? { status, boundConnectionId: row.id, boundVersion: row.version, codeDigest: null, version: { increment: 1 }, ...generations }
        : { status, codeDigest: null, version: { increment: 1 } },
    });
    if (changed.count !== 1) throw new AiDeviceError("state_conflict");
    await writeAuditLog({
      workspaceId: identity.workspaceId, userId: identity.subjectId, actor: session.user.name, actorType: "USER",
      actionType: decision.kind === "bind" ? "SHARED_AI_DEVICE_BOUND" : "SHARED_AI_DEVICE_REJECTED",
      targetType: "MemberAgentConnection", targetId: row.id,
      summary: decision.kind === "bind" ? "确认共享 AI 设备配对" : "拒绝共享 AI 设备配对",
      payload: { clientType: pair.clientType, scopes: identity.scopes, destinationPolicyRef: identity.destinationPolicyRef },
    }, { client: tx });
    if ((await aiDeviceNow(tx, input.now)).getTime() >= deadline) throw new AiDeviceError("state_conflict");
    return { status };
  }, TX), "rate_limited", isCodeEntryConflict).catch(fromSeatSecurity);
  if (!bound) throw new AiDeviceError("pairing_code_invalid");
  return bound;
}
