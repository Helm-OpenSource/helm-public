import "server-only";
import { createHash, randomUUID } from "node:crypto";
import type { Prisma, WorkspaceRole } from "@prisma/client";
import { writeAuditLog } from "@/lib/audit";
import { getWorkspaceRolePresetDefinition } from "@/lib/definitions/workspace-role-preset-catalog";
import { isWorkspaceAllowedForDeployment } from "./deployment-entry";
import { allowsMemberChange } from "./member-rank";
import { canManageWorkspaceMembers } from "./settings-governance";

type Tx = Prisma.TransactionClient;
type Offer = {
  workspaceId: string; inviterId: string; userId: string; contact: string; role: WorkspaceRole;
  title?: string | null; persona: string; rolePresetKey: string; definitionJson: string;
};
const key = Symbol.for("helm.workspace.explicit-invitations");
const host = globalThis as typeof globalThis & { [key]?: true };
export function registerExplicitInvitations() { host[key] = true; }
export function explicitInvitationsEnabled() { return host[key] === true; }

function digest(contact: string) {
  return createHash("sha256").update(contact.trim().toLowerCase()).digest("hex");
}

async function manager(tx: Tx, workspaceId: string, inviterId: string, role: WorkspaceRole, preset: string) {
  const [row] = await tx.$queryRaw<{role: WorkspaceRole; slug: string; systemKey: string | null; configuration: string | null}[]>`
    SELECT m.role,w.slug,w.systemKey,w.configuration FROM Membership m JOIN Workspace w ON m.workspaceId=w.id
    WHERE w.id=${workspaceId} AND w.personalOwnerUserId IS NULL AND w.status='ACTIVE'
    AND m.userId=${inviterId} AND m.status='ACTIVE' AND m.accessScope IS NULL FOR SHARE`;
  return row && canManageWorkspaceMembers(row.role) && allowsMemberChange({userId:inviterId,role:row.role},null,role)
    && isWorkspaceAllowedForDeployment(row)
    && !!getWorkspaceRolePresetDefinition(preset, row.configuration);
}

export async function inviteExisting(tx: Tx, offer: Offer) {
  const { workspaceId, userId, inviterId, contact, ...details } = offer;
  if (!explicitInvitationsEnabled() || "$transaction" in tx || details.role === "OWNER" ||
      !await manager(tx, workspaceId, inviterId, details.role, details.rolePresetKey)) throw Error("Invitation unavailable");
  const [target] = await tx.$queryRaw<{id:string}[]>`SELECT id FROM User WHERE id=${userId}
    AND (phone=${contact} OR email=${contact}) FOR UPDATE`;
  if (!target || await tx.membership.findUnique({where:{workspaceId_userId:{workspaceId,userId}}})) return;
  // Rotate the reference on replacement so a stale page cannot accept a different role.
  const data = { ...details, id: randomUUID(), workspaceId, userId, inviterId, contactHash:digest(contact),
    createdAt:new Date(), expiresAt:new Date(Date.now()+7*86400000) };
  await tx.workspaceJoinInvitation.upsert({ where:{workspaceId_userId:{workspaceId,userId}}, create:data, update:data });
  await writeAuditLog({workspaceId,userId:inviterId,actor:"manager",actorType:"USER",
    actionType:"WORKSPACE_INVITATION_CREATED",targetType:"WorkspaceJoinInvitation",targetId:data.id,
    summary:"Created invitation pending recipient confirmation",payload:{role:data.role}}, {client:tx});
}

async function recipient(tx: Tx, sessionId: string) {
  const [row] = await tx.$queryRaw<{userId:string; slug:string; systemKey:string|null; email:string|null; phone:string|null}[]>`
    SELECT s.userId,w.slug,w.systemKey,IF(u.emailVerifiedAt IS NULL,NULL,u.email) email,
    IF(u.phoneVerifiedAt IS NULL,NULL,u.phone) phone
    FROM AuthSession s JOIN User u ON u.id=s.userId JOIN Workspace w ON w.id=s.activeWorkspaceId
    JOIN Membership m ON m.workspaceId=w.id AND m.userId=s.userId
    WHERE s.id=${sessionId} AND s.expiresAt>UTC_TIMESTAMP(3) AND s.revokedAt IS NULL
    AND w.status='ACTIVE' AND m.status='ACTIVE' AND m.accessScope IS NULL FOR SHARE`;
  if (!row || !isWorkspaceAllowedForDeployment(row)) return null;
  return { userId:row.userId, contacts:[row.email,row.phone].filter((v):v is string=>!!v).map(digest) };
}

export async function pendingInvitations(tx: Tx, sessionId: string) {
  if (!explicitInvitationsEnabled()) return [];
  const me = await recipient(tx,sessionId);
  if (!me) return [];
  const entries = await tx.workspaceJoinInvitation.findMany({
    where:{userId:me.userId,contactHash:{in:me.contacts},expiresAt:{gt:new Date()}},
    select:{workspaceId:true,id:true,role:true,expiresAt:true},orderBy:{expiresAt:"asc"},
  });
  const workspaces = await tx.workspace.findMany({
    where:{id:{in:entries.map(i=>i.workspaceId)},status:"ACTIVE",personalOwnerUserId:null},
    select:{id:true,name:true,slug:true,systemKey:true},
  });
  const names = new Map(workspaces.filter(w=>isWorkspaceAllowedForDeployment(w)).map(w=>[w.id,w.name]));
  return entries.flatMap(({workspaceId,...item})=>names.has(workspaceId)?[{...item,name:names.get(workspaceId)!}]:[]);
}

export async function answerInvitation(tx: Tx, sessionId: string, id: string, accept: boolean) {
  if (!explicitInvitationsEnabled() || "$transaction" in tx) return false;
  const me = await recipient(tx,sessionId);
  if (!me) return false;
  const { userId } = me;
  const offer = await tx.workspaceJoinInvitation.findFirst({where:{id,userId,contactHash:{in:me.contacts}}});
  if (!offer || offer.id !== id || offer.role === "OWNER") return false;
  const {workspaceId,inviterId,role,title,persona,rolePresetKey,definitionJson} = offer;
  if (accept && !await manager(tx,workspaceId,inviterId,role,rolePresetKey)) return false;
  if (await tx.$executeRaw`DELETE FROM WorkspaceJoinInvitation WHERE id=${id} AND userId=${userId}
    AND expiresAt>UTC_TIMESTAMP(3)` !== 1) return false;
  if (accept) {
    // A concurrent membership change wins; never reactivate or overwrite an existing role.
    await tx.membership.create({data:{workspaceId,userId,role,title,persona,rolePresetKey,
      definitionDraftJson:definitionJson,status:"ACTIVE"}});
  }
  await writeAuditLog({workspaceId,userId,actor:"recipient",actorType:"USER",
    actionType:accept?"WORKSPACE_INVITATION_ACCEPTED":"WORKSPACE_INVITATION_DECLINED",
    targetType:"WorkspaceJoinInvitation",targetId:id,summary:accept?"Accepted workspace invitation":"Declined workspace invitation",
    payload:{role}}, {client:tx});
  return true;
}
