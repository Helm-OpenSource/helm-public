import "server-only";

import { Prisma } from "@prisma/client";
import { writeAuditLog } from "@/lib/audit";
import { db } from "@/lib/db";
import { runWithWriteConflictRetry } from "@/lib/db/conflict-aware-write";
import { aiDeviceNow } from "./device-clock";
import { readAiDeviceIdentity } from "./grants";
import { PERSONAL_KEY_ACTIVE, readPersonalKeyConfig } from "./personal-key-contract";
import { PersonalKeyError, readOwnKeys, revokeKeyInTx, serializePersonalKey } from "./personal-key";

// Terminal entry for listing and revoking one's own personal keys (unified access U11).
//
// The terminal proves who it is with a shared read access credential that Core itself issued, from a paired device
// or from a personal key; introspection decides it exactly as the gateway's request would. It has the website's
// power over keys minus generation: a key is generated on the website only. Listing returns prefixes and metadata,
// never a key or digest. Revoking is the member's own key only, and the terminal confirms it before asking.

type TerminalActor = { userId: string; workspaceId: string; membershipId: string; connectionId: string };

async function actorFor(accessToken: string, now?: Date): Promise<TerminalActor> {
  const identity = await readAiDeviceIdentity(accessToken, now);
  if (!identity) throw new PersonalKeyError("reauthentication_required");
  return { userId: identity.subjectId, workspaceId: identity.workspaceId, membershipId: identity.membershipId,
    connectionId: identity.connectionId };
}

export async function listPersonalKeysForTerminal(input: { accessToken: string; now?: Date }) {
  const config = readPersonalKeyConfig();
  if (!config) throw new PersonalKeyError("disabled");
  const actor = await actorFor(input.accessToken, input.now);
  return db.$transaction(async (tx) => {
    const now = await aiDeviceNow(tx, input.now);
    const keys = await readOwnKeys(tx, actor, config.audience, now);
    // The key this very credential came from, so the terminal can warn before revoking itself.
    return { keys: keys.map((key) => ({ ...key, current: key.id === actor.connectionId })) };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}

export async function revokePersonalKeyForTerminal(input: { accessToken: string; keyId: string; now?: Date }) {
  if (!readPersonalKeyConfig()) throw new PersonalKeyError("disabled");
  const actor = await actorFor(input.accessToken, input.now);
  return runWithWriteConflictRetry(() => db.$transaction(async (tx) => {
    const now = await aiDeviceNow(tx, input.now);
    // The credential was read in its own transaction; the member must still be in this workspace now.
    const member = await tx.membership.findFirst({
      where: { id: actor.membershipId, userId: actor.userId, workspaceId: actor.workspaceId, status: "ACTIVE" },
      select: { user: { select: { name: true } } },
    });
    if (!member) throw new PersonalKeyError("reauthentication_required");
    const row = await tx.personalAccessKey.findFirst({ where: { id: input.keyId, workspaceId: actor.workspaceId, userId: actor.userId } });
    if (!row) throw new PersonalKeyError("not_found");
    if (row.status !== PERSONAL_KEY_ACTIVE) throw new PersonalKeyError("state_conflict");
    const revoked = await revokeKeyInTx(tx, row, now, actor.userId);
    await writeAuditLog({
      workspaceId: row.workspaceId, userId: actor.userId, actor: member.user.name, actorType: "USER",
      actionType: "PERSONAL_ACCESS_KEY_REVOKED", targetType: "PersonalAccessKey", targetId: row.id,
      summary: "在终端吊销个人访问密钥", payload: { keyPrefix: row.keyPrefix, reason: "member_revoked", channel: "terminal" },
    }, { client: tx });
    return { key: { ...serializePersonalKey(revoked, "revoked"), current: row.id === actor.connectionId } };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }), { maxAttempts: 8, retryDelayMs: 50 });
}
