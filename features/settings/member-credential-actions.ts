"use server";
import { getCurrentBusinessActionConfirmationSessionOrNull } from "@/lib/auth/session";
import { isBusinessActionConfirmationRef } from "@/lib/ai-device/business-action-confirmation-paths";
import { readBusinessActionConfig } from "@/lib/ai-device/business-action-contract";
import { authorizeCredential, claimCredential } from "./member-private";

export async function confirmMemberCredential(ref:string, input:unknown) {
  try {
    if (!readBusinessActionConfig() || !isBusinessActionConfirmationRef(ref)) return false;
    const web=await getCurrentBusinessActionConfirmationSessionOrNull();
    if (!web) return false;
    await authorizeCredential(web,ref,input);
    return true;
  } catch { return false; }
}
export async function collectMemberActivation(ref:string) {
  try {
    if (!readBusinessActionConfig() || !isBusinessActionConfirmationRef(ref)) return null;
    const web=await getCurrentBusinessActionConfirmationSessionOrNull();
    return web ? await claimCredential(web,ref) : null;
  } catch { return null; }
}
