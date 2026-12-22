import "server-only";
import { withProofSlot } from "./member-proof-limit";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { db } from "@/lib/db";
import type { Prisma } from "@prisma/client";
import { requireActivationClaim, confirmPrivateCredential, readBusinessActionConfirmationForWebsite } from "@/lib/ai-device/business-action-confirmation";
import { directoryRefSql } from "@/lib/auth/member-directory";
import { resolveReset } from "@/lib/auth/managed-reset";
import { hashPassword, verifyPassword } from "@/lib/auth/formal-auth";
import { passwordCommand, resetConfirmedMember } from "@/lib/auth/password-management";
import { issueConfirmedActivation, validateActivationDelivery } from "@/lib/auth/member-activation.service";
import { notifySeatDevicesRevoked } from "@/lib/seat-device/revocation-observer";

type Web = {userId:string;workspaceId:string;authSessionId:string};
type Proof = Web & { until:number; capability:string; targetId:string; oldHash:string; newHash?:string };
const issue = "account.member-activation.issue";
const reset = "account.member.reset-password";
const failure = () => new Error("credential_unavailable");

type Delivery = Web & {activationId:string;token:string;until:number};
type Tx = Prisma.TransactionClient;

// The trusted host supplies a sealed store for the whole request. Never fall back
// to process memory if a configured backend fails or cannot authenticate a row.
export interface MemberHandoff {
  put(tx:Tx, ref:string, value:Proof):Promise<void>;
  takeProof(tx:Tx, ref:string):Promise<Proof>;
  deliver(tx:Tx, ref:string, value:Delivery):Promise<void>;
  takeDelivery(tx:Tx, ref:string):Promise<Delivery>;
}
const shared = new AsyncLocalStorage<MemberHandoff>();
export function withMemberHandoff<T>(store:MemberHandoff, work:()=>Promise<T>) {
  if (!store) throw failure();
  return shared.run(store, work);
}

// Only the trusted website host installs this binding. The executor must pass
// its own store explicitly and cannot silently use the website identity.
const hostKey = Symbol.for("helm.member.website-handoff.v1");
type Host = { website?: MemberHandoff; pending: Map<string,number>; recent: Map<string,{workspaceId:string}> };
const host:Host = ((globalThis as typeof globalThis & {[hostKey]?:Host})[hostKey] ??=
  {pending:new Map(),recent:new Map()});

export function registerMemberWebsiteHandoff(store:MemberHandoff) {
  if (!store || host.website) throw failure();
  host.website=store;
  return () => { if (host.website===store) delete host.website; };
}
function websiteStore() {
  const store=shared.getStore() ?? host.website;
  if (!store) throw failure();
  return store;
}

export async function authorizeCredential(web: Web, ref:string, raw:unknown) {
  const store=websiteStore();
  return withProofSlot(web.workspaceId,host.recent,host.pending,async()=>{
    await authorizeWithStore(web,ref,raw,store);
    // Keep only a local quota marker. No proof or delivery is held in memory.
    const marker={workspaceId:web.workspaceId};
    host.recent.set(ref,marker);
    setTimeout(()=>{ if (host.recent.get(ref)===marker) host.recent.delete(ref); },120000).unref();
  });
}

async function authorizeWithStore(web:Web,ref:string,raw:unknown,store:MemberHandoff) {
  const ticket = await readBusinessActionConfirmationForWebsite(web,ref);
  const capability = ticket.capability;
  if (![reset,issue].includes(capability) || ticket.state !== "pending" || !ticket.reauth) throw failure();
  const {memberRef} = z.object({memberRef:z.string().regex(/^mem:[a-f0-9]{64}$/)}).strict().parse(JSON.parse(ticket.summary.split("\n")[2]));
  const rows = await db.$queryRaw<{id:string}[]>`SELECT m.id FROM Membership m WHERE m.workspaceId=${web.workspaceId}
    AND m.accessScope IS NULL AND ${directoryRefSql}=${memberRef}`;
  if (rows.length!==1) throw failure();
  const targetId=rows[0].id;
  const admin=await db.user.findUniqueOrThrow({where:{id:web.userId},select:{passwordHash:true}});
  if (!admin.passwordHash) throw failure();
  let proof:Proof;
  let current:string;
  if (capability === reset) {
    const parsed=passwordCommand.omit({membershipId:true}).extend({repeat:z.string().max(256)}).strict().parse(raw);
    if (parsed.newPassword!==parsed.repeat) throw failure();
    const decision=await db.$transaction(tx => resolveReset(tx,{...web,sessionId:web.authSessionId},{membershipId:targetId}));
    if (!decision.ok || !decision.target.user.passwordHash) throw failure();
    current=parsed.currentPassword;
    proof={...web,until:Date.now()+120000,capability,targetId,oldHash:decision.target.user.passwordHash,newHash:hashPassword(parsed.newPassword)};
    await confirmPrivateCredential(web,ref,current,capability,async tx=>{
      if (verifyPassword(parsed.newPassword,proof.oldHash)) throw failure();
      await store.put(tx,ref,proof);
    });
  } else {
    current=z.object({currentPassword:z.string().min(8).max(256)}).strict().parse(raw).currentPassword;
    proof={...web,until:Date.now()+120000,capability,targetId,oldHash:admin.passwordHash};
    await confirmPrivateCredential(web,ref,current,capability,async tx=>{ await store.put(tx,ref,proof); });
  }
}
export function clearCredential(ref:string) { host.recent.delete(ref); }

export async function applyCredential(tx:Prisma.TransactionClient, ref:string, targetId:string, capability:string,
  afterCommit:(callback:()=>void)=>void) {
  const store = shared.getStore();
  if (!store) throw failure();
  const proof=await store.takeProof(tx,ref);
  if (!proof || Date.now()>=proof.until || proof.targetId!==targetId || proof.capability!==capability) throw failure();
  const {userId,workspaceId,authSessionId}=proof;
  const row=await tx.businessActionConfirmation.findFirst({where:{id:ref,userId,workspaceId,confirmedSessionId:authSessionId,
    capability,status:"consumed",reauth:true,passwordVerifiedAt:{not:null}}});
  if (!row) throw failure();
  if (capability===reset && proof.newHash) {
    const result=await resetConfirmedMember(tx,{userId,workspaceId,sessionId:authSessionId},targetId,proof.oldHash,proof.newHash);
    afterCommit(()=>{clearCredential(ref);notifySeatDevicesRevoked(result.notices);});
  } else if (capability===issue) {
    const {token,activationId}=await issueConfirmedActivation(tx,{issuerUserId:userId,issuerSessionId:authSessionId,workspaceId,membershipId:targetId},proof.oldHash);
    const value={userId,workspaceId,authSessionId,activationId,token,until:Date.now()+120000};
    await store.deliver(tx,ref,value);
    afterCommit(()=>clearCredential(ref));
  } else throw failure();
}

export async function claimCredential(web:Web,ref:string) {
  const store=websiteStore();
  const value=await db.$transaction(async tx=>{
    const item=await store.takeDelivery(tx,ref);
    if (!item || Date.now()>=item.until || web.userId!==item.userId ||
        web.workspaceId!==item.workspaceId || web.authSessionId!==item.authSessionId) throw failure();
    await validateActivationDelivery(tx,item);
    await requireActivationClaim(tx,web,ref);
    if (Date.now()>=item.until) throw failure();
    return item;
  },{isolationLevel:"Serializable"});
  return value.token;
}
