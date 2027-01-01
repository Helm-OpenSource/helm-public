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
  "role" | "noPassword" | "unavailable";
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
  // Email identifies one global user. Prefer the local audit anchor when present.
  // A foreign anchor grants nothing on its own: the policy must cover every live membership.
  const account = byEmail ? await tx.user.findUnique({
    where: { email: lookup.email },
    select: {
      id: true, email: true,
      memberships: { where: { status: "ACTIVE" }, select: { id: true, workspaceId: true }, orderBy: { id: "asc" } },
    },
  }) : null;
  const anchor = account?.memberships.find(m => m.workspaceId === workspaceId) ?? account?.memberships[0];
  const membershipId = byEmail ? anchor?.id : lookup.membershipId;
  if (!membershipId) return refuse("permission");
  const target = await tx.membership.findUnique({ where: { id: membershipId }, include: { user: true } });
  if (!target || target.id !== membershipId || (byEmail &&
      (account?.id !== target.userId || target.user.email.toLowerCase() !== lookup.email.toLowerCase())))
    return refuse(byEmail ? "permission" : "missing");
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
  if (!memberships.some(m => m.id === target.id)) return refuse("permission");
  const cross = byEmail || !local || memberships.length > 1;
  if (cross) {
    // Local administrators must not learn that a member has other workspaces.
    // Keep the same generic denial as for an ineligible administrator.
    const denied = refuse("permission");
    if (!managed) return denied;
    if (memberships.some(m => m.status !== "ACTIVE" || m.workspace.status !== "ACTIVE" ||
        m.accessScope !== null || !["MEMBER", "OPERATOR"].includes(m.role))) return denied;
    if (await store[key]?.authorize(tx, { workspaceId, userId: target.userId, memberships }) !== true) return denied;
  }
  if (!target.user.passwordHash) return refuse("noPassword");
  return { ok: true as const, target, cross };
}
