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

// Isolated single-process handoff. Losing the process loses the proof, never a reason to execute again.
const key = Symbol.for("helm.member.private-handoff.v1");
type Slots = { pending?:Map<string,number>; proofs:Map<string,Proof>; deliveries:Map<string,Web & {activationId:string;token:string;until:number}> };
const slots: Slots = ((globalThis as typeof globalThis & {[key]?: Slots})[key] ??= {proofs:new Map(), deliveries:new Map()});
function hold<T>(map:Map<string,T>, ref:string, value:T) {
  map.set(ref,value);
  setTimeout(() => { if (map.get(ref)===value) map.delete(ref); },120000).unref();
}
export async function authorizeCredential(web: Web, ref:string, raw:unknown) {
  const store = shared.getStore();
  const confirm = () => authorizeWithStore(web,ref,raw,store);
  if (store) return confirm();
  return withProofSlot(web.workspaceId,slots.proofs,slots.pending ??= new Map(),confirm);
}

async function authorizeWithStore(web:Web,ref:string,raw:unknown,store:MemberHandoff|undefined) {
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
      if (store) await store.put(tx,ref,proof);
    });
  } else {
    current=z.object({currentPassword:z.string().min(8).max(256)}).strict().parse(raw).currentPassword;
    proof={...web,until:Date.now()+120000,capability,targetId,oldHash:admin.passwordHash};
    await confirmPrivateCredential(web,ref,current,capability,async tx=>{ if (store) await store.put(tx,ref,proof); });
  }
  if (!store) hold(slots.proofs,ref,proof);
}
export function clearCredential(ref:string) { slots.proofs.delete(ref); }

export async function applyCredential(tx:Prisma.TransactionClient, ref:string, targetId:string, capability:string,
  afterCommit:(callback:()=>void)=>void) {
  const store = shared.getStore();
  const proof=store ? await store.takeProof(tx,ref) : slots.proofs.get(ref);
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
    if (store) await store.deliver(tx,ref,value);
    else afterCommit(()=>{clearCredential(ref);hold(slots.deliveries,ref,value);});
  } else throw failure();
}

export async function claimCredential(web:Web,ref:string) {
  const store=shared.getStore();
  const value=await db.$transaction(async tx=>{
    const item=store ? await store.takeDelivery(tx,ref) : slots.deliveries.get(ref);
    if (!item || Date.now()>=item.until || web.userId!==item.userId ||
        web.workspaceId!==item.workspaceId || web.authSessionId!==item.authSessionId) throw failure();
    await validateActivationDelivery(tx,item);
    await requireActivationClaim(tx,web,ref);
    if (Date.now()>=item.until) throw failure();
    return item;
  },{isolationLevel:"Serializable"});
  if (!store) {
    if (slots.deliveries.get(ref)!==value || Date.now()>=value.until) throw failure();
    slots.deliveries.delete(ref);
  }
  return value.token;
}
