import {randomUUID} from "node:crypto";
import {describe,expect,it,vi} from "vitest";
import {db} from "@/lib/db";
import {addOrganizationMemberAction} from "./actions";
import {createSession} from "@/lib/auth/session";
import {hashPassword} from "@/lib/auth/formal-auth";
import {registerAccountPolicy} from "@/lib/auth/platform-account-authority";
import {findMembershipsWithExistingUsers} from "@/lib/auth/membership-with-user";
import {changeAccount,listAccounts,type AccountPage} from "./platform-accounts";
import {teamMemberWhere} from "./platform-team-filter";

const caller=vi.hoisted(()=>({id:"",workspaceId:""}));
vi.mock("@/lib/auth/session",async(importOriginal)=>({
  ...await importOriginal<typeof import("@/lib/auth/session")>(),
  requireCurrentUser:async()=>({id:caller.id,name:"Admin"}),
  getCurrentWorkspace:async()=>({id:caller.workspaceId,name:"first",defaultLocale:"zh-CN"}),
  getCurrentMembership:async()=>({role:"ADMIN"}),
}));
vi.mock("@/lib/auth/trusted-public-origin",()=>({resolveTrustedPublicOrigin:()=>"https://example.invalid"}));
vi.mock("next/headers",()=>({cookies:async()=>({get:()=>undefined}),headers:async()=>new Headers()}));
const enabled=process.env.SEAT_DEVICE_MYSQL_REQUIRED==="1";
if(enabled&&(!process.env.SEAT_DEVICE_DATABASE_URL||process.env.DATABASE_URL!==process.env.SEAT_DEVICE_DATABASE_URL))
  throw Error("Isolated membership database required");
const run=enabled?describe.sequential:describe.skip;
run("global account holds",()=>{
  it("isolates teams, checks commit authority, revokes sessions and restores only the prior memberships",async()=>{
    const key=randomUUID();
    const password=randomUUID()+"A7";
    const spaces=await Promise.all(["platform","first","second"].map(name=>
      db.workspace.create({data:{slug:name+key,name}})));
    const [platform,first,second]=spaces;
    const admin=await db.user.create({data:{name:"Admin",email:key+"a@example.com",passwordHash:hashPassword(password)}});
    const target=await db.user.create({data:{name:"Account",email:key+"t@example.com"}});
    const manager=await db.membership.create({data:{workspaceId:platform.id,userId:admin.id,role:"ADMIN"}});
    const session=(userId:string,activeWorkspaceId:string)=>db.authSession.create({data:{userId,activeWorkspaceId,
      sessionKeyHash:randomUUID(),providerType:"PASSWORD",expiresAt:new Date(Date.now()+600000)}});
    const adminSession=await session(admin.id,platform.id);
    const otherSession=await session(target.id,first.id);
    const actor={workspaceId:platform.id,userId:admin.id,sessionId:adminSession.id,membershipId:manager.id};
    let reads=0,denyOn=0;
    registerAccountPolicy({workspace:()=>platform.id,allowed:async()=>++reads!==denyOn});
    const input={search:target.email,page:1,deleted:false};
    const team=(workspaceId:string)=>findMembershipsWithExistingUsers({where:teamMemberWhere(workspaceId)});
    type Row=AccountPage["rows"][number];
    const cmd=(r:Row)=>({id:r.id,revision:r.revision,password,action:"delete" as const});
    try{
      const joinedAt = new Date("2020-01-01T00:00:00.000Z");
      const m=await db.membership.create({data:{workspaceId:first.id,userId:target.id,role:"OWNER",joinedAt}});
      await db.membership.create({data:{workspaceId:second.id,userId:target.id,role:"MEMBER",status:"INVITED",joinedAt}});
      const owner=(await listAccounts(actor,input)).rows[0];
      expect(owner.links).toHaveLength(2);
      expect((await listAccounts(actor,{...input,workspace:first.id,role:"MEMBER"})).count).toBe(0);
      await expect(changeAccount(actor,cmd(owner))).rejects.toThrow();
      await db.membership.update({where:{id:m.id},data:{role:"ADMIN"}});
      const row=(await listAccounts(actor,input)).rows[0];
      expect(await changeAccount(actor,{...cmd(row),password:"incorrect"})).toBe(false);
      denyOn=reads+2;
      await expect(changeAccount(actor,cmd(row))).rejects.toThrow();
      expect((await team(first.id))[0].status).toBe("ACTIVE");
      expect((await db.authSession.findUniqueOrThrow({where:{id:otherSession.id}})).revokedAt).toBeNull();
      const outcomes=await Promise.allSettled([changeAccount(actor,cmd(row)),changeAccount(actor,cmd(row))]);
      expect(outcomes.filter(x=>x.status==="fulfilled"&&x.value)).toHaveLength(1);
      expect((await listAccounts(actor,input)).count).toBe(0);
      expect(await team(first.id)).toHaveLength(0);
      expect(await team(second.id)).toHaveLength(0);
      expect((await db.authSession.findUniqueOrThrow({where:{id:otherSession.id}})).revokedAt).toBeTruthy();
      await expect(createSession({userId:target.id,email:target.email,workspaceId:first.id,providerType:"PASSWORD"}))
        .rejects.toThrow("Account unavailable");
      caller.id=admin.id;caller.workspaceId=platform.id;
      expect(await addOrganizationMemberAction({email:target.email,role:"MEMBER"}))
        .toMatchObject({ok:false,error:"该账号当前不可用"});
      expect(await db.membership.count({where:{userId:target.id}})).toBe(2);
      const removed=(await listAccounts(actor,{...input,deleted:true})).rows[0];
      expect(await changeAccount(actor,{...cmd(removed),action:"undelete"})).toBe(true);
      expect((await team(first.id))[0].status).toBe("INACTIVE");
      const held=(await listAccounts(actor,input)).rows[0];
      const resumedAfter = Date.now();
      expect(await changeAccount(actor,{...cmd(held),action:"resume"})).toBe(true);
      const restored = await db.membership.findMany({where:{userId:target.id}});
      expect(restored.find(link => link.workspaceId === first.id)?.joinedAt.getTime()).toBeGreaterThanOrEqual(resumedAfter);
      expect(restored.find(link => link.workspaceId === second.id)?.joinedAt).toEqual(joinedAt);
      expect((await team(first.id))[0].status).toBe("ACTIVE");
      expect((await team(second.id))[0].status).toBe("INVITED");
      const current=(await listAccounts(actor,input)).rows[0];
      expect(await changeAccount(actor,{...cmd(current),action:"rename",name:"Updated"})).toBe(true);
      expect((await team(second.id))[0].user.name).toBe("Updated");
    }finally{
      const userId={in:[admin.id,target.id]};
      await db.auditLog.deleteMany({where:{workspaceId:platform.id}});
      await db.authSession.deleteMany({where:{userId}});
      await db.accountHold.deleteMany({where:{userId}});
      await db.membership.deleteMany({where:{userId}});
      await db.user.deleteMany({where:{id:userId}});
      await db.workspace.deleteMany({where:{id:{in:spaces.map(w=>w.id)}}});
    }
  });
});
