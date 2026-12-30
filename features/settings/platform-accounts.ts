import "server-only";
import {createHash,randomUUID} from "node:crypto";
import {Prisma,MembershipStatus,WorkspaceRole} from "@prisma/client";
import {z} from "zod";
import {db} from "@/lib/db";
import {writeAuditLog} from "@/lib/audit";
import {canManageAccounts,type AccountActor} from "@/lib/auth/platform-account-authority";
import {allowsMemberChange} from "@/lib/auth/member-rank";
import {confirmCurrentPassword} from "@/lib/auth/password-management";
import {notifySeatDevicesRevoked,type SeatDeviceRevocationNotice} from "@/lib/seat-device/revocation-observer";
import {changeStatusInTx} from "./member-transitions";

const query = z.object({
  page:z.number().int().positive().max(100000), deleted:z.boolean(), search:z.string().trim().max(100),
  workspace:z.string().min(1).max(191).optional(), role:z.nativeEnum(WorkspaceRole).optional(),
  status:z.nativeEnum(MembershipStatus).optional(),
}).strict();
const command=z.object({
  id:z.string().min(1).max(191),revision:z.string().regex(/^[0-9a-f]{64}$/),
  action:z.enum(["rename","disable","delete","undelete","resume"]),
  name:z.string().trim().min(1).max(40).regex(/^[^\p{Cc}\p{Cf}]+$/u).optional(),
  password:z.string().min(1).max(256),
}).strict();
export type AccountQuery=z.infer<typeof query>;
export type AccountCommand=z.infer<typeof command>;
type Tx=Prisma.TransactionClient;
const select={
  id:true,name:true,email:true,updatedAt:true,lastLoginAt:true,
  accountHold:{select:{held:true,deleted:true,revision:true,members:true}},
  memberships:{orderBy:{id:"asc"},select:{id:true,workspaceId:true,role:true,status:true,
    updatedAt:true,accessScope:true,joinedAt:true,workspace:{select:{name:true}}}},
} satisfies Prisma.UserSelect;
type Row=Prisma.UserGetPayload<{select:typeof select}>;
function project(row:Row){
  return {
    id:row.id,name:row.name,email:row.email.endsWith("@placeholder.helm.local")?null:row.email,
    lastLogin:row.lastLoginAt?.toISOString(),held:!!row.accountHold?.held,deleted:!!row.accountHold?.deleted,
    revision:createHash("sha256").update(JSON.stringify(row)).digest("hex"),
    links:row.memberships.map(m=>({id:m.workspaceId,name:m.workspace.name,role:m.role,status:m.status})),
  };
}
const saved=z.array(z.object({id:z.string(),workspaceId:z.string(),role:z.nativeEnum(WorkspaceRole),
  status:z.nativeEnum(MembershipStatus),stamp:z.string(),scope:z.string().nullable()}));

/**
 * The roles an operator must not be below to manage an account: those not inactive, and the one in the platform
 * workspace whatever its status. Holding an account makes every membership inactive, so a held account counts each role
 * on record, before the hold or now; a record that cannot be read or misses a membership counts as an owner's.
 */
function guardedRoles(row:Row,platform:string):WorkspaceRole[]{
  if(!row.accountHold?.held)
    return row.memberships.filter(m=>m.status!=="INACTIVE"||m.workspaceId===platform).map(m=>m.role);
  let before:z.infer<typeof saved>;
  try{before=saved.parse(JSON.parse(row.accountHold.members));}catch{return ["OWNER"];}
  if(!row.memberships.every(m=>before.some(old=>old.id===m.id)))return ["OWNER"];
  return [...before,...row.memberships].map(m=>m.role);
}
/** Judged on the operator's platform role as this transaction reads it, by the hierarchy member changes follow. */
async function accountGuard(tx:Tx,actor:AccountActor){
  const me=await tx.membership.findUniqueOrThrow({where:{id:actor.membershipId},select:{userId:true,role:true}});
  return (row:Row)=>guardedRoles(row,actor.workspaceId).every(role=>allowsMemberChange(me,{userId:row.id,role}));
}

const options={isolationLevel:Prisma.TransactionIsolationLevel.Serializable,timeout:12000,maxWait:3000};
function check(value:unknown):asserts value { if (!value) throw Error("account_unavailable"); }

export async function listAccounts(actor:AccountActor,input:AccountQuery) {
  const q=query.parse(input);
  return db.$transaction(async tx=>{
    check(await canManageAccounts(tx,actor));
    const term=q.search.replace(/[\\%_]/g,"\\$&");
    const where:Prisma.UserWhereInput={
      ...(q.deleted?{accountHold:{is:{deleted:true}}}:{NOT:{accountHold:{is:{deleted:true}}}}),
      ...(term?{OR:[{name:{contains:term}},{email:{contains:term}}]}:{}),
      ...(q.workspace||q.role||q.status?{memberships:{some:{workspaceId:q.workspace,role:q.role,status:q.status}}}:{}),
    };
    const count=await tx.user.count({where});
    const rows=await tx.user.findMany({where,select,orderBy:[{name:"asc"},{id:"asc"}],skip:(q.page-1)*20,take:20});
    const workspaces=await tx.workspace.findMany({select:{id:true,name:true},orderBy:{name:"asc"}});
    const logs=await tx.auditLog.findMany({where:{workspaceId:actor.workspaceId,targetType:"PlatformAccount"},
      orderBy:{createdAt:"desc"},take:50,select:{id:true,actor:true,actionType:true,targetId:true,createdAt:true}});
    const manageable=await accountGuard(tx,actor);
    return {count,rows:rows.map(row=>({...project(row),locked:!manageable(row)})),workspaces,logs,viewer:actor.userId};
  },options);
}
export type AccountPage=Awaited<ReturnType<typeof listAccounts>>;
async function suspend(tx:Tx,row:Row,actor:{id:string;name:string},deleted:boolean,now:Date) {
  const revoked:SeatDeviceRevocationNotice[]=[];
  const members=[];
  for (const m of row.memberships) {
    const result=m.status==="INACTIVE"?null:await changeStatusInTx(tx,{id:m.workspaceId},actor,{...m,userId:row.id},"INACTIVE");
    if(result) revoked.push(...result.revokedDevices);
    members.push({id:m.id,workspaceId:m.workspaceId,status:m.status,role:m.role,scope:m.accessScope,
      stamp:(result?.updated.updatedAt??m.updatedAt).toISOString()});
  }
  await tx.authSession.updateMany({where:{userId:row.id,revokedAt:null},data:{revokedAt:now}});
  await tx.memberActivationToken.updateMany({where:{userId:row.id,revokedAt:null,consumedAt:null},data:{revokedAt:now}});
  const snapshot={held:true,deleted,members:JSON.stringify(members),revision:randomUUID()};
  await tx.accountHold.upsert({where:{userId:row.id},create:{userId:row.id,...snapshot},update:snapshot});
  return revoked;
}

async function resume(tx:Tx,row:Row) {
  const hold=await tx.accountHold.findUniqueOrThrow({where:{userId:row.id}});
  check(hold.held&&!hold.deleted);
  const previous=saved.parse(JSON.parse(hold.members));
  check(previous.length===row.memberships.length);
  for(const [i,m] of row.memberships.entries()){
    const old=previous[i];
    check(m.id===old.id&&m.workspaceId===old.workspaceId&&m.role===old.role&&m.accessScope===old.scope&&
      m.status==="INACTIVE"&&m.updatedAt.toISOString()===old.stamp);
    if (old.status === MembershipStatus.ACTIVE) {
      await tx.membership.update({
        where: { id: m.id },
        data: { status: MembershipStatus.ACTIVE, joinedAt: new Date() },
      });
    } else if (old.status === MembershipStatus.INVITED) {
      await tx.membership.update({ where: { id: m.id }, data: { status: MembershipStatus.INVITED } });
    }
  }
  await tx.accountHold.update({where:{userId:row.id},data:{held:false,members:"[]",revision:randomUUID()}});
}

export async function changeAccount(actor:AccountActor,input:AccountCommand){
  const c=command.parse(input);
  const result=await db.$transaction(async tx=>{
    check(await canManageAccounts(tx,actor));
    check(actor.userId!==c.id);
    const operator=await tx.user.findUniqueOrThrow({where:{id:actor.userId},select:{id:true,name:true,email:true,passwordHash:true}});
    const [clock]=await tx.$queryRaw<{now:Date}[]>`SELECT UTC_TIMESTAMP(3) AS now`;
    if(!await confirmCurrentPassword(tx,operator,c.password,clock.now))return null;
    const row=await tx.user.findUniqueOrThrow({where:{id:c.id},select});
    check(row.id===c.id&&project(row).revision===c.revision);
    check((await accountGuard(tx,actor))(row));
    let notices:SeatDeviceRevocationNotice[]=[];
    if(c.action==="rename"){
      check(!row.accountHold?.deleted&&c.name&&c.name!==row.name);
      await tx.user.update({where:{id:row.id},data:{name:c.name}});
    }else if(c.action==="resume"){
      await resume(tx,row);
    }else if(row.accountHold?.held){
      check(c.action===(row.accountHold.deleted?"undelete":"delete"));
      await tx.accountHold.update({where:{userId:row.id},data:{deleted:c.action==="delete",revision:randomUUID()}});
    }else{
      check(c.action==="delete"||c.action==="disable");
      notices=await suspend(tx,row,operator,c.action==="delete",clock.now);
    }
    check(await canManageAccounts(tx,actor));
    await writeAuditLog({workspaceId:actor.workspaceId,userId:actor.userId,actor:operator.name,actorType:"USER",
      actionType:"PLATFORM_ACCOUNT_"+c.action.toUpperCase(),targetType:"PlatformAccount",targetId:row.id,
      summary:"Platform account "+c.action,payload:{memberships:row.memberships.length}}, {client:tx});
    return notices;
  },options);
  if(result===null)return false;
  notifySeatDevicesRevoked(result);
  return true;
}
