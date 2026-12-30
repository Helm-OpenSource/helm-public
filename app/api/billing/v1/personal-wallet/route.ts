import { cookies } from "next/headers";
import { SESSION_ID_COOKIE } from "@/lib/auth/session-cookies";
import { db } from "@/lib/db";
import { ownerAccount, passwordOwner, walletKey } from "@/lib/billing/prepaid/owner-access";
import { openOwnerWallet, readOwnerWallet } from "@/lib/billing/prepaid/owner-wallet";
import { topupAppOrigin } from "@/lib/billing/topup/alipay-topup";
import { issueTopupTargetUrl } from "@/lib/billing/topup/topup-target-link";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const json = (value: object, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
const invalid = () => json({ error: "wallet_input_invalid" }, 400);

async function authenticated(run: (sessionKey: string) => Promise<Response>) {
  if (!walletKey()) return json({ error: "wallet_disabled" }, 404);
  const key = (await cookies()).get(SESSION_ID_COOKIE)?.value;
  if (!key) return json({ error: "unauthorized" }, 401);
  try { return await run(key); } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (["wallet_forbidden", "payer_binding_forbidden"].includes(code)) return json({ error: "wallet_forbidden" }, 403);
    if (code === "wallet_input_invalid") return invalid();
    if (code === "wallet_cursor_invalid") return json({ error: code }, 409);
    return json({ error: "wallet_unavailable" }, 503);
  }
}

export function GET(request: Request) {
  return authenticated(async key => {
    const query = new URL(request.url).searchParams;
    if ([...query.keys()].some(k => !["limit", "cursor"].includes(k) || query.getAll(k).length !== 1)) return invalid();
    const limit = query.get("limit") ?? "20";
    if (!/^[1-9][0-9]?$/.test(limit)) return invalid();
    return json(await readOwnerWallet(db, key, { limit: Number(limit), cursor: query.get("cursor") ?? undefined }));
  });
}

export function POST(request: Request) {
  return authenticated(async key => {
    const origin = request.headers.get("origin");
    if (!origin || origin !== topupAppOrigin()) return json({ error: "wallet_forbidden" }, 403);
    if (new URL(request.url).search || request.headers.get("content-type")?.split(";")[0] !== "application/json") return invalid();
    const raw = await request.text();
    if (raw.length > 128) return invalid();
    let body: unknown;
    try { body = JSON.parse(raw); } catch { return invalid(); }
    if (!body || typeof body !== "object" || !("action" in body) || Object.keys(body).length !== 1) return invalid();
    if (body.action === "open") {
      const { billingMode } = await openOwnerWallet(db, key);
      return json({ opened: true, billingMode });
    }
    if (body.action !== "topup") return invalid();
    const { subject } = await db.$transaction(tx => ownerAccount(tx, passwordOwner(key)));
    return json({ url: await issueTopupTargetUrl(db, { actorUserId: subject.userId, workspaceId: subject.workspaceId }) });
  });
}
