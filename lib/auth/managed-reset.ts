import "server-only";
import type { Prisma } from "@prisma/client";

export type ManagedResetPolicy = {
  manages: (workspaceId: string) => boolean;
  authorize: (tx: Prisma.TransactionClient, input: {
    workspaceId: string;
    userId: string;
    memberships: readonly { id: string; workspaceId: string }[];
  }) => Promise<boolean>;
};
const key = Symbol.for("helm.managed-reset");
const store = globalThis as typeof globalThis & { [key]?: ManagedResetPolicy };
export function registerManagedReset(policy: ManagedResetPolicy) {
  if (store[key] && store[key] !== policy) throw new Error("Reset policy already registered");
  store[key] = policy;
}
export function managesResets(workspaceId: string) {
  return store[key]?.manages(workspaceId) === true;
}

type Context = { userId: string; sessionId: string; workspaceId: string };
type Lookup = { membershipId: string } | { email: string };
type Reason = "session" | "permission" | "missing" | "self" | "inactive" | "invited" | "restricted" |
  "role" | "noPassword" | "shared" | "outside" | "unavailable";
const refuse = (reason: Reason) => ({ ok: false as const, reason });
export function canResetMember(actorRole: string, targetRole: string) {
  return actorRole === "OWNER" || (actorRole === "ADMIN" && !["OWNER", "ADMIN"].includes(targetRole));
}

// Both preflight and submission use server identities. Never send the returned rows to the browser.
export async function resolveReset(tx: Prisma.TransactionClient, context: Context, lookup: Lookup) {
  const { workspaceId, userId, sessionId } = context;
  const session = await tx.authSession.findUnique({ where: { id: sessionId } });
  const actor = await tx.membership.findUnique({
    where: { workspaceId_userId: { workspaceId, userId } }, include: { workspace: true },
  });
  const [clock] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT UTC_TIMESTAMP(3) AS now`;
  if (!clock || !session || session.userId !== userId || session.activeWorkspaceId !== workspaceId ||
      session.providerType !== "PASSWORD" || session.revokedAt || session.expiresAt <= clock.now) return refuse("session");
  if (!actor || actor.userId !== userId || actor.workspaceId !== workspaceId || actor.status !== "ACTIVE" ||
      actor.workspace.status !== "ACTIVE" || actor.accessScope !== null || !["OWNER", "ADMIN"].includes(actor.role)) return refuse("permission");
  const managed = managesResets(workspaceId);
  const byEmail = "email" in lookup;
  if (byEmail && !managed) return refuse("permission");
  const target = byEmail
    ? await tx.membership.findFirst({ where: { user: { email: lookup.email }, status: "ACTIVE" }, orderBy: { id: "asc" }, include: { user: true } })
    : await tx.membership.findUnique({ where: { id: lookup.membershipId }, include: { user: true } });
  if (!target || (byEmail ? target.user.email.toLowerCase() !== lookup.email.toLowerCase() : target.id !== lookup.membershipId))
    return refuse(byEmail ? "outside" : "missing");
  const local = target.workspaceId === workspaceId;
  if (!local && !managed) return refuse("missing");
  if (target.userId === userId) return refuse("self");
  if (local && !byEmail) {
    if (target.status === "INVITED") return refuse("invited");
    if (target.status !== "ACTIVE") return refuse("inactive");
    if (target.accessScope !== null) return refuse("restricted");
    if (!canResetMember(actor.role, target.role)) return refuse("role");
    if (!target.user.passwordHash) return refuse("noPassword");
  }
  const memberships = await tx.membership.findMany({
    where: { userId: target.userId, status: { not: "INACTIVE" } },
    select: { id: true, workspaceId: true, role: true, status: true, accessScope: true, workspace: { select: { status: true } } },
  });
  if (!memberships.some(m => m.id === target.id)) return refuse("outside");
  const cross = byEmail || !local || memberships.length > 1;
  if (cross) {
    if (!managed) return refuse("shared");
    if (memberships.some(m => m.status !== "ACTIVE" || m.workspace.status !== "ACTIVE" ||
        m.accessScope !== null || !["MEMBER", "OPERATOR"].includes(m.role))) return refuse("outside");
    if (await store[key]?.authorize(tx, { workspaceId, userId: target.userId, memberships }) !== true) return refuse("outside");
  }
  if (!target.user.passwordHash) return refuse("noPassword");
  return { ok: true as const, target, cross };
}
