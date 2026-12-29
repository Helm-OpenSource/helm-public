import { createHash } from "node:crypto";
import { cookies } from "next/headers";
import { SESSION_ID_COOKIE } from "@/lib/auth/session-cookies";
import { notFound } from "next/navigation";
import { canManageWorkspaceBilling } from "@/lib/auth/billing-governance";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { alipayTopupGateOpen, getAlipayTopupConfig, topupAppOrigin } from "@/lib/billing/topup/alipay-topup";
import { parseSuggestedFen } from "@/lib/billing/topup/topup-page";
import { readTopupPageTarget } from "@/lib/billing/topup/topup-target-link";
import { TopupPanel } from "@/features/billing/topup-panel";

export const dynamic = "force-dynamic";
export const metadata = { title: "钱包充值", robots: { index: false, follow: false }, referrer: "no-referrer" };

// A deployment may offer a same-site wallet link. Neither the query string nor the payment provider chooses it.
async function walletPath(personal: boolean, order: string | null) {
  const path = process.env.HELM_PERSONAL_WALLET_RETURN_PATH;
  if (process.env.HELM_PERSONAL_WALLET_ENABLED !== "true" || !path || path.length > 256 ||
      !/^(?:\/[a-zA-Z0-9_-]+)+$/.test(path)) return null;
  if (personal) return path;
  if (!order) return null;
  const key = (await cookies()).get(SESSION_ID_COOKIE)?.value;
  if (!key) return null;
  try {
    const { readOwnerTopupAttempt } = await import("@/lib/billing/topup/topup-orders");
    return await readOwnerTopupAttempt(db, key, { id: order }) ? path : null;
  } catch {
    // An unavailable optional link must not prevent the separately authorized order status read.
    return null;
  }
}

// Billing V1 S2-d3: wallet top-up page. The amount may be prefilled from the server-issued `suggestedFen`; the order, payer and
// every signed field are server-side (POST /api/billing/v1/topup-orders). `order` is set only on Alipay's return to this page and
// is shown read-only for the session's workspace; nothing it carries is a credit (only notify or query credit).
export default async function TopupPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  if (!alipayTopupGateOpen()) notFound();
  const session = await getCurrentWorkspaceSession();
  const params = await searchParams;
  const order = typeof params.order === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(params.order) ? params.order : null;
  const target = await readTopupPageTarget(db, {
    actorUserId: session.user.id, workspaceId: session.workspace.id, authSessionId: session.authSessionId,
  }, params.target);
  // Read-only availability (no alert): the create route decides again and logs when it refuses.
  const available = Boolean(getAlipayTopupConfig() && topupAppOrigin());
  // The same signed personal link uses the same request key, including across reloads and tabs.
  const personalKey = target?.organizationName === null
    ? createHash("sha256").update("personal-checkout/v1:").update(target.token).digest("hex") : undefined;
  const returnedOrderId = params.target === undefined ? order : null;
  const back = await walletPath(Boolean(personalKey), returnedOrderId);
  return <section className="p-6">
    <TopupPanel key={target?.token ?? order} target={target} personalKey={personalKey} walletPath={back ?? undefined}
      canTopUp={target !== null && canManageWorkspaceBilling(session.membership.role)} alipayAvailable={available}
      suggestedFen={parseSuggestedFen(params.suggestedFen)} returnedOrderId={returnedOrderId} />
  </section>;
}
