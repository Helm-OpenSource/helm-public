import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The billing services and the audit writer are replaced here; their real
// behaviour against MySQL is covered in business-action-billing-read-routes.mysql.test.ts.
vi.mock("@/lib/db", () => ({ db: { $transaction: vi.fn(async (run: (tx: unknown) => unknown) => run({ fixture: "tx" })) } }));
vi.mock("@/lib/audit", () => ({ writeAuditLog: vi.fn(async () => undefined) }));
vi.mock("@/lib/billing/wallet/wallet", () => ({ getWalletInTransaction: vi.fn() }));
vi.mock("@/lib/billing/topup/topup-orders", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/billing/topup/topup-orders")>();
  return { TopupRefusal: actual.TopupRefusal, readTopupOrderForSession: vi.fn() };
});

import type { Membership, Workspace } from "@prisma/client";
import { writeAuditLog } from "@/lib/audit";
import { db } from "@/lib/db";
import { readTopupOrderForSession, TopupRefusal } from "@/lib/billing/topup/topup-orders";
import { getWalletInTransaction } from "@/lib/billing/wallet/wallet";
import { readTopupOrderForTerminal, readWalletForTerminal } from "./terminal-reads";

const audit = vi.mocked(writeAuditLog);
const wallet = vi.mocked(getWalletInTransaction);
const order = vi.mocked(readTopupOrderForSession);
const caller = (route: string, capability: string) => ({
  kind: "business_action" as const, user: { id: "user-1", name: "Reader" }, membership: { id: "membership-1" } as Membership,
  workspace: { id: "workspace-1" } as Workspace, connectionId: "connection-1", capability, route,
});
const walletCaller = caller("billing/v1/wallet:GET", "money.wallet.query");
const orderCaller = caller("billing/v1/topup-orders/[id]:GET", "money.topup-order.query");
const walletView = { currency: "CNY" as const, billingMode: "shadow" as const, availableFen: "12345", balanceFen: "12345",
  headroomFen: "12345", arrears: false, transactions: [], nextCursor: null };
const orderView = { id: "order-1", provider: "alipay" as const, state: "created" as const, amountFen: "10000",
  expiresAt: "2026-12-22T00:00:00.000Z", createdAt: "2026-12-21T00:00:00.000Z" };

const readWallet = (query = "") => readWalletForTerminal(walletCaller, new Request(`https://site.example.test/api/billing/v1/wallet${query}`));
const readOrder = (query = "", id = "order-1") => readTopupOrderForTerminal(orderCaller,
  new Request(`https://site.example.test/api/billing/v1/topup-orders/${id}${query}`), Promise.resolve({ id }));
async function outward(response: Response) {
  return [response.status, response.headers.get("cache-control"), await response.text()];
}
const invalidQuery = [400, "no-store", JSON.stringify({ error: { code: "invalid_query" } })];
const notAllowed = [403, "no-store", JSON.stringify({ error: { code: "route_not_allowed" } })];
const notFound = [404, "no-store", ""];
const unavailable = [503, "no-store", JSON.stringify({ error: { code: "temporarily_unavailable" } })];

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.clearAllMocks();
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => warn.mockRestore());

describe("operator terminal wallet read", () => {
  it.each(["?page=1", "?limit=1&limit=2", "?cursor=a&cursor=b", "?limit=", "?limit=0", "?limit=01", "?limit=1e2",
    "?limit=1000", "?limit=-1", "?cursor=a&workspaceId=other"])("refuses %s before reading", async (query) => {
    expect(await outward(await readWallet(query))).toEqual(invalidQuery);
    expect(wallet).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it("reads the caller's own workspace as the caller, and records the read before answering", async () => {
    wallet.mockResolvedValueOnce(walletView);
    expect(await outward(await readWallet("?limit=20&cursor=txn-9"))).toEqual(
      [200, "no-store", JSON.stringify({ success: true, data: walletView })]);
    expect(wallet).toHaveBeenCalledWith({ fixture: "tx" }, { workspaceId: "workspace-1", actorUserId: "user-1", cursor: "txn-9", limit: 20 });
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit.mock.calls[0]?.[0]).toMatchObject({ actionType: "BUSINESS_ACTION_READ_SUCCEEDED", workspaceId: "workspace-1",
      userId: "user-1", targetId: "connection-1", payload: { route: walletCaller.route, capability: walletCaller.capability } });
    wallet.mockResolvedValueOnce(walletView);
    await readWallet();
    expect(wallet).toHaveBeenLastCalledWith({ fixture: "tx" }, { workspaceId: "workspace-1", actorUserId: "user-1", cursor: null, limit: undefined });
  });

  it("answers the wallet's own refusals from the closed set", async () => {
    wallet.mockRejectedValueOnce(new Error("wallet_forbidden"));
    expect(await outward(await readWallet())).toEqual(notAllowed);
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit.mock.calls[0]?.[0]).toMatchObject({ actionType: "BUSINESS_ACTION_CALL_REFUSED",
      payload: { route: walletCaller.route, capability: walletCaller.capability, code: "role_refused" } });
    audit.mockClear();
    wallet.mockRejectedValueOnce(new Error("wallet_query_invalid"));
    expect(await outward(await readWallet("?cursor=unknown"))).toEqual(invalidQuery);
    for (const code of ["payer_unresolved", "payer_account_unavailable"]) {
      wallet.mockRejectedValueOnce(new Error(code));
      expect(await outward(await readWallet())).toEqual(notFound);
    }
    wallet.mockRejectedValueOnce(new Error("connection lost"));
    expect(await outward(await readWallet())).toEqual(unavailable);
    vi.mocked(db.$transaction).mockRejectedValueOnce(new Error("Transaction timeout"));
    expect(await outward(await readWallet())).toEqual(unavailable);
    expect(audit).not.toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain("connection lost");
  });

  it("returns no wallet when the read cannot be recorded", async () => {
    wallet.mockResolvedValueOnce(walletView);
    audit.mockRejectedValueOnce(new Error("audit down"));
    expect(await outward(await readWallet())).toEqual(unavailable);
  });
});

describe("operator terminal top-up order read", () => {
  it.each(["?x=1", "?id=order-2", "?&", "?="])("accepts no query string (%s)", async (query) => {
    expect(await outward(await readOrder(query))).toEqual(invalidQuery);
    expect(order).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it("reads the order as the caller in the caller's workspace, and records the read before answering", async () => {
    order.mockResolvedValueOnce(orderView);
    expect(await outward(await readOrder())).toEqual([200, "no-store", JSON.stringify({ success: true, data: { order: orderView } })]);
    expect(order).toHaveBeenCalledWith(db, { actorUserId: "user-1", workspaceId: "workspace-1", paymentOrderId: "order-1" });
    expect(audit).toHaveBeenCalledTimes(1);
  });

  it("answers a missing, foreign or malformed order the same bodiless 404, and a refused role the closed 403", async () => {
    for (const code of ["topup_input_invalid", "topup_order_unknown"] as const) {
      order.mockRejectedValueOnce(new TopupRefusal(code));
      expect(await outward(await readOrder())).toEqual(notFound);
    }
    expect(audit).not.toHaveBeenCalled();
    order.mockRejectedValueOnce(new TopupRefusal("topup_forbidden"));
    expect(await outward(await readOrder())).toEqual(notAllowed);
    expect(audit.mock.calls[0]?.[0]).toMatchObject({ actionType: "BUSINESS_ACTION_CALL_REFUSED",
      payload: { route: orderCaller.route, capability: orderCaller.capability, code: "role_refused" } });
    audit.mockClear();
    order.mockRejectedValueOnce(new Error("Lock wait timeout exceeded"));
    expect(await outward(await readOrder())).toEqual(unavailable);
    expect(audit).not.toHaveBeenCalled();
  });
});
