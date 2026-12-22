import "server-only";

import {
  auditedBusinessActionRead,
  businessActionNotFound,
  businessActionUnavailable,
  refuseBusinessActionRole,
  type BusinessActionRouteCaller,
} from "@/lib/ai-device/business-action-caller";
import { db } from "@/lib/db";
import { readTopupOrderSnapshot } from "./topup/topup-orders";
import { getWalletInTransaction } from "./wallet/wallet";

/**
 * Operator terminal reads of the wallet and of one top-up order. The caller's own user and workspace come from the
 * business-action entry only; the billing services keep their own reader rule (ACTIVE, unscoped OWNER/BILLING_ADMIN).
 * A read is returned only after its audit row is written. Every answer is `no-store`; refusals come from the closed set.
 */
type TerminalCaller = Extract<BusinessActionRouteCaller, { kind: "business_action" }>;
type RefusalCodes = { role: string; query?: string; missing: readonly string[] };

const LIMIT = /^[1-9][0-9]{0,2}$/;
const invalidQuery = () => Response.json({ error: { code: "invalid_query" } }, { status: 400, headers: { "Cache-Control": "no-store" } });

// The services throw fixed codes as the error message. Those are answered here; any other failure is a 503 that
// logs the route only, and auditedBusinessActionRead is reached only with data in hand.
async function terminalRead(caller: TerminalCaller, read: () => Promise<unknown>, codes: RefusalCodes) {
  let data: unknown;
  try {
    data = await read();
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code === codes.role) return refuseBusinessActionRole(caller);
    if (code === codes.query) return invalidQuery();
    if (codes.missing.includes(code)) return businessActionNotFound();
    console.warn("[business-action]", JSON.stringify({ event: "read_failed", route: caller.route }));
    return businessActionUnavailable();
  }
  return auditedBusinessActionRead(caller, async () => data);
}

/** `cursor` and `limit`, each at most once, and nothing else. The wallet view is returned as the website returns it. */
export async function readWalletForTerminal(caller: TerminalCaller, request: Request) {
  const params = new URL(request.url).searchParams;
  const cursors = params.getAll("cursor");
  const limits = params.getAll("limit");
  if ([...params.keys()].some((key) => key !== "cursor" && key !== "limit") || cursors.length > 1 || limits.length > 1 ||
      (limits[0] !== undefined && !LIMIT.test(limits[0]))) return invalidQuery();
  return terminalRead(caller, () => db.$transaction((tx) => getWalletInTransaction(tx, {
    workspaceId: caller.workspace.id, actorUserId: caller.user.id, cursor: cursors[0] ?? null,
    limit: limits[0] === undefined ? undefined : Number(limits[0]),
  }), { maxWait: 5000, timeout: 10000 }), {
    role: "wallet_forbidden", query: "wallet_query_invalid", missing: ["payer_unresolved", "payer_account_unavailable"],
  });
}

/**
 * No query string. Another workspace's order, a missing one and a malformed ID all answer the same bodiless 404.
 * The read takes no row lock (readTopupOrderSnapshot), so a polling terminal does not contend with notify, verify or close.
 */
export async function readTopupOrderForTerminal(caller: TerminalCaller, request: Request, params: Promise<{ id: string }>) {
  if (new URL(request.url).search !== "") return invalidQuery();
  const { id } = await params;
  return terminalRead(caller, async () => ({
    order: await readTopupOrderSnapshot(db, { actorUserId: caller.user.id, workspaceId: caller.workspace.id, paymentOrderId: id }),
  }), { role: "topup_forbidden", missing: ["topup_input_invalid", "topup_order_unknown"] });
}
