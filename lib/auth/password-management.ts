import "server-only";
import { resolveReset } from "./managed-reset";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { db } from "@/lib/db";
import { writeAuditLog } from "@/lib/audit";
import { hashPassword, verifyPassword } from "./formal-auth";
import { evaluateLock, hashLoginIdentifier, nextStateOnFailure } from "./login-rate-limit";
import { revokeDeviceRowInTx } from "@/lib/seat-device/store-tokens";
import { notifySeatDevicesRevoked } from "@/lib/seat-device/revocation-observer";

export const passwordCommand = z.object({
  currentPassword: z.string().min(1).max(256),
  newPassword: z.string().min(8).max(256).regex(/[A-Za-z]/).regex(/[0-9]/),
  membershipId: z.string().min(1).max(191).optional(),
}).strict();
export type PasswordCommand = z.infer<typeof passwordCommand>;
type Context = { userId: string; sessionId: string; workspaceId: string };
const denied = () => new Error("password_change_refused");

/** IDs come from the server session; all authority and credential reads share the write transaction. */
export async function changeMemberPassword(context: Context, command: PasswordCommand) {
  const input = passwordCommand.parse(command);
  const result = await db.$transaction(async tx => {
    const [clock] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT UTC_TIMESTAMP(3) AS now`;
    if (!(clock?.now instanceof Date)) throw denied();
    const now = clock.now;
    const session = await tx.authSession.findUnique({ where: { id: context.sessionId } });
    const actor = await tx.membership.findUnique({ where: { workspaceId_userId: { workspaceId: context.workspaceId, userId: context.userId } }, include: { workspace: true, user: true } });
    if (!session || session.userId !== context.userId || session.activeWorkspaceId !== context.workspaceId || session.providerType !== "PASSWORD" || session.revokedAt || session.expiresAt <= now || !actor || actor.status !== "ACTIVE" || actor.accessScope || actor.workspace.status !== "ACTIVE") throw denied();
    const decision = input.membershipId ? await resolveReset(tx, context, { membershipId: input.membershipId }) : null;
    if (decision && !decision.ok) throw denied();
    const target = decision?.target ?? actor;
    const resetting = !!decision;
    if (!target.user.passwordHash) throw denied();
    if (!await confirmCurrentPassword(tx,actor.user,input.currentPassword,now)) return null;
    if (verifyPassword(input.newPassword, target.user.passwordHash)) throw denied();
    const passwordHash = hashPassword(input.newPassword);
    return writeCredential(tx,context,target,passwordHash,now,resetting,decision?.cross === true);
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, maxWait: 5000, timeout: 15000 });
  if (!result) throw denied();
  notifySeatDevicesRevoked(result.notices);
  return { ok: true as const, signInRequired: !result.resetting };
}


// Called only after current credential verification or a consumed password-backed website ticket.
export async function resetConfirmedMember(tx: Prisma.TransactionClient, context: Context, membershipId:string,
  oldHash:string, passwordHash:string) {
  const decision = await resolveReset(tx,context,{membershipId});
  if (!decision.ok || decision.target.workspaceId !== context.workspaceId ||
      decision.target.user.passwordHash !== oldHash) throw denied();
  const [clock] = await tx.$queryRaw<Array<{now:Date}>>`SELECT UTC_TIMESTAMP(3) AS now`;
  return writeCredential(tx,context,decision.target,passwordHash,clock.now,true,decision.cross);
}

async function writeCredential(tx: Prisma.TransactionClient, context:Context,
  target:{id:string;userId:string;workspaceId:string;user:{passwordHash:string|null;passwordSetAt:Date|null}},
  passwordHash:string, now:Date, resetting:boolean, cross:boolean) {
    // Devices compare this stamp. Even two changes in one database millisecond must invalidate the old stamp.
    const passwordSetAt = new Date(Math.max(now.getTime(), (target.user.passwordSetAt?.getTime() ?? 0) + 1));
    // Keep both preconditions in the UPDATE itself, including when the caller supplies the transaction.
    const changed = await tx.$executeRaw`UPDATE User SET passwordHash = ${passwordHash}, passwordSetAt = ${passwordSetAt},
      updatedAt = UTC_TIMESTAMP(3) WHERE id = ${target.userId} AND BINARY passwordHash = ${target.user.passwordHash}
      AND passwordSetAt <=> ${target.user.passwordSetAt}`;
    if (changed !== 1) throw denied();
    const revoked = await tx.$executeRaw`UPDATE AuthSession SET revokedAt = ${now}, updatedAt = UTC_TIMESTAMP(3)
      WHERE userId = ${target.userId} AND revokedAt IS NULL`;
    await tx.memberActivationToken.updateMany({ where: { userId: target.userId, consumedAt: null, revokedAt: null }, data: { revokedAt: now } });
    const devices = await tx.seatDeviceAuthorization.findMany({ where: { userId: target.userId, status: { in: ["approved", "active"] } } });
    const notices = [];
    for (const device of devices) {
      const notice = await revokeDeviceRowInTx(tx, device, "password_reset", now, {}, { userId: context.userId, name: "account administrator" });
      notices.push(notice);
    }
    await writeAuditLog({ workspaceId: context.workspaceId, userId: context.userId, actor: resetting ? "workspace administrator" : "account holder", actorType: "USER", actionType: resetting ? "MEMBER_PASSWORD_RESET" : "PASSWORD_CHANGED", targetType: "Membership", targetId: target.id, summary: "Changed password and revoked existing browser sessions and desktop devices", payload: { ...(cross ? { managedReset: true, targetWorkspaceId: target.workspaceId } : {}), revokedSessions: revoked, revokedDevices: devices.length } }, { client: tx });
    return { notices, resetting };
}

// Returning false (rather than throwing) lets the caller commit the failed-attempt counter.
export async function confirmCurrentPassword(tx: Prisma.TransactionClient,
  actor: {email:string; passwordHash:string|null}, currentPassword:string, now:Date) {
    if (!actor.passwordHash) return false;
    const identifierHash = hashLoginIdentifier(actor.email);
    // Take the counter row's write lock before spending a password guess. Shared reads
    // followed by upgrades can deadlock and roll back counts after guesses were verified.
    const counter = await tx.failedLoginAttempt.upsert({ where: { identifierHash }, create: { identifierHash, windowStartedAt: now }, update: { updatedAt: now } });
    if (evaluateLock(counter, now).locked) return false;
    if (!verifyPassword(currentPassword, actor.passwordHash)) {
      const next = nextStateOnFailure(counter, now);
      await tx.failedLoginAttempt.upsert({ where: { identifierHash }, create: { identifierHash, ...next }, update: next });
      return false;
    }
    return true;
}
