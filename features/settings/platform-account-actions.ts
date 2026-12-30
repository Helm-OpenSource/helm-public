"use server";
import {getCurrentWorkspaceSession} from "@/lib/auth/session";
import {listAccounts,changeAccount,type AccountQuery,type AccountCommand} from "./platform-accounts";
async function actor(){
  const s=await getCurrentWorkspaceSession();
  return {workspaceId:s.workspace.id,userId:s.user.id,membershipId:s.membership.id,sessionId:s.authSessionId};
}
export async function loadAccountPage(input:AccountQuery){
  try{return await listAccounts(await actor(),input);}catch{return null;}
}
export async function savePlatformAccount(input:AccountCommand){
  try{return await changeAccount(await actor(),input);}catch{return false;}
}
