import { businessActionNotFound, resolveBusinessActionCaller } from "@/lib/ai-device/business-action-caller";
import { db } from "@/lib/db";
import { alipayTopupGateOpen } from "@/lib/billing/topup/alipay-topup";
import { topupJson, withTopupSessionOrder } from "@/lib/billing/topup/topup-order-http";
import { readTopupOrderForSession } from "@/lib/billing/topup/topup-orders";
import { readTopupOrderForTerminal } from "@/lib/billing/terminal-reads";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Billing V1 S2-d2b: read one top-up order of the session's workspace. Read-only, no provider call.
// An operator terminal reads through its own branch; verify, close and create keep the session only.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const caller = await resolveBusinessActionCaller(request, "billing/v1/topup-orders/[id]:GET");
  if (caller.kind === "refused") return caller.response;
  if (!alipayTopupGateOpen()) return caller.kind === "browser" ? new Response("Not Found", { status: 404 }) : businessActionNotFound();
  if (caller.kind === "business_action") return readTopupOrderForTerminal(caller, request, params);
  return withTopupSessionOrder(params, async input => topupJson({ order: await readTopupOrderForSession(db, input) }));
}
