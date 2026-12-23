import "server-only";
import type { PrismaClient } from "@prisma/client";
import { canManageWorkspaceBilling } from "@/lib/auth/billing-governance";
import { readBillingAuthority } from "../payer/payer-accounts";
import { alipayTopupGateOpen, topupAppOrigin } from "./alipay-topup";
import { buildTopUpUrl } from "./topup-page";
import { checkTopupTarget, invalidTarget, signTopupTarget } from "./topup-target";
import { topupTargetPolicy } from "./topup-target-policy";

type Actor = { actorUserId: string; workspaceId: string };

/** Server-to-server only. Obtain the actor and workspace from the authenticated initiating credential.
 * This operation has its own transaction and must not run on the lock-free balance read path. */
export async function issueTopupTargetUrl(client: PrismaClient, actor: Actor, suggestedFen?: number) {
  const origin = topupAppOrigin();
  if (!origin || !alipayTopupGateOpen() || topupTargetPolicy() === "legacy") invalidTarget();
  const token = await client.$transaction(tx => signTopupTarget(tx, actor));
  const url = new URL(buildTopUpUrl(origin, suggestedFen));
  url.searchParams.set("target", token);
  return url.toString();
}

/** Only an explicit legacy deployment with no target can return undefined. null suppresses the form. */
export async function readTopupPageTarget(client: PrismaClient, actor: Actor & { authSessionId: string }, raw: unknown) {
  if (topupTargetPolicy() === "legacy") return raw === undefined ? undefined : null;
  if (typeof raw !== "string") return null;
  try {
    return await client.$transaction(async tx => {
      await readBillingAuthority(tx, actor.actorUserId, [actor.workspaceId], canManageWorkspaceBilling);
      const target = await checkTopupTarget(tx, actor, raw);
      return target ? { organizationName: target.organizationName, token: raw } : null;
    });
  } catch (error) {
    if (error instanceof Error && ["topup_target_invalid", "payer_binding_forbidden"].includes(error.message)) return null;
    throw error;
  }
}
