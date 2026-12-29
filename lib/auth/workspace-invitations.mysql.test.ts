import { randomUUID } from "node:crypto";
import { describe, it, expect, vi } from "vitest";
import { db } from "@/lib/db";
import { answerInvitation, inviteExisting, pendingInvitations, registerExplicitInvitations } from "./workspace-invitations";

const actor = vi.hoisted(() => ({
  requireCurrentUser:vi.fn(), getCurrentWorkspace:vi.fn(), getCurrentMembership:vi.fn(),
}));
vi.mock("next/cache",()=>({revalidatePath: vi.fn()}));
vi.mock("next/headers",()=>({headers:async()=>new Headers({host:"localhost:3000"})}));
vi.mock("@/lib/auth/session",async importOriginal=>({
  ...await importOriginal<typeof import("@/lib/auth/session")>(), ...actor,
}));

const enabled = process.env.INVITATIONS_MYSQL === "1";
if (enabled) {
  const target = new URL(process.env.DATABASE_URL!);
  if (target.hostname !== "127.0.0.1" || target.pathname !== "/helm_personal_pair_test") throw Error("Isolated database required");
  registerExplicitInvitations();
}
async function fixture() {
  const userId = randomUUID(), inviterId = randomUUID();
  const contact = userId+"@example.invalid";
  await db.user.createMany({data:[userId,inviterId].map(id=>({id,name:"Test",email:id+"@example.invalid",emailVerifiedAt:new Date()}))});
  const org = await db.workspace.create({data:{slug:randomUUID(),name:"Test organization",
    memberships:{create:{userId:inviterId,role:"OWNER"}}}});
  const workspaceId = org.id;
  const own = await db.workspace.create({data:{slug:randomUUID(),name:"Personal",personalOwnerUserId:userId,
    memberships:{create:{userId,role:"OWNER"}}}});
  const login = (id:string,ws:string)=>db.authSession.create({data:{userId:id,activeWorkspaceId:ws,sessionKeyHash:randomUUID(),
    providerType:"PASSWORD",expiresAt:new Date(Date.now()+600000)}});
  const session = (await login(userId,own.id)).id;
  const other = (await login(inviterId,org.id)).id;
  const issue = (role:"MEMBER"|"OPERATOR"|"OWNER"="MEMBER")=>db.$transaction(tx=>inviteExisting(tx,{
    workspaceId,inviterId,userId,contact,role,persona:"Test",rolePresetKey:"GENERAL_OPERATOR",definitionJson:"{}",
  }));
  const list = (s=session)=>db.$transaction(tx=>pendingInvitations(tx,s));
  const answer = (id:string,yes=true,s=session)=>db.$transaction(tx=>answerInvitation(tx,s,id,yes));
  const member = ()=>db.membership.findUnique({where:{workspaceId_userId:{workspaceId,userId}}});
  await issue();
  const [item] = await list();
  expect(item.name).toBe(org.name);
  return {userId,workspaceId,session,inviterId,own,other,issue,list,answer,member,id:item.id};
}

describe.skipIf(!enabled)("explicit organization invitations",()=>{
  it("routes settings through explicit acceptance without disclosing an existing account",async()=>{
    const f=await fixture();
    await f.answer(f.id,false);
    const {addOrganizationMemberAction}=await import("@/features/settings/actions");
    actor.requireCurrentUser.mockResolvedValue({id:f.inviterId,name:"Manager"});
    actor.getCurrentWorkspace.mockResolvedValue(await db.workspace.findUniqueOrThrow({where:{id:f.workspaceId}}));
    actor.getCurrentMembership.mockResolvedValue({role:"OWNER"});
    const response=await addOrganizationMemberAction({email:f.userId+"@example.invalid",role:"MEMBER"});
    expect(response).toEqual({ok:true,submitted:true});
    expect(await f.member()).toBeNull();
    const [item]=await f.list();
    expect(await f.answer(item.id)).toBe(true);
    expect(await f.member()).toMatchObject({status:"ACTIVE",role:"MEMBER"});
  },30000);
  it("prevents pre-acceptance access, stale approvals, account swaps and duplicate activation",async()=>{
    const f=await fixture();
    expect(await f.member()).toBeNull();
    expect(await f.list(f.other)).toEqual([]);
    expect(await f.answer(f.id,true,f.other)).toBe(false);
    await expect(f.issue("OWNER")).rejects.toThrow();
    await f.issue("OPERATOR");
    expect(await f.answer(f.id)).toBe(false);
    const [item]=await f.list();
    const replies=await Promise.all(Array.from({length:5},()=>f.answer(item.id)));
    expect(replies.filter(Boolean)).toHaveLength(1);
    expect(await f.member()).toMatchObject({role:"OPERATOR",status:"ACTIVE"});
    expect((await db.authSession.findUniqueOrThrow({where:{id:f.session}})).activeWorkspaceId).toBe(f.own.id);
    expect(await db.auditLog.count({where:{workspaceId:f.workspaceId,actionType:"WORKSPACE_INVITATION_ACCEPTED"}})).toBe(1);
    await f.issue();
    expect(await f.list()).toEqual([]);
    expect((await f.member())?.role).toBe("OPERATOR");
  });
  it.each(["decline","expired","revoked","demoted","suspended","contact","unverified","external"])("fails closed on %s",async mode=>{
    const {id,userId,session,inviterId,workspaceId,answer,member,own}=await fixture();
    if(mode==="decline") expect(await answer(id,false)).toBe(true);
    if(mode==="expired") await db.workspaceJoinInvitation.update({where:{id},data:{expiresAt:new Date(0)}});
    if(mode==="revoked") await db.authSession.update({where:{id:session},data:{revokedAt:new Date()}});
    if(mode==="demoted") await db.membership.updateMany({where:{workspaceId,userId:inviterId},data:{role:"MEMBER"}});
    if(mode==="suspended") await db.workspace.update({where:{id:workspaceId},data:{status:"SUSPENDED"}});
    if(mode==="contact") await db.user.update({where:{id:userId},data:{email:randomUUID()+"@example.invalid"}});
    if(mode==="unverified") await db.user.update({where:{id:userId},data:{emailVerifiedAt:null}});
    if(mode==="external") await db.membership.updateMany({where:{workspaceId:own.id,userId},data:{accessScope:"external"}});
    expect(await answer(id)).toBe(false);
    expect(await member()).toBeNull();
  });
});
