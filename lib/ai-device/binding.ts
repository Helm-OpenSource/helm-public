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
type ConnectionRow = Prisma.MemberAgentConnectionGetPayload<object>;

// What differs between credential families at the website step. Everything
// else (password session, code entry budget, pairing CAS, deadlines) is shared.
export type PairingFamily = {
  config: () => { audience: string } | null;
  // The connection's live standing if it may bind a device now, else null.
  approved: (tx: Prisma.TransactionClient, row: ConnectionRow, audience: string, now: Date) => Promise<{
    identity: { workspaceId: string; subjectId: string; scopes: readonly string[]; destinationPolicyRef?: string };
    generations: { passwordSetAt: Date | null; membershipJoinedAt: Date | null };
    notAfter: number;
    approvalDeadline: Date;
  } | null>;
  bindReady: () => boolean;
  audit: { bound: string; rejected: string; boundSummary: string; rejectedSummary: string };
};

export const SHARED_READ: PairingFamily = {
  config: readAiDeviceConfig,
  async approved(tx, row, audience, now) {
    if (row.status !== SHARED_APPROVED || !row.claimDeadlineAt || row.claimDeadlineAt <= now) return null;
    const standing = await readSharedDeviceStanding(tx, row, audience, now);
    return standing && { ...standing, approvalDeadline: row.claimDeadlineAt };
  },
  // The gateway must be able to introspect what it is about to receive.
  bindReady: () => readAiDeviceIntrospectionCredential() !== null,
  audit: {
    bound: "SHARED_AI_DEVICE_BOUND", rejected: "SHARED_AI_DEVICE_REJECTED",
    boundSummary: "确认共享 AI 设备配对", rejectedSummary: "拒绝共享 AI 设备配对",
  },
};

export type BindingInput = {
  authSessionId: string;
  userId: string;
  workspaceId: string;
  connectionId: string;
  userCode: string;
  source: string | null;
  now?: Date;
};

// Server-side extension checks run after Core verifies the connection, inside
// the transaction that reads or decides the pairing.
export type PairingAccessCheck = (tx: Prisma.TransactionClient) => Promise<boolean>;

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

export async function loadApprovedConnection(tx: Prisma.TransactionClient, family: PairingFamily, input: BindingInput, audience: string, now: Date) {
  const row = await tx.memberAgentConnection.findFirst({
    where: { id: input.connectionId, userId: input.userId, workspaceId: input.workspaceId },
  });
  const standing = row && await family.approved(tx, row, audience, now);
  if (!row || !standing) throw new AiDeviceError("forbidden");
  return { row, ...standing };
}

export function fromSeatSecurity(error: unknown): never {
  if (error instanceof SeatDeviceAuthError) {
    if (error.code === "rate_limited") throw new AiDeviceError("rate_limited", error.retryAfterSeconds ?? 1);
    if (error.code === "password_invalid") throw new AiDeviceError("password_invalid");
    if (error.code === "reauthentication_required") throw new AiDeviceError("reauthentication_required");
  }
  throw error;
}

export function lookupAiDevicePairing(input: BindingInput) {
  return lookupDevicePairing(SHARED_READ, input);
}

// One code-entry budget for every family: all pairing codes live in one table.
export async function lookupDevicePairing(family: PairingFamily, input: BindingInput, checkAccess?: PairingAccessCheck) {
  const config = family.config();
  if (!config) throw new AiDeviceError("disabled");
  const keys = codeEntryKeys(input.userId, input.source, "shared-ai-code");
  const digest = hashSeatDevicePairingCode(input.userCode);
  const result = await retried(() => db.$transaction(async (tx) => {
    const now = await aiDeviceNow(tx, input.now);
    await loadPasswordSession(tx, input, now);
    const { row, identity } = await loadApprovedConnection(tx, family, input, config.audience, now);
    if (checkAccess && !(await checkAccess(tx))) throw new AiDeviceError("forbidden");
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
  return decideDevicePairing(SHARED_READ, input, { kind: "bind", password: input.password });
}

export function rejectAiDevicePairing(input: DecisionInput) {
  return decideDevicePairing(SHARED_READ, input, { kind: "reject" });
}

export async function decideDevicePairing(
  family: PairingFamily, input: DecisionInput, decision: { kind: "bind"; password: string } | { kind: "reject" },
  checkAccess?: PairingAccessCheck,
) {
  const config = family.config();
  if (!config) throw new AiDeviceError("disabled");
  const confirmTime = await aiDeviceNow(db, input.now);
  await loadPasswordSession(db, input, confirmTime);
  if (decision.kind === "bind" && !family.bindReady()) throw new AiDeviceError("unavailable", 1);
  const proof = decision.kind === "bind" ? await verifyDeviceConfirmationPassword({
    userId: input.userId, authSessionId: input.authSessionId, password: decision.password, stampSession: true, now: confirmTime,
  }).catch(fromSeatSecurity) : null;
  const keys = codeEntryKeys(input.userId, input.source, "shared-ai-code");
  const digest = hashSeatDevicePairingCode(input.userCode);
  const bound = await retried(() => db.$transaction(async (tx) => {
    const now = await aiDeviceNow(tx, input.now);
    const session = await loadPasswordSession(tx, input, now);
    const { row, identity, generations, notAfter, approvalDeadline } = await loadApprovedConnection(tx, family, input, config.audience, now);
    if (checkAccess && !(await checkAccess(tx))) throw new AiDeviceError("forbidden");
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
      actionType: decision.kind === "bind" ? family.audit.bound : family.audit.rejected,
      targetType: "MemberAgentConnection", targetId: row.id,
      summary: decision.kind === "bind" ? family.audit.boundSummary : family.audit.rejectedSummary,
      payload: { clientType: pair.clientType, scopes: identity.scopes, destinationPolicyRef: identity.destinationPolicyRef },
    }, { client: tx });
    if ((await aiDeviceNow(tx, input.now)).getTime() >= deadline) throw new AiDeviceError("state_conflict");
    return { status };
  }, TX), "rate_limited", isCodeEntryConflict).catch(fromSeatSecurity);
  if (!bound) throw new AiDeviceError("pairing_code_invalid");
  return bound;
}
