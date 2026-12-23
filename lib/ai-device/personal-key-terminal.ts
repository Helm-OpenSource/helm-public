import "server-only";

import { Prisma } from "@prisma/client";
import { insertAuditLog } from "@/lib/audit";
import { db } from "@/lib/db";
import { runWithWriteConflictRetry } from "@/lib/db/conflict-aware-write";
import { aiDeviceNow } from "./device-clock";
import { readAiDeviceIdentityInTransaction } from "./grants";
import { PERSONAL_KEY_ACTIVE, readPersonalKeyConfig } from "./personal-key-contract";
import {
  PersonalKeyError, countPersonalKeyRefusal, jittered, personalKeyFailureKeys, readOwnKeys, revokeKeyInTx, serializePersonalKey,
} from "./personal-key";

// Terminal entry for listing and revoking one's own personal keys.
//
// The terminal proves who it is with a shared read access credential that Core itself issued, from a paired device
// or from a personal key; introspection decides it exactly as the gateway's request would. It has the website's
// power over keys minus generation: a key is generated on the website only. Listing returns prefixes and metadata,
// never a key or digest. Revoking is the member's own key only, and the terminal confirms it before asking.
//
// How far it reaches depends on the credential. A device-paired credential (the member paired that machine with a
// password) may list and revoke all of the member's keys in the workspace. A credential exchanged from a key may
// list and revoke only the key it came from: holding one key never reaches the member's other keys.

type CredentialKind = "device" | "personal_key";
type TerminalActor = { userId: string; workspaceId: string; membershipId: string; connectionId: string };

// Revoking writes, so it is Serializable like the website's revocation. Listing only reads: in one Repeatable Read
// transaction the identity and the keys come from the same snapshot, so the list matches the identity it was served
// to, without holding shared locks that would make exchanges and revocations of those keys wait on a listing.
const SERIALIZABLE = { isolationLevel: Prisma.TransactionIsolationLevel.Serializable } as const;
const SNAPSHOT = { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead } as const;
const retries = { maxAttempts: 8, retryDelayMs: 50 } as const;
const REFUSED = Symbol("refused");

// The caller is identified once, in the same transaction as the reads and the revocation that depend on it, so a
// concurrent revocation of the credential, the key or the member is ordered with that work. A credential that does
// not identify anyone is counted against its trusted source bucket like a failed key exchange (see
// personalKeyFailureKeys), in its own transaction once this one ended. While the bucket is locked such a credential
// is answered rate_limited, and a working credential is still served.
async function withTerminalActor<T>(
  input: { accessToken: string; source?: string | null; now?: Date },
  options: { isolation: typeof SERIALIZABLE | typeof SNAPSHOT; lockKeyId?: string },
  work: (tx: Prisma.TransactionClient, actor: TerminalActor, now: Date) => Promise<T>,
): Promise<T> {
  const answer = await runWithWriteConflictRetry(jittered(() => db.$transaction(async (tx) => {
    const now = await aiDeviceNow(tx, input.now);
    // A revocation locks its target before the identity read, which may itself read that key row: taking the row
    // lock first is the order exchange and the website use, so none of them waits on a shared lock it must upgrade.
    // Only a target the unlocked pre-read already found to be the caller's own reaches this lock.
    // Locking by id alone holds because key rows are never deleted and never change owner or workspace.
    if (options.lockKeyId) await tx.$queryRaw`SELECT id FROM PersonalAccessKey WHERE id = ${options.lockKeyId} FOR UPDATE`;
    const identity = await readAiDeviceIdentityInTransaction(tx, input.accessToken, input.now);
    if (!identity) return REFUSED;
    const actor = { userId: identity.subjectId, workspaceId: identity.workspaceId, membershipId: identity.membershipId,
      connectionId: identity.connectionId };
    return { value: await work(tx, actor, now) };
  }, options.isolation)), retries);
  if (answer !== REFUSED) return answer.value;
  await countPersonalKeyRefusal(personalKeyFailureKeys("terminal", input.source), input.now);
  throw new PersonalKeyError("reauthentication_required");
}

// A key's exchanged credential carries the key's own id as its connection id. Key rows are never deleted (revoking
// only marks them), so this answer cannot flip to "device" when a concurrent revocation deletes the credential rows;
// it is read inside the caller's transaction.
async function credentialKind(tx: Prisma.TransactionClient, actor: TerminalActor): Promise<CredentialKind> {
  const key = await tx.personalAccessKey.findFirst({ where: { id: actor.connectionId, userId: actor.userId }, select: { id: true } });
  return key ? "personal_key" : "device";
}

export async function listPersonalKeysForTerminal(input: { accessToken: string; source?: string | null; now?: Date }) {
  const config = readPersonalKeyConfig();
  if (!config) throw new PersonalKeyError("disabled");
  return withTerminalActor(input, { isolation: SNAPSHOT }, async (tx, actor, now) => {
    const kind = await credentialKind(tx, actor);
    const keys = await readOwnKeys(tx, actor, config.audience, now, kind === "personal_key" ? actor.connectionId : undefined);
    // The key this very credential came from, so the terminal can warn before revoking itself.
    return { keys: keys.map((key) => ({ ...key, current: key.id === actor.connectionId })) };
  });
}

// The key a credential may revoke: its own key for a key's credential, any of the member's keys in its workspace for a
// paired device. Anything else answers as if it did not exist.
async function revocableKey(tx: Prisma.TransactionClient, actor: TerminalActor, keyId: string) {
  const kind = await credentialKind(tx, actor);
  if (kind === "personal_key" && keyId !== actor.connectionId) throw new PersonalKeyError("not_found");
  const row = await tx.personalAccessKey.findFirst({ where: { id: keyId, workspaceId: actor.workspaceId, userId: actor.userId } });
  if (!row) throw new PersonalKeyError("not_found");
  if (row.status !== PERSONAL_KEY_ACTIVE) throw new PersonalKeyError("state_conflict");
  return { kind, row };
}

export async function revokePersonalKeyForTerminal(input: { accessToken: string; keyId: string; source?: string | null; now?: Date }) {
  if (!readPersonalKeyConfig()) throw new PersonalKeyError("disabled");
  // First an unlocked read in one snapshot: a credential that identifies no one, or a target that is missing or not
  // the caller's to revoke, is answered here without locking any key row or index gap.
  await withTerminalActor(input, { isolation: SNAPSHOT }, (tx, actor) => revocableKey(tx, actor, input.keyId));
  // Then the target is locked and everything is checked again in the transaction that revokes.
  return withTerminalActor(input, { isolation: SERIALIZABLE, lockKeyId: input.keyId }, async (tx, actor, now) => {
    // The name for the audit row; the identity read above already required an active membership in this workspace.
    const member = await tx.membership.findFirst({
      where: { id: actor.membershipId, userId: actor.userId, workspaceId: actor.workspaceId, status: "ACTIVE" },
      select: { user: { select: { name: true } } },
    });
    if (!member) throw new PersonalKeyError("reauthentication_required");
    const { kind, row } = await revocableKey(tx, actor, input.keyId);
    const revoked = await revokeKeyInTx(tx, row, now, actor.userId);
    await insertAuditLog({
      workspaceId: row.workspaceId, userId: actor.userId, actor: member.user.name, actorType: "USER",
      actionType: "PERSONAL_ACCESS_KEY_REVOKED", targetType: "PersonalAccessKey", targetId: row.id,
      summary: "在终端吊销个人访问密钥",
      // Who acted, by reference only: the device connection or the key the credential came from, never the credential.
      payload: { keyPrefix: row.keyPrefix, reason: "member_revoked", channel: "terminal",
        actorCredential: kind, actorConnectionId: actor.connectionId },
    }, { client: tx });
    return { key: { ...serializePersonalKey(revoked, "revoked"), current: row.id === actor.connectionId } };
  });
}
