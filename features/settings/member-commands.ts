import { explicitInvitationsEnabled, inviteExisting } from "@/lib/auth/workspace-invitations";
import { insertAuditLog } from "@/lib/audit";
import { activationTargetRoles } from "@/lib/auth/member-activation-policy";
import { applyCredential, clearCredential } from "./member-private";
import { changeStatusInTx, transferOwnerInTx } from "./member-transitions";
import { validateMembershipStatusTransition, validateOwnershipTransfer } from "@/lib/auth/membership-lifecycle";
import { notifySeatDevicesRevoked } from "@/lib/seat-device/revocation-observer";
import type { Membership, Prisma, Workspace } from "@prisma/client";
import { z } from "zod";
import { directoryRefSql } from "@/lib/auth/member-directory";
import { allowsMemberAction, memberWriteScopes } from "@/lib/auth/member-action-policy";
import { allowsMemberChange } from "@/lib/auth/member-rank";
import { validateMembershipRoleTransition } from "@/lib/auth/membership-lifecycle";
import { digestAiDeviceSecret } from "@/lib/ai-device/device-contract";
import {
  cancelBusinessActionConfirmation, consumeBusinessActionConfirmation, prepareBusinessActionConfirmation,
  readBusinessActionConfirmation, type ConfirmationActor, type ConfirmationIntent,
} from "@/lib/ai-device/business-action-confirmation";
import { resolveWorkspaceUiLocale } from "@/lib/i18n/config";
import { buildMemberDefinitionDraft } from "@/lib/definitions/member-definition";
import { getWorkspaceRolePresetDefinition, localizeWorkspaceRolePreset, resolveWorkspaceRolePresetKey } from "@/lib/definitions/workspace-role-preset-catalog";
import { buildPhonePlaceholderEmail, editMemberInTx, editSchema } from "./member-editor";
import { resolveMemberIdentifier } from "./member-identifier";

type Tx = Prisma.TransactionClient;
const ref = z.string().regex(/^mem:[a-f0-9]{64}$/);
const field = (max: number) => z.string().trim().max(max).regex(/^[^\p{Cc}\p{Cf}]*$/u);
const role = z.enum(["ADMIN","BILLING_ADMIN","OPERATOR","REVIEWER","MEMBER"]);
const fields = { email: field(191).min(1), name: field(40).min(1), title: field(60), rolePresetKey: field(96).min(1).nullable() };
const add = z.object({ ...fields, role, title: fields.title.optional(), rolePresetKey: fields.rolePresetKey.optional() }).strict();
const edit = z.object(fields).partial().extend({ memberRef: ref }).strict().refine(x => Object.keys(x).length > 1);
const change = z.object({ memberRef: ref, role }).strict();
const group = z.object({ memberRef: ref, groupTag: field(60) }).strict();
const op = z.string().uuid();
const frame = z.discriminatedUnion("phase", [
  z.object({ phase:z.literal("prepare"), operationKey:op, input:z.unknown() }).strict(),
  z.object({ phase:z.literal("execute"), operationKey:op, input:z.unknown(), confirmationRef:z.string().regex(/^[A-Za-z0-9_-]{3,191}$/) }).strict(),
  z.object({ phase:z.literal("cancel"), operationKey:op }).strict(),
  z.object({ phase:z.literal("status"), operationKey:op }).strict(),
]);

export class MemberConflict extends Error {}
function ensure(value: unknown): asserts value {
  if (!value) throw new MemberConflict("member_conflict");
}

async function invitation(tx: Tx, workspace: Workspace, actor: ConfirmationActor, data: z.infer<typeof add>) {
  ensure(workspace.personalOwnerUserId == null);
  const { normalizedEmail, normalizedPhone } = resolveMemberIdentifier(data.email);
  ensure((normalizedEmail || normalizedPhone) && !normalizedEmail?.endsWith("@placeholder.helm.local"));
  const email = normalizedEmail ?? buildPhonePlaceholderEmail(normalizedPhone!);
  const existing = await tx.user.findUnique({ where: normalizedEmail ? { email } : { phone:normalizedPhone! },
    select:{ id:true, updatedAt:true } });
  if (existing) ensure(!await tx.accountHold.findFirst({where:{held:true,userId:existing.id}}));
  if (existing) ensure(!await tx.membership.findUnique({
    where:{ workspaceId_userId:{workspaceId:workspace.id,userId:existing.id} },select:{id:true},
  }));
  const key = data.rolePresetKey ?? resolveWorkspaceRolePresetKey({rawConfiguration: workspace.configuration,
    title: data.title, persona:workspace.description,workspaceProfileType:workspace.profileType});
  const preset = getWorkspaceRolePresetDefinition(key, workspace.configuration);
  ensure(preset);
  const locale = resolveWorkspaceUiLocale({ workspaceDefaultLocale: workspace.defaultLocale });
  const persona = data.title || localizeWorkspaceRolePreset(preset, locale).label;
  const draft = buildMemberDefinitionDraft({ locale, workspaceName: workspace.name, workspaceProfileType: workspace.profileType,
    focusAreasJson:workspace.focusAreas, workspaceConfigurationJson:workspace.configuration, rolePresetKey:preset.key, title:data.title, persona });
  return {
    snapshot: [existing?.id, existing?.updatedAt, preset.key],
    apply: async () => {
      if (existing && explicitInvitationsEnabled()) {
        return inviteExisting(tx, { workspaceId:workspace.id, inviterId:actor.userId, userId:existing.id,
          contact:normalizedEmail ?? normalizedPhone!, role:data.role, title:data.title ?? null,
          persona, rolePresetKey:preset.key, definitionJson:JSON.stringify(draft) });
      }
      const user = existing ?? await tx.user.create({data:{ email, phone:normalizedPhone, name:data.name, title:data.title }});
      // Creating the membership never overwrites an existing identity or sends external notifications.
      const membership = await tx.membership.create({data:{ workspaceId:workspace.id, userId:user.id, role:data.role, status:"INVITED",
        title:data.title, persona, rolePresetKey:preset.key, definitionDraftJson:JSON.stringify(draft) }});
      await insertAuditLog({
        workspaceId:workspace.id,userId:actor.userId,actor:"Operator terminal",actorType:"USER",
        actionType:"ORGANIZATION_MEMBER_ADDED",targetType:"Membership",targetId:membership.id,
        summary:"Added invited member", payload:{role:data.role,status:"INVITED",rolePresetKey:preset.key},
      },{client:tx});
    },
  };
}

export async function currentMember(tx: Tx, workspaceId: string, memberRef: string) {
  const ids = await tx.$queryRaw<{id:string}[]>`SELECT m.id FROM Membership m WHERE m.workspaceId=${workspaceId}
    AND m.accessScope IS NULL AND NOT EXISTS (SELECT 1 FROM AccountHold h WHERE h.userId=m.userId AND h.held=1) AND ${directoryRefSql}=${memberRef} FOR UPDATE`;
  ensure(ids.length === 1);
  return tx.membership.findUniqueOrThrow({where:{id:ids[0].id},include:{user:{select:{id:true, name:true,email:true,phone:true,updatedAt:true}}}});
}

type AfterCommit = (work: () => void) => void;
async function plan(tx: Tx, actor: ConfirmationActor, me: Membership, workspace: Workspace, raw:unknown, afterCommit:AfterCommit, ticketId?:string) {
  if (actor.route==="members.reset-password" || actor.route==="members.issue-activation") {
    const input=z.object({memberRef:ref}).strict().parse(raw);
    const target=await currentMember(tx,workspace.id,input.memberRef);
    const me=await tx.membership.findUniqueOrThrow({where:{workspaceId_userId:{workspaceId:workspace.id,userId:actor.userId}}});
    ensure(target.userId!==actor.userId && (me.role==="OWNER" || me.role==="ADMIN"));
    ensure(actor.route==="members.reset-password" ?
      target.status==="ACTIVE" && (me.role==="OWNER" || !["OWNER","ADMIN"].includes(target.role)) :
      target.status==="INVITED" && activationTargetRoles(me.role).includes(target.role));
    return {input,snapshot:[target.id,target.status,target.role,target.updatedAt,target.user],apply:async()=>{
      ensure(ticketId);
      await applyCredential(tx,ticketId,target.id,actor.capability,afterCommit);
    }};
  }
  if (["members.deactivate","members.reactivate","members.transfer-ownership"].includes(actor.route)) {
    const base = z.object({memberRef:ref}).strict();
    const input = actor.route === "members.transfer-ownership" ? base.extend({ownerRef:ref}).parse(raw)
      : actor.route === "members.reactivate" ? base.extend({nextStatus:z.enum(["ACTIVE","INVITED"])}).parse(raw)
      : base.parse(raw);
    const target = await currentMember(tx,workspace.id,input.memberRef);
    ensure(target.userId !== actor.userId);
    const user = await tx.user.findUniqueOrThrow({where:{id:actor.userId},select:{id:true,name:true}});
    const owners = await tx.membership.findMany({where:{workspaceId:workspace.id,role:"OWNER",status:"ACTIVE"},take:2});
    const snapshot = [target.id,target.status,target.updatedAt,target.role,target.user,owners.map(o=>[o.id,o.updatedAt])];
    if ("ownerRef" in input) {
      const owner = await currentMember(tx,workspace.id,ref.parse(input.ownerRef));
      const me = await tx.membership.findUniqueOrThrow({where:{workspaceId_userId:{workspaceId:workspace.id,userId:user.id}}});
      ensure(owners.length === 1 && owners[0].id === owner.id && validateOwnershipTransfer({
        actorRole:me.role,actorUserId:user.id,targetRole:target.role,targetStatus:target.status,targetUserId:target.userId,
      }).ok);
      return {input,snapshot,apply:async () => {
        ensure((await transferOwnerInTx(tx,workspace.id,user,{membershipId:target.id,ownerId:owner.id},false)).ok);
      }};
    }
    const nextStatus = "nextStatus" in input ? z.enum(["ACTIVE","INVITED"]).parse(input.nextStatus) : "INACTIVE";
    ensure(allowsMemberChange(me,target));
    ensure((target.status === "INACTIVE") === (nextStatus !== "INACTIVE"));
    ensure(target.role !== "OWNER" || nextStatus !== "ACTIVE" || owners.length === 0);
    ensure(validateMembershipStatusTransition({currentStatus:target.status,nextStatus,targetRole:target.role,activeOwnerCount:owners.length}).ok);
    return {input,snapshot,apply:async () => {
      const { revokedDevices } = await changeStatusInTx(tx,workspace,user,target,nextStatus);
      afterCommit(() => notifySeatDevicesRevoked(revokedDevices));
    }};
  }
  if (actor.route === "members.add") {
    const input = add.parse(raw);
    ensure(allowsMemberChange(me,null,input.role));
    return {input, ...await invitation(tx,workspace,actor,input)};
  }
  const input = actor.route === "members.edit" ? edit.parse(raw)
    : actor.route === "members.change-role" ? change.parse(raw) : group.parse(raw);
  const m = await currentMember(tx,workspace.id,input.memberRef);
  ensure(allowsMemberChange(me,m,"role" in input ? input.role : undefined));
  const snapshot = [m.id,m.updatedAt,m.status,m.role,m.user];
  const expected = {name:m.user.name.trim(),email:m.user.email.endsWith("@placeholder.helm.local") && m.user.phone || m.user.email,
    role:m.role,title:(m.title ?? "").trim(),groupTag:(m.groupTag ?? "").trim(),rolePresetKey:m.rolePresetKey ?? undefined};
  if ("role" in input) ensure(m.userId !== actor.userId && m.role !== "OWNER" &&
    validateMembershipRoleTransition({currentRole:m.role,nextRole:input.role,currentStatus:m.status,
      activeOwnerCount:await tx.membership.count({where:{workspaceId:workspace.id,role:"OWNER",status:{not:"INACTIVE"}}})}).ok);
  const data = editSchema.parse({...expected,...input,rolePresetKey:"rolePresetKey" in input ?
    input.rolePresetKey ?? undefined : expected.rolePresetKey,membershipId:m.id,expected});
  return {input,snapshot,apply:async () => {
    if ("groupTag" in input || "role" in input) {
      await tx.membership.update({where:{id:m.id},data:"role" in input ? {role:input.role} : {groupTag:input.groupTag || null}});
      await insertAuditLog({
        workspaceId:workspace.id,userId:actor.userId,actor:"Operator terminal",actorType:"USER",
        targetType:"Membership",targetId:m.id,
        ...("role" in input ? {
          actionType:"ORGANIZATION_MEMBER_ROLE_UPDATED",summary:"Updated member role",
          payload:{previousRole:m.role,nextRole:input.role,membershipStatus:m.status},
        } : {
          actionType:"ORGANIZATION_MEMBER_GROUP_TAG_UPDATED",summary:"Updated member group tag",
          payload:{groupTagPresent:Boolean(input.groupTag)},
        }),
      },{client:tx});
      return;
    }
    const user = await tx.user.findUniqueOrThrow({where:{id:actor.userId},select:{id:true,name:true}});
    ensure((await editMemberInTx(tx,workspace,user,data,false)).ok);
  }};
}

// Host runs this with Serializable isolation, fresh channel/tenant validation and a mandatory transactional audit.
export async function memberCommand(tx: Tx, actor: ConfirmationActor, raw: unknown, binding:string, afterCommit:AfterCommit) {
  ensure(Object.hasOwn(memberWriteScopes, actor.route)
    && actor.capability === memberWriteScopes[actor.route as keyof typeof memberWriteScopes]);
  const {workspaceId,userId} = actor;
  const me = await tx.membership.findUnique({where:{workspaceId_userId:{workspaceId,userId}}});
  ensure(me && allowsMemberAction(me, actor.capability));
  const request = frame.parse(raw);
  const {operationKey,phase} = request;
  const ticket = await tx.businessActionConfirmation.findUnique({where:{workspaceId_userId_operationKeyDigest:{
    workspaceId,userId,operationKeyDigest:digestAiDeviceSecret(operationKey)}},select:{id:true}});
  if (phase==="cancel" || phase==="status") {
    ensure(ticket);
    if (phase==="cancel") afterCommit(()=>clearCredential(ticket.id));
    return phase==="cancel" ? cancelBusinessActionConfirmation(tx,actor,ticket.id)
      : readBusinessActionConfirmation(actor,ticket.id,undefined,tx);
  }
  const workspace = await tx.workspace.findUniqueOrThrow({where:{id:workspaceId}});
  const work = await plan(tx,actor,me,workspace,request.input,afterCommit,ticket?.id);
  const snapshot = digestAiDeviceSecret(JSON.stringify([binding,me.id,me.role,workspace.configuration,work.snapshot]));
  const intent: ConfirmationIntent = { operationKey, approval:{kind:"presence"}, reauth:true,
    body:{ action:actor.capability, input:work.input, snapshot } };
  if (phase==="prepare") {
    const summary = [actor.capability, operationKey, JSON.stringify(work.input),
      actor.route==="members.add" ? "仅添加受邀成员，不发送通知。已有账号保留原姓名。" : "请核对目标成员引用和修改内容。"].join("\n");
    return prepareBusinessActionConfirmation(tx,actor,intent,summary);
  }
  ensure(ticket && ticket.id===request.confirmationRef);
  await consumeBusinessActionConfirmation(tx,actor,ticket.id,intent);
  await work.apply();
  return readBusinessActionConfirmation(actor,ticket.id,undefined,tx);
}
