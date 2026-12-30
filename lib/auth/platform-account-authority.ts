import "server-only";
import type { Prisma } from "@prisma/client";

export type AccountActor = {workspaceId: string; userId: string; membershipId: string; sessionId: string};
export type AccountPolicy = {
  workspace: () => string | undefined;
  allowed: (tx: Prisma.TransactionClient, actor: AccountActor, role: string) => Promise<boolean>;
};
const key = Symbol.for("helm.platform-account-policy.v1");
const registry = globalThis as typeof globalThis & {[key]?: AccountPolicy};
export function registerAccountPolicy(policy: AccountPolicy) {
  if (registry[key] && registry[key] !== policy) throw new Error("account policy conflict");
  registry[key] = policy;
}

export async function canManageAccounts(tx: Prisma.TransactionClient, actor: AccountActor) {
  const policy = registry[key];
  if (!policy || !actor.workspaceId || policy.workspace() !== actor.workspaceId ||
      !actor.sessionId || !actor.userId || !actor.membershipId) return false;
  const session = await tx.authSession.findUnique({where:{id:actor.sessionId},
    select:{userId:true,activeWorkspaceId:true,revokedAt:true,expiresAt:true,providerType:true}});
  if (!session || session.userId !== actor.userId || session.activeWorkspaceId !== actor.workspaceId ||
      session.revokedAt || session.providerType !== "PASSWORD") return false;
  const member = await tx.membership.findUnique({where:{id:actor.membershipId},
    select:{workspaceId:true,userId:true,role:true,status:true,accessScope:true,workspace:{select:{status:true}}}});
  if (!member || member.workspaceId !== actor.workspaceId || member.userId !== actor.userId ||
      member.status !== "ACTIVE" || member.accessScope !== null || member.workspace.status !== "ACTIVE" ||
      !["OWNER","ADMIN"].includes(member.role)) return false;
  const [clock] = await tx.$queryRaw<{now:Date}[]>`SELECT UTC_TIMESTAMP(3) AS now`;
  return clock?.now instanceof Date && session.expiresAt > clock.now && await policy.allowed(tx,actor,member.role) === true;
}
