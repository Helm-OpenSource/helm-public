import { randomBytes, randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { bindScope, createPayerAccount, revokeBinding } from "../payer/payer-accounts";
import * as consumer from "../payer/consumer-policy";
import { draftPlatformOperation, reviewPlatformOperation, type PlatformOperationRequest } from "../platform/platform-operations";
import { billingPeriodKeys, changeSpendGrant, createSpendGrant } from "../grants/price-grants";
import { proposeCreditFacility } from "../credit/credit-facilities";
import { readSettlementMovement } from "../reconciliation/movement";
import * as journal from "../funds/funds-journal";
import { reserve as genericReserve } from "../reservations/reservations";
import { prepaidWindow, readPrepaidWindow, resolvePrepaidWindow, type ResolutionAuthority, type WindowResolution, type WindowAuthority, type WindowOrder } from "../prepaid";
import * as targetPolicy from "./topup-target-policy";
import { readMemberBalanceSummaryInTransaction } from "../balance/member-balance";
import { issueTopupTargetUrl } from "./topup-target-link";
import TopupPage from "@/app/(workspace)/billing/topup/page";
import { alipayDouble } from "./alipay-gateway-fixture";
import { createAlipayTopupAdapter, getAlipayTopupConfig } from "./alipay-topup";
import { grantPlatformFinanceRole } from "../bank-receipts/bank-receipts";
import { runTopupExceptionsOperator } from "./topup-exceptions-operator";
import { createOrReplayTopupOrder, createTopupOrder, readTopupOrderSnapshot, verifyTopupByQuery } from "./topup-orders";
import { POST as createRoute } from "@/app/api/billing/v1/topup-orders/route";
import { GET as orderRoute } from "@/app/api/billing/v1/topup-orders/[id]/route";
import { POST as closeRoute } from "@/app/api/billing/v1/topup-orders/[id]/close/route";
import { POST as verifyRoute } from "@/app/api/billing/v1/topup-orders/[id]/verify/route";
import { POST as notifyRoute } from "@/app/api/billing/v1/topup-notify/alipay/route";

// The real notify route runs against the isolated database: only the app's client handle is swapped (never DATABASE_URL).
const holder = vi.hoisted(() => ({ client: undefined as unknown }));
vi.mock("@/lib/db", () => ({ get db() { return holder.client; } }));
const sessionHolder = vi.hoisted(() => ({ session: null as null | {
  user: { id: string }; workspace: { id: string }; authSessionId?: string; membership?: { role: string };
} }));
vi.mock("@/lib/auth/session", () => ({ getCurrentWorkspaceSessionOrNull: async () => sessionHolder.session,
  getCurrentWorkspaceSession: async () => sessionHolder.session }));
const url = process.env.BILLING_MYSQL_DATABASE_URL;
if (process.env.BILLING_MYSQL_REQUIRED === "1" && !url) throw new Error("isolated_billing_database_required");

function assertIsolatedTarget(raw: string) {
  const parsed = new URL(raw);
  const socket = parsed.searchParams.get("socket");
  if (socket) {
    if (!/^\/private\/tmp\/helm-billing-mysql\.[A-Za-z0-9]+\/db\.sock$/.test(socket)) throw new Error("synthetic_socket_path_invalid");
    const file = lstatSync(socket), directory = statSync(dirname(socket));
    if (!file.isSocket() || file.uid !== process.getuid?.() || directory.uid !== process.getuid?.() ||
        (directory.mode & 0o077) !== 0 || realpathSync(socket) !== socket) throw new Error("synthetic_socket_identity_invalid");
    return join(dirname(socket), "data");
  }
  if (process.env.GITHUB_ACTIONS !== "true" || !/^[a-f0-9]{12,64}$/.test(process.env.BILLING_MYSQL_CI_CONTAINER ?? "") ||
      parsed.protocol !== "mysql:" || parsed.hostname !== "127.0.0.1" || parsed.port !== "3306" ||
      parsed.pathname !== "/helm_caio_p1d_ci") throw new Error("ephemeral_ci_target_invalid");
  return null;
}

// Per-run RSA keys and an in-process gateway double: no merchant, no credential, no network.
const double = alipayDouble();
const config = getAlipayTopupConfig(double.env)!;
const refs = { merchantRef: `alipay-seller:${config.sellerId}`, appRef: `alipay-app:${config.appId}` };

describe.skipIf(!url)("Alipay wallet top-up notify against MySQL", () => {
  if (!url) { it.skip("requires an explicit synthetic target", () => {}); return; }
  const run = randomUUID().replaceAll("-", "").slice(0, 16);
  const admin = `alitop-admin-${run}`;
  let a: PrismaClient, b: PrismaClient, seq = 0;
  beforeAll(async () => {
    const datadir = assertIsolatedTarget(url);
    a = new PrismaClient({ datasources: { db: { url } } });
    b = new PrismaClient({ datasources: { db: { url } } });
    if (datadir) {
      const [server] = await a.$queryRaw<Array<{ offline: bigint; directory: string }>>`SELECT @@skip_networking AS offline, @@datadir AS directory`;
      if (Number(server?.offline) !== 1 || realpathSync(server.directory) !== realpathSync(datadir)) throw new Error("synthetic_server_identity_invalid");
    }
    holder.client = a;
    await a.$executeRaw`INSERT INTO User (id,name,email,updatedAt) VALUES (${admin},'Synthetic',${`${admin}@example.invalid`},NOW(3))`;
    for (const [key, value] of Object.entries({ ...double.env, HELM_BILLING_TOPUP_ALIPAY_ENABLED: "true", HELM_FINANCIAL_ACTIONS_ENABLED: "true" })) vi.stubEnv(key, value);
    vi.stubGlobal("fetch", () => { throw new Error("network_forbidden"); }); // the notify path never calls the provider
  });
  afterAll(async () => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); await Promise.all([a?.$disconnect(), b?.$disconnect()]); });

  const UNIT = BigInt(10_000); // helper amounts are in hundreds of yuan (owner 11-12: whole multiples of 100 yuan)
  async function order(amount = 1000) {
    const ws = `alitop-ws-${run}-${(seq += 1)}`;
    await a.$executeRaw`INSERT INTO Workspace (id,name,slug,updatedAt) VALUES (${ws},'Synthetic topup',${ws},NOW(3))`;
    await a.$executeRaw`INSERT INTO Membership (id,workspaceId,userId,role,status,updatedAt) VALUES (${`m-${ws}`},${ws},${admin},'OWNER','ACTIVE',NOW(3))`;
    const payer = await createPayerAccount(a, { actorUserId: admin, workspaceId: ws, kind: "enterprise_contract", contractSubjectRef: "subject-alitop" });
    await bindScope(a, { actorUserId: admin, payerAccountId: payer.id, expectedPayerVersion: 1, scopeKind: "workspace", scopeRef: ws, evidenceRef: "contract:synthetic" });
    await a.$executeRaw`UPDATE PayerAccount SET billingMode = 'enforce' WHERE id = ${payer.id}`;
    const created = await createTopupOrder(a, { actorUserId: admin, workspaceId: ws, provider: "alipay", amountFen: BigInt(amount) * UNIT, ...refs });
    return { ...created, payerId: payer.id };
  }
  type Order = Awaited<ReturnType<typeof order>>;
  const yuan = (fen: bigint) => `${fen / BigInt(100)}.${(fen % BigInt(100)).toString().padStart(2, "0")}`;
  const trade = (o: Order, patch: Record<string, string> = {}) => ({ out_trade_no: o.providerOrderNo,
    trade_no: `2026111122${o.providerOrderNo.slice(4, 22)}`, trade_status: "TRADE_SUCCESS", total_amount: yuan(o.amountFen), ...patch });
  const notify = async (body: string) => {
    const response = await notifyRoute(new Request("https://helm.invalid/api/billing/v1/topup-notify/alipay", { method: "POST", body,
      headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" } }));
    return [response.status, await response.text()] as const;
  };
  const query = (o: Order, client = a) => verifyTopupByQuery(client, createAlipayTopupAdapter(config, double.fetch), o.id);
  const exceptions = (key: string) => a.billingOutbox.count({ where: { aggregateType: "PaymentException", aggregateId: key } });
  const effects = async (o: Order) => ({
    state: (await a.paymentOrder.findUniqueOrThrow({ where: { id: o.id } })).state,
    payments: await a.verifiedPayment.count({ where: { paymentOrderId: o.id } }),
    funds: await a.fundsTransaction.count({ where: { payerAccountId: o.payerId } }),
    wallet: (await a.fundsAccountProjection.findUnique({ where: { payerAccountId_account: { payerAccountId: o.payerId,
      account: "customer_wallet_available" } } }))?.balanceFen ?? BigInt(0) });
  const untouched = { state: "created", payments: 0, funds: 0, wallet: BigInt(0) };

  it("credits a signed notify once; duplicates and a later query replay", async () => {
    const o = await order(1234);
    expect(await notify(double.notify(trade(o)))).toEqual([200, "success"]);
    expect(await notify(double.notify(trade(o)))).toEqual([200, "success"]);
    double.trades.set(o.providerOrderNo, { code: "10000", msg: "Success", ...trade(o) });
    expect((await query(o)).outcome).toBe("replayed");
    expect(await effects(o)).toEqual({ state: "paid_verified", payments: 1, funds: 1, wallet: BigInt(1234) * UNIT });
    expect(await a.verifiedPayment.findFirstOrThrow({ where: { paymentOrderId: o.id } }))
      .toMatchObject({ provider: "alipay", providerTxnId: trade(o).trade_no, amountFen: BigInt(1234) * UNIT, source: "callback" });
  });

  it("refuses forged signatures, another app or seller, and subscription order numbers without crediting", async () => {
    const o = await order(800);
    expect(await notify(double.notify(trade(o), true))).toEqual([400, "fail"]);
    expect(await notify(double.notify({ ...trade(o), app_id: "2021000000000002" }))).toEqual([400, "fail"]);
    expect(await notify(double.notify({ ...trade(o), seller_id: "2088000000000002" }))).toEqual([400, "fail"]);
    expect(await notify(double.notify({ ...trade(o), out_trade_no: "helm_ali_synthetic_20261111" }))).toEqual([400, "fail"]);
    expect(await notify(double.notify({ ...trade(o), out_trade_no: "tpa_ffffffffffffffffffffffffffff" }))).toEqual([400, "fail"]);
    expect(await effects(o)).toEqual(untouched);
    expect(await a.billingOutbox.count({ where: { payload: { contains: o.id } } })).toBe(0);
  });

  it("keeps a signed, identity-matched paid notify it cannot parse once and answers fail so Alipay retries (P2-A)", async () => {
    const o = await order(1500);
    const { trade_no: _txn, ...noTxn } = trade(o);
    const alerts = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      for (const body of [noTxn, trade(o, { total_amount: "15.000" }), trade(o, { trade_no: "has space" })]) {
        expect(await notify(double.notify(body))).toEqual([400, "fail"]);
      }
      expect(await notify(double.notify({ ...noTxn, app_id: "2021000000000002" }))).toEqual([400, "fail"]); // other app: nothing kept
      // Logs tell "kept" from "not kept" with fixed codes only.
      expect(alerts.mock.calls.map(call => JSON.parse(String(call[1])).reason)).toEqual(["topup_observation_recorded",
        "topup_observation_recorded", "topup_observation_recorded", "topup_observation_invalid"]);
    } finally { alerts.mockRestore(); }
    expect(await exceptions(`observation_invalid:alipay:${o.providerOrderNo}`)).toBe(1);
    expect(await effects(o)).toEqual(untouched);
    // Once the report parses (a fixed parser, or Alipay's own retry), the retry credits once and the record stays.
    expect(await notify(double.notify(trade(o)))).toEqual([200, "success"]);
    expect(await effects(o)).toEqual({ state: "paid_verified", payments: 1, funds: 1, wallet: BigInt(1500) * UNIT });
    expect(await exceptions(`observation_invalid:alipay:${o.providerOrderNo}`)).toBe(1);
  });

  it("keeps a signed amount mismatch once for reconciliation and acknowledges it", async () => {
    const o = await order(800);
    for (let i = 0; i < 2; i += 1) expect(await notify(double.notify(trade(o, { total_amount: "7.99" })))).toEqual([200, "success"]);
    expect(await exceptions(`amount_mismatch:alipay:${trade(o).trade_no}`)).toBe(1);
    expect(await effects(o)).toEqual(untouched);
    // Paid in full on paper but received less (a discount the merchant should not run): kept, never credited.
    const short = await order(810);
    expect(await notify(double.notify(trade(short, { receipt_amount: "8090.00" })))).toEqual([200, "success"]);
    expect(await exceptions(`amount_mismatch:alipay:${trade(short).trade_no}`)).toBe(1);
    expect(await effects(short)).toEqual(untouched);
  });

  it("lets exactly one of concurrent notifies and queries credit", async () => {
    for (let i = 0; i < 3; i += 1) {
      const o = await order(300 + i);
      double.trades.set(o.providerOrderNo, { code: "10000", msg: "Success", ...trade(o) });
      const results = await Promise.all([notify(double.notify(trade(o))), query(o, b), notify(double.notify(trade(o))), query(o, a)]);
      expect(results.slice(0, 1).concat(results.slice(2, 3))).toEqual([[200, "success"], [200, "success"]]);
      expect([results[1], results[3]].map(r => (r as { outcome: string }).outcome).every(x => x === "credited" || x === "replayed")).toBe(true);
      expect(await effects(o)).toEqual({ state: "paid_verified", payments: 1, funds: 1, wallet: BigInt(300 + i) * UNIT });
    }
  });

  const withGateway = async <T>(run: () => Promise<T>) => {
    vi.stubGlobal("fetch", double.fetch);
    try { return await run(); } finally { vi.stubGlobal("fetch", () => { throw new Error("network_forbidden"); }); }
  };

  it("credits a success after close once (lateAfterClose), confirmed by a query, and records later refund news", async () => {
    const o = await order(900);
    expect(await notify(double.notify(trade(o, { trade_status: "TRADE_CLOSED" })))).toEqual([200, "success"]);
    expect((await effects(o)).state).toBe("closed_unpaid");
    double.trades.set(o.providerOrderNo, { code: "10000", msg: "Success", ...trade(o) });
    expect(await withGateway(() => notify(double.notify(trade(o))))).toEqual([200, "success"]);
    expect(await a.verifiedPayment.findFirstOrThrow({ where: { paymentOrderId: o.id } })).toMatchObject({ lateAfterClose: true, source: "query" });
    expect(await notify(double.notify(trade(o, { refund_fee: "1.00", gmt_refund: "2026-11-11 12:00:00" })))).toEqual([200, "success"]);
    expect(await exceptions(`paid_then_unknown:alipay:${o.providerOrderNo}`)).toBe(1);
    expect(await effects(o)).toEqual({ state: "paid_verified", payments: 1, funds: 1, wallet: BigInt(900) * UNIT });
  });

  it("never credits a late paid callback for a closed or unknown order unless a query confirms it (#528 P2-2)", async () => {
    // Closed, then refunded in full: the query reports TRADE_CLOSED, so the replayed success credits nothing.
    const closed = await order(610);
    expect(await notify(double.notify(trade(closed, { trade_status: "TRADE_CLOSED" })))).toEqual([200, "success"]);
    double.trades.set(closed.providerOrderNo, { code: "10000", msg: "Success", ...trade(closed, { trade_status: "TRADE_CLOSED" }) });
    expect(await withGateway(() => notify(double.notify(trade(closed))))).toEqual([200, "success"]);
    expect(await effects(closed)).toEqual({ ...untouched, state: "closed_unpaid" });
    expect(await exceptions(`paid_callback_closed:alipay:${closed.providerOrderNo}`)).toBe(1); // the discarded paid report is kept
    // The query does not confirm payment (still waiting, or no trade at all): not acknowledged, nothing credited, one record kept.
    const waiting = await order(630);
    expect(await notify(double.notify(trade(waiting, { trade_status: "TRADE_CLOSED" })))).toEqual([200, "success"]);
    for (const answer of [{ code: "10000", msg: "Success", ...trade(waiting, { trade_status: "WAIT_BUYER_PAY" }) }, null]) {
      if (answer) double.trades.set(waiting.providerOrderNo, answer); else double.trades.delete(waiting.providerOrderNo);
      expect(await withGateway(() => notify(double.notify(trade(waiting))))).toEqual([400, "fail"]);
    }
    expect(await effects(waiting)).toEqual({ ...untouched, state: "closed_unpaid" });
    expect(await exceptions(`paid_callback_closed:alipay:${waiting.providerOrderNo}`)).toBe(0);
    expect(await exceptions(`paid_callback_unconfirmed:alipay:${waiting.providerOrderNo}`)).toBe(1); // #549 P2-2, once per order
    // Refund news first (unknown), then a paid callback while the query is unavailable: nothing credits, Alipay retries.
    const unknown = await order(620);
    expect(await notify(double.notify(trade(unknown, { refund_fee: "6.20", out_biz_no: "refund-b1" })))).toEqual([200, "success"]);
    expect(await notify(double.notify(trade(unknown)))).toEqual([500, "fail"]); // network refused in this test
    expect(await exceptions(`paid_callback_unconfirmed:alipay:${unknown.providerOrderNo}`)).toBe(1); // kept even when the query fails
    expect(await effects(unknown)).toEqual({ ...untouched, state: "unknown" });
    double.trades.set(unknown.providerOrderNo, { code: "10000", msg: "Success", ...trade(unknown, { trade_status: "TRADE_CLOSED" }) });
    expect(await withGateway(() => notify(double.notify(trade(unknown))))).toEqual([200, "success"]);
    expect(await effects(unknown)).toEqual({ ...untouched, state: "closed_unpaid" });
    // P2-B: the record of the refund news carries its amount and batch.
    const record = await a.billingOutbox.findFirstOrThrow({ where: { aggregateId: `unknown_before_credit:alipay:${unknown.providerOrderNo}:refund-b1` } });
    expect(JSON.parse(record.payload)).toMatchObject({ observed: "unknown", refund: { amountFen: "620", batchRef: "refund-b1", at: null } });
  });

  it("lets an operator list unhandled exceptions, mark one handled with an audit row, and re-verify an old order", async () => {
    const operator = (...argv: string[]) => runTopupExceptionsOperator(a, argv, () => createAlipayTopupAdapter(config, double.fetch));
    const o = await order(730);
    expect(await notify(double.notify(trade(o, { total_amount: "7.31" })))).toEqual([200, "success"]); // amount mismatch, kept
    const key = `amount_mismatch:alipay:${trade(o).trade_no}`;
    const listed = await operator("list", "--limit=500");
    expect(listed.exitCode).toBe(0);
    expect((listed.output as { exceptions: Array<{ key: string }> }).exceptions.find(e => e.key === key))
      .toMatchObject({ reason: "amount_mismatch", paymentOrderId: o.id, amountFen: "731", handledAt: null });
    expect(await operator("ack", `--key=${key}`, `--actor-user-id=${admin}`, "--note=refunded the 7.31 by hand"))
      .toMatchObject({ exitCode: 0, output: { applied: false } });
    expect(await a.billingOutbox.count({ where: { aggregateId: key, deliveredAt: null } })).toBe(1); // a dry run writes nothing
    // Two operators acking at once: both pass the read, exactly one write (and one audit row) wins.
    const racing = await Promise.all([1, 2].map(() => runTopupExceptionsOperator(b, ["ack", `--key=${key}`, `--actor-user-id=${admin}`,
      "--note=refunded the 7.31 by hand", "--apply"])));
    expect(racing.map(r => r.exitCode).sort()).toEqual([0, 1]);
    expect(racing.find(r => r.exitCode === 0)?.output).toEqual({ ok: true, command: "ack", applied: true, key });
    expect(await operator("ack", `--key=${key}`, `--actor-user-id=${admin}`, "--note=again", "--apply"))
      .toEqual({ exitCode: 1, output: { ok: false, code: "exception_already_handled" } });
    expect(await a.auditLog.count({ where: { actionType: "BILLING_TOPUP_PAYMENT_EXCEPTION_HANDLED", targetId: o.id, userId: admin } })).toBe(1);
    const after = (await operator("list", "--limit=500")).output as { exceptions: Array<{ key: string }> };
    expect(after.exceptions.some(e => e.key === key)).toBe(false);
    expect(((await operator("list", "--all", "--limit=500")).output as { exceptions: Array<{ key: string; handledAt: string | null }> })
      .exceptions.find(e => e.key === key)?.handledAt).not.toBeNull();
    // Re-verify has no 72-hour limit: an order created four days ago still credits once through the verification entry.
    const old = await order(740);
    await a.$executeRaw`UPDATE PaymentOrder SET createdAt = UTC_TIMESTAMP(3) - INTERVAL 96 HOUR WHERE id = ${old.id}`;
    double.trades.set(old.providerOrderNo, { code: "10000", msg: "Success", ...trade(old) });
    expect(await operator("reverify", `--order-id=${old.id}`)).toEqual({ exitCode: 2, output: { ok: false, code: "usage:missing:actor-user-id" } });
    expect(await operator("reverify", `--order-id=${old.id}`, `--actor-user-id=${admin}`)).toMatchObject({ exitCode: 0, output: { applied: false } });
    expect((await effects(old)).payments).toBe(0);
    expect(await operator("reverify", `--order-id=${old.id}`, `--actor-user-id=${admin}`, "--apply"))
      .toMatchObject({ exitCode: 0, output: { result: { outcome: "credited" } } });
    expect(await a.auditLog.count({ where: { actionType: "BILLING_TOPUP_REVERIFY", targetId: old.id, userId: admin } })).toBe(1);
    expect(await effects(old)).toEqual({ state: "paid_verified", payments: 1, funds: 1, wallet: BigInt(740) * UNIT });
    expect(await operator("reverify", "--order-id=missing-order", `--actor-user-id=${admin}`)).toEqual({ exitCode: 1, output: { ok: false, code: "order_unknown" } });
    expect((await operator("list", "--apply")).exitCode).toBe(2);
  });

  it("accepts exception handling only from the workspace's billing roles or a platform finance role (#549 P3-1, P3-2)", async () => {
    const operator = (...argv: string[]) => runTopupExceptionsOperator(a, argv, () => createAlipayTopupAdapter(config, double.fetch));
    const o = await order(760);
    expect(await notify(double.notify(trade(o, { total_amount: "7.61" })))).toEqual([200, "success"]);
    const key = `amount_mismatch:alipay:${trade(o).trade_no}`;
    const outsider = `alitop-outsider-${run}`, finance = `alitop-finance-${run}`, reservedOwner = `alitop-rowner-${run}`;
    for (const user of [outsider, finance, reservedOwner]) {
      await a.$executeRaw`INSERT INTO User (id,name,email,updatedAt) VALUES (${user},'Synthetic',${`${user}@example.invalid`},NOW(3))`;
    }
    const ack = (user: string) => operator("ack", `--key=${key}`, `--actor-user-id=${user}`, "--note=checked", "--apply");
    for (const user of [outsider, "no-such-user"]) expect(await ack(user)).toEqual({ exitCode: 1, output: { ok: false, code: "actor_forbidden" } });
    expect(await operator("reverify", `--order-id=${o.id}`, `--actor-user-id=${outsider}`)).toEqual({ exitCode: 1, output: { ok: false, code: "actor_forbidden" } });
    await b.membership.updateMany({ where: { workspaceId: o.workspaceId, userId: admin }, data: { role: "BILLING_ADMIN" } });
    expect(await operator("reverify", `--order-id=${o.id}`, `--actor-user-id=${admin}`))
      .toMatchObject({ exitCode: 0, output: { applied: false, order: { id: o.id } } });
    expect(await operator("ack", `--key=${key}`, `--actor-user-id=${admin}`, "--note=checked"))
      .toMatchObject({ exitCode: 0, output: { applied: false } });
    // A platform finance checker (granted by the reserved workspace's owner) may handle it without any role in the customer workspace.
    const existing = await a.workspace.findUnique({ where: { systemKey: "helm_reserved_primary" }, select: { id: true } });
    const reserved = existing?.id ?? `alitop-reserved-${run}`;
    if (!existing) await a.$executeRaw`INSERT INTO Workspace (id,name,slug,workspaceClass,systemKey,updatedAt)
      VALUES (${reserved},'Synthetic reserved',${reserved},'HELM_RESERVED','helm_reserved_primary',NOW(3))`;
    for (const [user, role] of [[reservedOwner, "OWNER"], [finance, "MEMBER"]]) await a.$executeRaw`INSERT INTO Membership
      (id,workspaceId,userId,role,status,updatedAt) VALUES (${`m-${reserved}-${user}`},${reserved},${user},${role},'ACTIVE',NOW(3))`;
    await grantPlatformFinanceRole(a, { actorUserId: reservedOwner, userId: finance, role: "checker", evidenceRef: "evidence:synthetic" });
    expect(await ack(finance)).toEqual({ exitCode: 0, output: { ok: true, command: "ack", applied: true, key } });
    expect((await operator("list", "--limit=1")).output).toMatchObject({ unhandledTotal: expect.any(Number) });
  });

  it("keeps one record per refund batch, before and after the credit (#549 P3-3)", async () => {
    const o = await order(950);
    for (const batch of ["b1", "b2"]) {
      expect(await notify(double.notify(trade(o, { refund_fee: "1.00", out_biz_no: batch })))).toEqual([200, "success"]);
    }
    double.trades.set(o.providerOrderNo, { code: "10000", msg: "Success", ...trade(o) });
    expect((await query(o)).outcome).toBe("credited");
    for (const batch of ["b3", "b3"]) expect(await notify(double.notify(trade(o, { refund_fee: "9500.00", out_biz_no: batch })))).toEqual([200, "success"]);
    expect([await exceptions(`unknown_before_credit:alipay:${o.providerOrderNo}:b1`), await exceptions(`unknown_before_credit:alipay:${o.providerOrderNo}:b2`),
      await exceptions(`paid_then_unknown:alipay:${o.providerOrderNo}:b3`)]).toEqual([1, 1, 1]);
  });

  it("never lets a later report credit an order whose received amount once differed (#549 P2-1)", async () => {
    const o = await order(970);
    expect(await notify(double.notify(trade(o, { receipt_amount: "9600.00" })))).toEqual([200, "success"]);
    // The refresh query omits receipt_amount and reports the full amount: still refused, the record stays the case to settle.
    double.trades.set(o.providerOrderNo, { code: "10000", msg: "Success", ...trade(o) });
    await expect(query(o)).rejects.toThrow("topup_amount_mismatch");
    expect(await notify(double.notify(trade(o)))).toEqual([200, "success"]); // a matching notify is acknowledged, not credited
    expect(await effects(o)).toEqual(untouched);
    expect(await exceptions(`amount_mismatch:alipay:${trade(o).trade_no}`)).toBe(1);
  });

  it("never credits a first refund notify but keeps it before a later query credit; a missing trade queries as pending", async () => {
    const o = await order(500);
    for (let i = 0; i < 2; i += 1) expect(await notify(double.notify(trade(o, { refund_fee: "5.00" })))).toEqual([200, "success"]);
    expect(await effects(o)).toEqual({ ...untouched, state: "unknown" });
    double.trades.set(o.providerOrderNo, { code: "10000", msg: "Success", ...trade(o) });
    expect((await query(o)).outcome).toBe("credited");
    expect(await exceptions(`unknown_before_credit:alipay:${o.providerOrderNo}`)).toBe(1); // the refund clue survives the credit
    const fresh = await order(500);
    expect(await query(fresh)).toMatchObject({ outcome: "state_recorded", state: "pending" });
  });

  it("answers non-success for a billing-off payer so Alipay retries, and credits once re-enabled", async () => {
    const o = await order(720);
    await a.$executeRaw`UPDATE PayerAccount SET billingMode = 'off' WHERE id = ${o.payerId}`;
    expect(await notify(double.notify(trade(o)))).toEqual([503, "fail"]);
    await a.$executeRaw`UPDATE PayerAccount SET billingMode = 'enforce' WHERE id = ${o.payerId}`;
    expect(await notify(double.notify(trade(o)))).toEqual([200, "success"]);
    expect(await effects(o)).toEqual({ state: "paid_verified", payments: 1, funds: 1, wallet: BigInt(720) * UNIT });
  });

  async function payerWorkspace(mode = "enforce") {
    const ws = `alitop-ws-${run}-${(seq += 1)}`, member = `alitop-member-${run}-${seq}`;
    await a.$executeRaw`INSERT INTO Workspace (id,name,slug,updatedAt) VALUES (${ws},'Synthetic topup',${ws},NOW(3))`;
    await a.$executeRaw`INSERT INTO User (id,name,email,updatedAt) VALUES (${member},'Synthetic',${`${member}@example.invalid`},NOW(3))`;
    for (const [user, role] of [[admin, "OWNER"], [member, "MEMBER"]]) await a.$executeRaw`INSERT INTO Membership
      (id,workspaceId,userId,role,status,updatedAt) VALUES (${`m-${ws}-${role}`},${ws},${user},${role},'ACTIVE',NOW(3))`;
    const payer = await createPayerAccount(a, { actorUserId: admin, workspaceId: ws, kind: "enterprise_contract", contractSubjectRef: "subject-alitop" });
    await bindScope(a, { actorUserId: admin, payerAccountId: payer.id, expectedPayerVersion: 1, scopeKind: "workspace", scopeRef: ws, evidenceRef: "contract:synthetic" });
    await a.$executeRaw`UPDATE PayerAccount SET billingMode = ${mode} WHERE id = ${payer.id}`;
    return { ws, member, payerId: payer.id };
  }
  type CreateBody = { error?: string; replayed?: boolean; payUrl: string; order: { id: string; state: string; amountFen: string } };
  const create = async (ws: string, body: object, key: string | null = `key-${randomUUID()}`, user = admin, authSessionId?: string) => {
    sessionHolder.session = { user: { id: user }, workspace: { id: ws }, authSessionId };
    const response = await createRoute(new Request("https://helm.invalid/api/billing/v1/topup-orders", { method: "POST",
      body: JSON.stringify(body), headers: { "content-type": "application/json", ...(key ? { "idempotency-key": key } : {}) } }));
    const text = await response.text();
    return { status: response.status, body: (response.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text) as CreateBody };
  };
  const orders = (ws: string) => a.paymentOrder.count({ where: { workspaceId: ws } });

  it("never treats a supplied target as an old request when targeted links are disabled", async () => {
    const { ws } = await payerWorkspace();
    await expect(issueTopupTargetUrl(a, { actorUserId: admin, workspaceId: ws })).rejects.toThrow("topup_target_invalid");
    for (const target of ["invalid", null, "", ["duplicate", "duplicate"]]) {
      expect(await create(ws, { provider: "alipay", amountFen: "10000", target }))
        .toEqual({ status: 403, body: { error: "topup_target_invalid" } });
    }
    expect(await orders(ws)).toBe(0);
  });

  it("preserves legacy retries only while the order still points to the current binding", async () => {
    const { ws, payerId } = await payerWorkspace();
    const retry = () => create(ws, { provider: "alipay", amountFen: "10000" }, "legacy-refresh");
    expect((await retry()).status).toBe(201);
    const binding = await a.payerScopeBinding.findFirstOrThrow({ where: { activeScopeRef: ws } });
    await revokeBinding(b, { actorUserId: admin, bindingId: binding.id, expectedVersion: binding.version, evidenceRef: "test:revoke" });
    expect(await retry()).toEqual({ status: 404, body: { error: "payer_unresolved" } });
    expect(await orders(ws)).toBe(1);
    const payer = await a.payerAccount.findUniqueOrThrow({ where: { id: payerId } });
    await bindScope(b, { actorUserId: admin, payerAccountId: payerId, expectedPayerVersion: payer.version,
      scopeKind: "workspace", scopeRef: ws, evidenceRef: "test:rebind" });
    expect(await retry()).toEqual({ status: 409, body: { error: "topup_idempotency_conflict" } });
    expect(await orders(ws)).toBe(1);
  });

  describe("server-issued top-up targets", () => {
    const amount = { provider: "alipay", amountFen: "10000" };
    const denied = { status: 403, body: { error: "topup_target_invalid" } };
    const actor = (ws: string, user = admin) => ({ workspaceId: ws, actorUserId: user });
    const issue = async (ws: string, user = admin) => {
      const url = new URL(await issueTopupTargetUrl(a, actor(ws, user), 1234));
      expect(url.origin + url.pathname).toBe("https://helm.example.invalid/billing/topup");
      expect(url.searchParams.get("suggestedFen")).toBe("10000");
      expect(url.searchParams.get("target")).toMatch(/^v1\.[0-9]{13}\.[A-Za-z0-9_-]{43}$/);
      return url.searchParams.get("target")!;
    };
    // Two existing enterprise fixtures stand in for the two destinations. Only this test supplies the
    // trusted workspace and payer markers. It does not enable consumer accounts or introduce a registration.
    async function fixtures() {
      const org = await payerWorkspace("shadow"), personal = await payerWorkspace("shadow");
      const markers = new Map([[org.ws, false], [personal.ws, true]]);
      const payerMarkers = new Map([[org.payerId, false], [personal.payerId, true]]);
      const policy: Exclude<targetPolicy.TopupTargetPolicy, "legacy"> = {
        key: randomBytes(32),
        readOwnership: async (_tx, subject) => {
          const workspacePersonal = markers.get(subject.workspaceId), payerPersonal = payerMarkers.get(subject.payerAccountId);
          if (workspacePersonal === undefined || payerPersonal === undefined) return null;
          if ((workspacePersonal || payerPersonal) && subject.actorUserId !== admin) return null;
          return { workspacePersonal, payerPersonal };
        },
      };
      const selected = vi.spyOn(targetPolicy, "topupTargetPolicy").mockReturnValue(policy);
      return { org, personal, markers, payerMarkers, policy, selected };
    }
    async function browser(ws: string, user = admin) {
      const session = await a.authSession.create({ data: { userId: user, activeWorkspaceId: ws,
        sessionKeyHash: randomUUID(), expiresAt: new Date(Date.now() + 3_600_000) } });
      return {
        id: session.id,
        submit: (target?: unknown, key?: string, extra?: object) =>
          create(ws, { ...amount, target, ...extra }, key, user, session.id),
        page: async (target?: string | string[], order?: string) => {
          sessionHolder.session = { user: { id: user }, workspace: { id: ws }, authSessionId: session.id, membership: { role: "OWNER" } };
          return renderToStaticMarkup(await TopupPage({ searchParams: Promise.resolve({ target, order, suggestedFen: "1234" }) }));
        },
      };
    }
    afterEach(() => { vi.restoreAllMocks(); sessionHolder.session = null; });

    const syntheticRisk = () => ({ version: "limits:1", validFrom: new Date(Date.now() - 86400000),
      validUntil: new Date(Date.now() + 86400000), accountDayFen: BigInt(5000), accountMonthFen: BigInt(5000),
      platformDayFen: BigInt(50000) });

    async function consumerFixture(numerator = "70", denominator = "2") {
      const org = await payerWorkspace(), personalUser = org.member, suffix = `${run}-${seq}`;
      await a.membership.updateMany({ where: { workspaceId: org.ws, userId: personalUser }, data: { role: "OWNER" } });
      const ws = `personal-${suffix}`, payerInput = {
        ...actor(ws, personalUser), kind: "consumer" as const, contractSubjectRef: personalUser,
      };
      await a.$executeRaw`INSERT INTO Workspace (id,name,slug,personalOwnerUserId,updatedAt) VALUES (${ws},'Synthetic',${ws},${personalUser},NOW(3))`;
      await a.$executeRaw`INSERT INTO Membership (id,workspaceId,userId,role,status,updatedAt)
        VALUES (${`m-${ws}`},${ws},${personalUser},'OWNER','ACTIVE',NOW(3))`;
      await expect(createPayerAccount(a, payerInput)).rejects.toThrow("payer_kind_not_enabled");
      const policy = vi.spyOn(consumer, "consumerPolicy").mockReturnValue({
        owner: consumer.registeredOwner, authorize: async () => true,
      });
      await expect(createPayerAccount(a, { ...payerInput, workspaceId: org.ws })).rejects.toThrow("payer_binding_forbidden");
      await expect(createPayerAccount(a, { ...payerInput, kind: "enterprise_contract" })).rejects.toThrow("payer_binding_forbidden");
      const payer = await createPayerAccount(a, payerInput);
      expect(payer).toMatchObject({ kind: "consumer", governingWorkspaceId: ws, billingMode: "off", overdraftLimitFen: BigInt(0) });
      expect((await createPayerAccount(b, payerInput)).id).toBe(payer.id);
      const bind = { actorUserId: personalUser, payerAccountId: payer.id, expectedPayerVersion: 1,
        scopeKind: "workspace" as const, scopeRef: ws, evidenceRef: "consent:synthetic" };
      await expect(bindScope(a, { ...bind, scopeRef: org.ws })).rejects.toThrow("payer_binding_forbidden");
      await expect(bindScope(a, { ...bind, payerAccountId: org.payerId, expectedPayerVersion: 2 })).rejects.toThrow("payer_binding_forbidden");
      await bindScope(a, bind);

      const [owner, maker, checker] = ["owner", "maker", "checker"].map(key => `window-${key}-${suffix}`);
      const existing = await a.workspace.findUnique({ where: { systemKey: "helm_reserved_primary" } });
      const reserved = existing?.id ?? `reserved-${suffix}`;
      if (!existing) await a.$executeRaw`INSERT INTO Workspace (id,name,slug,workspaceClass,systemKey,updatedAt)
        VALUES (${reserved},'Synthetic',${reserved},'HELM_RESERVED','helm_reserved_primary',NOW(3))`;
      for (const user of [owner, maker, checker]) {
        await a.$executeRaw`INSERT INTO User (id,name,email,updatedAt) VALUES (${user},'Synthetic',${`${user}@example.invalid`},NOW(3))`;
        await a.$executeRaw`INSERT INTO Membership (id,workspaceId,userId,role,status,updatedAt)
          VALUES (${`m-${user}`},${reserved},${user},${user === owner ? "OWNER" : "MEMBER"},'ACTIVE',NOW(3))`;
        if (user !== owner) await grantPlatformFinanceRole(a, { actorUserId: owner, userId: user,
          role: user === maker ? "maker" : "checker", evidenceRef: "roster:synthetic" });
      }
      async function approve(request: PlatformOperationRequest) {
        const common = { request, evidenceRef: `approval:${randomUUID()}`, confirmEnforce: true };
        await draftPlatformOperation(a, { ...common, actorUserId: maker });
        return (await reviewPlatformOperation(b, { ...common, actorUserId: checker, decision: "approve",
          reviewEvidenceRef: "review:synthetic" })).operation.resultRef!;
      }
      await expect(proposeCreditFacility(a, { actorUserId: maker, payerAccountId: payer.id, limitFen: BigInt(100),
        operationKey: "credit:synthetic", evidenceRef: "credit:synthetic", validUntil: null })).rejects.toThrow("payer_account_unavailable");
      await expect(approve({ kind: "overdraft_limit", workspaceId: ws, fromLimitFen: "0", toLimitFen: "5" }))
        .rejects.toThrow("workspace_unavailable");
      await approve({ kind: "billing_mode", workspaceId: ws, fromMode: "off", toMode: "shadow" });
      const productCode = `window-${suffix}`, meter = { billingEventRef: "synthetic:unit", meterUnit: "unit" };
      const from = new Date(Date.now() - 86400000), until = new Date(Date.UTC(new Date().getUTCFullYear() + 2, 0, 1));
      const priceVersionId = await approve({ kind: "price_publish", productCode, version: 1, ...meter,
        priceLabel: "approved_billing_price", approvalRef: "price:synthetic", acceptanceRef: "price:accepted",
        unitPriceFenNumerator: numerator, unitPriceDenominator: denominator, effectiveFrom: from.toISOString(), effectiveUntil: until.toISOString() });
      const limit = BigInt(20000);
      const { grant } = await createSpendGrant(a, { actorUserId: personalUser, payerAccountId: payer.id,
        priceVersionId, operationKey: "grant:synthetic", evidenceRef: "consent:grant", triggerKind: "scheduled",
        validFrom: from, validUntil: until, limits: { perChargeLimitFen: limit, dailyLimitFen: limit, monthlyLimitFen: limit } });
      const active = await changeSpendGrant(a, { actorUserId: personalUser, grantId: grant.id, expectedVersion: 1,
        action: "activate", evidenceRef: "consent:active" });
      const client = await browser(ws, personalUser);
      expect((await client.submit()).status).not.toBe(201);
      expect(await orders(ws)).toBe(0);
      vi.spyOn(targetPolicy, "topupTargetPolicy").mockReturnValue({ key: randomBytes(32),
        readOwnership: async (_, input) => ({ workspacePersonal: input.workspaceId === ws, payerPersonal: input.payerAccountId === payer.id }) });
      const token = await issue(ws, personalUser);
      expect(await client.page(token)).toContain("充值到：<bdi>个人版</bdi>");
      await b.authSession.update({ where: { id: client.id }, data: { activeWorkspaceId: org.ws } });
      expect(await client.page(token)).toContain("切换");
      expect(await client.submit(token)).toEqual(denied);
      expect(await orders(ws)).toBe(0);
      await b.authSession.update({ where: { id: client.id }, data: { activeWorkspaceId: ws } });
      return { ws, personalUser, payer, policy, client, token, approve, grant, active, priceVersionId, productCode, meter, limit, maker, checker };
    }

    it("consumer windows: checks exception access before preview, provider query and acknowledgement", async () => {
      const { ws, personalUser, payer, client, token, maker, checker } = await consumerFixture();
      const adapter = vi.fn(() => createAlipayTopupAdapter(config, double.fetch));
      const operator = (...argv: string[]) => runTopupExceptionsOperator(a, argv, adapter);
      const before = (await operator("list")).output;
      const submitted = await client.submit(token);
      const row = await a.paymentOrder.findUniqueOrThrow({ where: { id: submitted.body.order.id } });
      const o = { ...row, payerId: payer.id };
      expect(await notify(double.notify(trade(o, { refund_fee: "1.00" })))).toEqual([200, "success"]);
      const key = `unknown_before_credit:alipay:${o.providerOrderNo}`;
      expect(await exceptions(key)).toBe(1);
      double.trades.set(o.providerOrderNo, { code: "10000", msg: "Success", ...trade(o) });
      const reverify = (user: string, ...flags: string[]) =>
        operator("reverify", `--order-id=${row.id}`, `--actor-user-id=${user}`, ...flags);
      const ack = (user: string, ...flags: string[]) =>
        operator("ack", `--key=${key}`, `--actor-user-id=${user}`, "--note=checked", ...flags);
      const forbidden = { exitCode: 1, output: { ok: false, code: "actor_forbidden" } };
      expect(await reverify(personalUser)).toMatchObject({ exitCode: 0, output: { applied: false } });
      expect(await ack(personalUser)).toMatchObject({ exitCode: 0, output: { applied: false } });
      await b.membership.updateMany({ where: { workspaceId: ws, userId: personalUser }, data: { role: "BILLING_ADMIN" } });
      await b.$executeRaw`INSERT INTO Membership (id,workspaceId,userId,role,status,updatedAt)
        VALUES (${`second-${ws}`},${ws},${admin},'OWNER','ACTIVE',NOW(3))`;
      for (const user of [personalUser, admin]) {
        expect.soft(await reverify(user)).toEqual(forbidden);
        expect.soft(await reverify(user, "--apply")).toEqual(forbidden);
        expect.soft(await ack(user)).toEqual(forbidden);
        expect.soft(await ack(user, "--apply")).toEqual(forbidden);
      }
      expect.soft(adapter).not.toHaveBeenCalled();
      expect.soft(await effects(o)).toEqual({ ...untouched, state: "unknown" });
      expect.soft(await a.billingOutbox.count({ where: { aggregateId: key, deliveredAt: null } })).toBe(1);
      expect.soft(await a.auditLog.count({ where: { targetId: row.id, actionType: { in:
        ["BILLING_TOPUP_REVERIFY", "BILLING_TOPUP_PAYMENT_EXCEPTION_HANDLED"] } } })).toBe(0);
      expect.soft((await operator("list")).output).toEqual(before);
      expect.soft((await operator("list", "--all", "--limit=500")).output)
        .not.toMatchObject({ exceptions: expect.arrayContaining([expect.objectContaining({ key })]) });
      expect.soft(await operator("list", `--actor-user-id=${personalUser}`)).toEqual(forbidden);
      expect(await operator("list", `--actor-user-id=${checker}`, "--limit=500")).toMatchObject({
        exitCode: 0, output: { exceptions: expect.arrayContaining([expect.objectContaining({ key })]) } });
      expect(await reverify(maker, "--apply")).toMatchObject({ exitCode: 0, output: { result: { outcome: "credited" } } });
      expect(await ack(checker, "--apply")).toMatchObject({ exitCode: 0, output: { applied: true } });
      expect(await effects(o)).toEqual({ state: "paid_verified", payments: 1, funds: 1, wallet: UNIT });
      expect(await a.auditLog.count({ where: { targetId: row.id, actionType: "BILLING_TOPUP_REVERIFY", userId: maker } })).toBe(1);
      expect(await a.auditLog.count({ where: { targetId: row.id, actionType: "BILLING_TOPUP_PAYMENT_EXCEPTION_HANDLED",
        userId: checker } })).toBe(1);
      await b.membership.updateMany({ where: { userId: checker }, data: { status: "INACTIVE" } });
      expect(await operator("list", "--all", `--actor-user-id=${checker}`)).toEqual(forbidden);
      expect(await reverify(checker, "--apply")).toEqual(forbidden);
      expect(await ack(checker)).toEqual(forbidden);
      expect(adapter).toHaveBeenCalledTimes(1);
    }, 30000);

    it("consumer windows: only the original transaction may redeem a verified credit, once", async () => {
      const { ws, payer, client, token } = await consumerFixture();
      const submitted = await client.submit(token);
      const row = await a.paymentOrder.findUniqueOrThrow({ where: { id: submitted.body.order.id } });
      const o = { ...row, payerId: payer.id };
      const forged: journal.PostFundsInput & { kind: "topup" } = {
        kind: "topup", payerAccountId: payer.id, operationKey: `topup:alipay:${trade(o).trade_no}`,
        actor: { type: "SYSTEM", ref: "billing-topup-verifier" }, evidenceRef: `payment-order:${row.id}`,
        entries: [{ account: "topup_clearing", direction: "debit", amountFen: UNIT },
          { account: "customer_wallet_available", direction: "credit", amountFen: UNIT }],
      };
      expect(row.workspaceId).toBe(ws);
      await expect(a.$transaction(tx => journal.postFundsTransactionInTransaction(tx, forged)))
        .rejects.toThrow("funds_accounts_not_allowed");
      await expect(a.$transaction(tx => journal.postVerifiedTopupInTransaction(tx, forged)))
        .rejects.toThrow("funds_accounts_not_allowed");
      expect(await effects(o)).toEqual(untouched);

      const post = journal.postVerifiedTopupInTransaction;
      const redeem = vi.spyOn(journal, "postVerifiedTopupInTransaction").mockImplementation(async (tx, receipt) => {
        await expect(post(tx, { ...receipt })).rejects.toThrow("funds_accounts_not_allowed");
        await expect(b.$transaction(other => post(other, receipt))).rejects.toThrow("funds_accounts_not_allowed");
        const posted = await post(tx, receipt);
        await expect(post(tx, receipt)).rejects.toThrow("funds_accounts_not_allowed");
        return posted;
      });
      const callback = double.notify(trade(o));
      expect(await notify(callback)).toEqual([200, "success"]);
      expect(await notify(callback)).toEqual([200, "success"]);
      expect(redeem).toHaveBeenCalledTimes(1);
      expect(await effects(o)).toEqual({ state: "paid_verified", payments: 1, funds: 1, wallet: UNIT });
    }, 30000);

    it("consumer windows: rechecks OWNER for existing orders and links after demotion", async () => {
      const { ws, personalUser, client, token, payer } = await consumerFixture();
      const key = "original-order";
      const submitted = await client.submit(token, key);
      const row = await a.paymentOrder.findUniqueOrThrow({ where: { id: submitted.body.order.id } });
      await b.membership.updateMany({ where: { workspaceId: ws, userId: personalUser }, data: { role: "BILLING_ADMIN" } });
      expect(await client.page(token)).toContain("切换");
      expect.soft((await client.submit(token, key)).status).toBe(403);
      expect.soft((await client.submit(token)).status).toBe(403);
      for (const route of [orderRoute as typeof verifyRoute, verifyRoute, closeRoute]) {
        expect.soft(await onOrder(route, row.id, personalUser, ws)).toEqual({ status: 403, body: { error: "topup_forbidden" } });
      }
      await expect(readTopupOrderSnapshot(a, { ...actor(ws, personalUser), paymentOrderId: row.id }))
        .rejects.toThrow("topup_forbidden");
      expect(await orders(ws)).toBe(1);
      expect((await a.paymentOrder.findUniqueOrThrow({ where: { id: row.id } })).queryCount).toBe(0);
      expect(await effects({ ...row, payerId: payer.id })).toEqual(untouched);
    }, 30000);

    async function fundedConsumer(numerator = "70") {
      const fixture = await consumerFixture(numerator);
      const { client, token, approve, payer, ws, personalUser } = fixture;
      const submitted = await client.submit(token);
      const payment = await a.paymentOrder.findUniqueOrThrow({ where: { id: submitted.body.order.id } });
      expect(await notify(double.notify(trade({ ...payment, payerId: payer.id })))).toEqual([200, "success"]);
      await approve({ kind: "billing_mode", workspaceId: ws, fromMode: "shadow", toMode: "enforce" });
      const who = { policy: "personal_prepaid" as const, userId: personalUser, workspaceId: ws, payerAccountId: payer.id };
      return { ...fixture, who };
    }

    it.each(["aggregate", "timing", "empty", "supplement", "message", "failed-count", "release", "round", "hard", "revoked", "isolation", "inactive"])(
      "consumer windows: resolves %s from independent original evidence", async scenario => {
        const message = scenario === "message" || scenario === "failed-count";
        const shortage = ["empty", "supplement", "hard", "revoked"].includes(scenario);
        const peer = scenario === "isolation" ? await fundedConsumer() : null;
        if (peer) vi.restoreAllMocks();
        const { ws, personalUser, payer, policy, client, token, approve, grant, active, priceVersionId, productCode, meter,
          limit, maker, who } = await fundedConsumer(message ? "20" : "70");
        const first: WindowOrder = { ...meter, operationRef: "task:1", requestId: "task:1", streamRef: "stream:1",
          segment: 0, holdRef: null, startedBy: "activation:1", caseRef: "case:1", planVersion: "plan:1",
          capVersion: "cap:1", triggerKind: "scheduled", quantityLimit: message ? "2" : "3" };
        const clocks = [0, 1].map(() => new PrismaClient({ datasources: { db: { url: url + (url!.includes("?") ? "&" : "?") + "connection_limit=1" } } }));
        const [left, right] = clocks;
        let boundary = Date.UTC(new Date().getUTCFullYear() + 1, scenario === "hard" ? 3 : scenario === "revoked" ? 4 : peer ? 5 : 2, 1) - 8 * 3600000;
        // These cases deliberately leave an unresolved platform-day exposure. Keep previous evidence
        // on a reused fixture and select a fresh day for the next independent synthetic operation.
        if (scenario === "hard" || scenario === "revoked" || peer) {
          const open = await a.$queryRaw<{ dayKey: string }[]>`SELECT DISTINCT e.dayKey FROM BillingPrepaidEvent e
            WHERE e.kind='pending' AND NOT EXISTS
              (SELECT 1 FROM BillingPrepaidEvent n WHERE n.holdRef=e.holdRef AND n.seq>e.seq)`;
          const busy = new Set(open.map(row => row.dayKey));
          while (busy.has(billingPeriodKeys(new Date(boundary - 120000)).day)) boundary += 86400000;
        }
        async function clock(offset: number) {
          for (const db of clocks) await db.$executeRawUnsafe("SET timestamp = " + (boundary / 1000 + offset));
        }
        const risk = { ...syntheticRisk(), validUntil: new Date(boundary + 86400000) };
        const actionLimitFen = scenario === "hard" ? BigInt(105) : limit;
        const startedAt = new Date(boundary + (scenario === "timing" ? 1 : -60) * 1000);
        const pricedAt = new Date(+startedAt + 1000);
        const accepted = new Map([[first.requestId, first]]);
        let rules: typeof risk | undefined = risk;
        const auth: WindowAuthority = { authorize: async () => who, verify: async (_, __, input) => {
          const request = accepted.get(input.requestId);
          if (!request) return null;
          return { request, subject: who, active: true, dispatch: "new", phase: request.segment ? "in_progress" : "starting",
            productCode, grantId: grant.id, grantVersion: active.version, priceVersionId, risk: rules, priceThrough: new Date(boundary + 3600000),
            dailyCapFen: limit, actionLimitFen, unreservedUsage: "none", ...(request.segment ? { startedAt, pricedAt } : {}) };
        } };
        const source = new Map<string, WindowResolution>();
        const authority: ResolutionAuthority = {
          identify: async () => ({ subject: who, actorUserId: personalUser, access: "owner" }),
          verify: async (_, input, previousKey) => {
            const command = source.get(input.actionKey);
            if (!command) return null;
            return { subject: who, command, previousKey, final: ["settle", "release"].includes(command.outcome.kind),
              confirmedShortfall: shortage, actionLimitFen, dailyCapFen: limit, risk, grantVersion: active.version,
              meter: message ? "count" : "minute" };
          },
        };
        const finance: ResolutionAuthority = { ...authority, identify: async () => ({ subject: who, actorUserId: maker, access: "finance" }) };
        try {
          await clock(-120);
          rules = undefined;
          expect(await prepaidWindow(left, auth, "reserve", first)).toMatchObject({ code: "limits_unavailable" });
          rules = { ...risk, validUntil: new Date(boundary - 120000) };
          expect(await prepaidWindow(left, auth, "reserve", first)).toMatchObject({ code: "limits_unavailable" });
          rules = risk;
          const held = await prepaidWindow(left, auth, "reserve", first);
          expect(held).toMatchObject({ status: "held" });
          if (held.status !== "held") throw new Error("missing_hold");
          const original = { original: first, holdRef: held.holdRef };
          const make = (outcome: WindowResolution["outcome"]): WindowResolution => {
            const command = { ...original, outcome, actionKey: "task:1:" + outcome.kind, evidenceRef: "proof:" + outcome.kind };
            source.set(command.actionKey, command);
            return command;
          };
          const release = make({ kind: "release", reason: "not_executed" });
          if (scenario === "release") {
            const results = await Promise.all(clocks.map(db => resolvePrepaidWindow(db, authority, "release", release)));
            for (const result of results) expect(result).toMatchObject({ state: "released", releasedFen: "105", personalFen: "0" });
            expect(await a.billingCharge.count({ where: { payerAccountId: payer.id } })).toBe(0);
            return;
          }
          await clock(scenario === "timing" ? 0 : -61);
          const start = make({ kind: "start" });
          expect(await resolvePrepaidWindow(left, authority, "start", start)).toMatchObject({ state: "started" });
          if (peer) {
            await clock(-5);
            const pending = make({ kind: "settle", startedAt, pricedAt, quantityUsed: "300", totalMillis: "18000000" });
            const before = await readPrepaidWindow(left, finance, original);
            if (!("exposure" in before)) throw new Error("missing_finance_receipt");
            const platform = before.exposure.platformDay;
            const worst = BigInt(platform.bookedFen) + BigInt(platform.estimatedFen) + BigInt(10500);
            expect(await resolvePrepaidWindow(left, authority, "settle", pending))
              .toMatchObject({ state: "pending", heldFen: "105" });
            expect(await resolvePrepaidWindow(right, authority, "confirm", pending)).toMatchObject({ code: "still_pending" });
            const next = { ...first, requestId: "second", operationRef: "second", streamRef: "second" };
            accepted.set(next.requestId, next);
            expect(await prepaidWindow(left, auth, "reserve", next)).toMatchObject({ code: "exposure_incomplete" });
            expect(await resolvePrepaidWindow(left, authority, "release", release)).toMatchObject({ code: "idempotency_conflict" });
            const other = (platformDayFen: bigint): WindowAuthority => ({
              authorize: async () => peer.who,
              verify: async () => ({ request: next, subject: peer.who, active: true, dispatch: "new", phase: "starting",
                productCode: peer.productCode, grantId: peer.grant.id, grantVersion: peer.active.version,
                priceVersionId: peer.priceVersionId, risk: { ...risk, platformDayFen }, priceThrough: new Date(boundary + 3600000),
                dailyCapFen: limit, actionLimitFen: limit, unreservedUsage: "none" }),
            });
            expect.soft(await prepaidWindow(right, other(worst), "reserve", next)).toMatchObject({ code: "exposure_limit" });
            expect.soft(await prepaidWindow(right, other(worst + BigInt(1)), "reserve", next)).toMatchObject({ status: "held" });
            expect(await readPrepaidWindow(left, finance, original)).toMatchObject({ companyFen: "0", unresolvedFen: "10500",
              exposure: { platformDay: { estimatedFen: String(BigInt(platform.estimatedFen) + BigInt(10500)) } } });
            return;
          }
          if (scenario === "inactive") {
            await clock(-5);
            const second = { ...first, requestId: "unused", operationRef: "unused", streamRef: "unused" };
            accepted.set(second.requestId, second);
            const unused = await prepaidWindow(left, auth, "reserve", second);
            if (unused.status !== "held") throw new Error("missing_other_hold");
            await a.membership.updateMany({ where: { workspaceId: ws, userId: personalUser }, data: { status: "INACTIVE" } });
            const next = { ...first, requestId: "another", operationRef: "another", streamRef: "another" };
            accepted.set(next.requestId, next);
            expect(await prepaidWindow(left, auth, "reserve", next)).toMatchObject({ code: "prepaid_forbidden" });
            expect(await prepaidWindow(left, auth, "renew", { ...first, segment: 1, holdRef: held.holdRef,
              requestId: "renew:inactive", quantityLimit: "1" })).toMatchObject({ code: "prepaid_forbidden" });
            expect(await resolvePrepaidWindow(left, authority, "start", { ...start, original: second,
              holdRef: unused.holdRef, actionKey: "start:unused" })).toMatchObject({ code: "prepaid_forbidden" });
            expect(await readPrepaidWindow(left, authority, original)).toMatchObject({ code: "prepaid_forbidden" });
            expect.soft(await readPrepaidWindow(right, finance, original)).toMatchObject({ state: "started", heldFen: "105" });
            const done = make({ kind: "settle", startedAt, pricedAt, quantityUsed: "1", totalMillis: "45000" });
            expect(await resolvePrepaidWindow(left, finance, "settle", done)).toMatchObject({ code: "prepaid_forbidden" });
            const impostor: ResolutionAuthority = { ...authority, identify: async () => ({ subject: who, actorUserId: maker, access: "owner" }) };
            expect(await resolvePrepaidWindow(left, impostor, "settle", done)).toMatchObject({ code: "prepaid_forbidden" });
            expect(await resolvePrepaidWindow(left, authority, "settle", { ...done, evidenceRef: "wrong" })).toMatchObject({ code: "prepaid_forbidden" });
            expect.soft(await resolvePrepaidWindow(left, authority, "settle", done)).toMatchObject({ state: "settled", personalFen: "35", releasedFen: "70" });
            const close = { ...release, original: second, holdRef: unused.holdRef, actionKey: "release:unused" };
            source.set(close.actionKey, close);
            expect.soft(await resolvePrepaidWindow(right, authority, "release", close)).toMatchObject({ state: "released", releasedFen: "105" });
            expect(await resolvePrepaidWindow(left, authority, "lookup", done)).toMatchObject({ code: "prepaid_forbidden" });
            expect(await readPrepaidWindow(right, finance, original)).toMatchObject({ state: "settled", heldFen: "0" });
            expect(await a.$transaction(tx => journal.heldEnforceFenInTransaction(tx, payer.id))).toBe(BigInt(0));
            return;
          }
          let competing: WindowResolution | undefined;
          if (shortage) {
            // A distinct one-fen product holds the rest of the wallet. The original cannot consume its coverage.
            const product = productCode + "-fixed", fixed = { billingEventRef: "synthetic:fixed", meterUnit: "piece" };
            const from = new Date(Date.now() - 86400000), until = new Date(boundary + 86400000);
            const price = await approve({ kind: "price_publish", productCode: product, version: 1, ...fixed,
              priceLabel: "approved_billing_price", approvalRef: "price:fixed", acceptanceRef: "price:accepted",
              unitPriceFenNumerator: "1", unitPriceDenominator: "1", effectiveFrom: from.toISOString(), effectiveUntil: until.toISOString() });
            const { grant: other } = await createSpendGrant(a, { actorUserId: personalUser, payerAccountId: payer.id,
              priceVersionId: price, operationKey: "grant:fixed", evidenceRef: "consent:fixed", triggerKind: "scheduled",
              validFrom: from, validUntil: until, limits: { perChargeLimitFen: limit, dailyLimitFen: limit, monthlyLimitFen: limit } });
            const enabled = await changeSpendGrant(a, { actorUserId: personalUser, grantId: other.id, expectedVersion: 1,
              action: "activate", evidenceRef: "consent:active" });
            const request = { ...first, ...fixed, requestId: "other", operationRef: "other", streamRef: "other",
              quantityLimit: ["supplement", "revoked"].includes(scenario) ? "9883" : "9895" };
            const fixedAuth: WindowAuthority = { ...auth, verify: async () => ({ request, subject: who, active: true, dispatch: "new",
              phase: "starting", productCode: product, grantId: other.id, grantVersion: enabled.version, priceVersionId: price,
              risk, priceThrough: new Date(boundary + 3600000), dailyCapFen: limit, actionLimitFen: limit, unreservedUsage: "none" }) };
            const fixedHold = await prepaidWindow(left, fixedAuth, "reserve", request);
            if (fixedHold.status !== "held") throw new Error("missing_fixed_hold");
            competing = { ...release, original: request, holdRef: fixedHold.holdRef, actionKey: "task:1:settle" };
          }
          await clock(240);
          if (scenario === "failed-count") {
            const provisional = make({ kind: "estimate", startedAt, pricedAt, quantityUsed: "1" });
            expect(await resolvePrepaidWindow(left, authority, "observe", provisional)).toMatchObject({ code: "meter_invalid" });
            expect(await readPrepaidWindow(right, authority, original)).toMatchObject({ state: "started", heldFen: "20" });
            expect(await resolvePrepaidWindow(left, authority, "observe", make({ kind: "pending" }))).toMatchObject({ state: "pending" });
            const failed = make({ kind: "release", reason: "failed" });
            expect(await resolvePrepaidWindow(left, authority, "release", failed))
              .toMatchObject({ state: "released", releasedFen: "20", heldFen: "0" });
            expect(await a.billingCharge.count({ where: { payerAccountId: payer.id } })).toBe(0);
            return;
          }
          if (scenario === "aggregate") {
            const covered = make({ kind: "estimate", startedAt, pricedAt, quantityUsed: "1", totalMillis: "35000" });
            expect(await resolvePrepaidWindow(left, authority, "observe", covered)).toMatchObject({ state: "estimate", heldFen: "105" });
          }
          if (!message && scenario !== "round") {
            for (let segment = 1; segment <= (shortage ? 1 : 2); segment++) {
              const next = { ...first, requestId: "task:1:minute:" + segment, segment, holdRef: held.holdRef, quantityLimit: "1" };
              accepted.set(next.requestId, next);
              if (scenario === "aggregate" && segment === 1) {
                const changed: WindowAuthority = { ...auth, verify: async (...args) => {
                  const valid = await auth.verify(...args);
                  return valid && { ...valid, pricedAt: new Date(+pricedAt + 1000) };
                } };
                expect(await prepaidWindow(left, changed, "renew", next)).toMatchObject({ code: "idempotency_conflict" });
                await clock(3600);
                const late: WindowAuthority = { ...auth, verify: async (...args) => {
                  const valid = await auth.verify(...args);
                  return valid && { ...valid, pricedAt: valid.priceThrough, priceThrough: new Date(boundary + 7200000) };
                } };
                expect(await prepaidWindow(left, late, "renew", next)).toMatchObject({ code: "start_unverified" });
                await clock(240);
              }
              const pair = await Promise.all(clocks.map(db => prepaidWindow(db, auth, "renew", next)));
              expect(pair.map(r => r.status).sort()).toEqual(shortage ? ["insufficient", "insufficient"] : ["held", "recorded"]);
              if (shortage) expect(pair[0]).toMatchObject({ closed: true, reasons: scenario === "hard" ? ["funds", "hard_limit"] : ["funds"] });
            }
          }
          const usage = { startedAt, pricedAt, quantityUsed: message ? "1" : scenario === "round" ? "2" : "4",
            ...(message ? {} : { totalMillis: scenario === "round" ? String(61000 + 59000) : "210000" }) };
          if (scenario === "empty") {
            // Cash arriving after the refusal, even before the first estimate, is not supplemental authority.
            const deposit = await client.submit(token);
            const order = await a.paymentOrder.findUniqueOrThrow({ where: { id: deposit.body.order.id } });
            expect(await notify(double.notify(trade({ ...order, payerId: payer.id })))).toEqual([200, "success"]);
            policy.mockReturnValue({ owner: consumer.registeredOwner, authorize: async () => true,
              supplement: async () => { throw new Error("later_deposit_is_not_prior_coverage"); } });
            const estimate = make({ kind: "estimate", ...usage });
            expect(await resolvePrepaidWindow(left, authority, "observe", estimate)).toMatchObject({ state: "estimate" });
            expect(await readPrepaidWindow(right, finance, original)).toMatchObject({ companyFen: "35",
              exposure: { accountDay: { estimatedFen: "35", bookedFen: "0" } } });
          }
          if (scenario === "empty") {
            await clock(-10);
            for (const scope of ["accountDayFen", "accountMonthFen", "platformDayFen"] as const) {
              rules = { ...risk, [scope]: BigInt(35) };
              const simultaneous = clocks.map((db, n) => {
                const id = "blocked:" + scope + n;
                const next = { ...first, operationRef: id, requestId: id, streamRef: id };
                accepted.set(id, next);
                return prepaidWindow(db, auth, "reserve", next);
              });
              for (const result of await Promise.all(simultaneous)) expect(result).toMatchObject({ code: "exposure_limit" });
            }
            rules = risk;
            await clock(240);
          }
          let otherEstimates: bigint | undefined;
          if (message || scenario === "empty") {
            const prior = await readPrepaidWindow(right, finance, original);
            if (!("exposure" in prior)) throw new Error("missing_finance_receipt");
            otherEstimates = BigInt(prior.exposure.platformDay.estimatedFen) - BigInt(prior.companyFen);
            const pending = make({ kind: "pending" });
            expect(await resolvePrepaidWindow(left, authority, "observe", pending)).toMatchObject({ state: "pending" });
            expect(await readPrepaidWindow(right, finance, original)).toMatchObject({
              exposure: { platformDay: { estimatedFen: String(otherEstimates + actionLimitFen) } },
            });
            const next = { ...first, operationRef: "task:2", requestId: "task:2", streamRef: "stream:2" };
            accepted.set(next.requestId, next);
            await clock(-5);
            expect(await prepaidWindow(right, auth, "reserve", next)).toMatchObject({ code: "exposure_incomplete" });
            await clock(240);
          }
          const settle = make({ kind: "settle", ...usage });
          expect(await resolvePrepaidWindow(right, authority, "lookup", settle)).toEqual({ status: "unknown", closed: false });
          expect(await resolvePrepaidWindow(left, authority, "settle", { ...settle, evidenceRef: "different" }))
            .toMatchObject({ status: "rejected" });
          const invalid = { ...settle, outcome: { ...usage, kind: "settle" as const, quantityUsed: "1.5" } };
          expect(await resolvePrepaidWindow(left, authority, "settle", invalid)).toMatchObject({ code: "request_invalid" });
          if (scenario === "round") {
            await changeSpendGrant(a, { actorUserId: personalUser, grantId: grant.id, expectedVersion: active.version,
              action: "revoke", evidenceRef: "consent:withdraw" });
          }
          if (scenario === "supplement" || scenario === "revoked") {
            expect(await resolvePrepaidWindow(left, authority, "settle", settle)).toMatchObject({
              state: "pending", reason: "supplement_not_authorized" });
            if (scenario === "supplement") {
              if (!competing) throw new Error("missing_competitor");
              expect(await resolvePrepaidWindow(left, authority, "settle", settle))
                .toMatchObject({ state: "pending", actionKey: settle.actionKey });
              source.set(competing.actionKey, competing);
              expect(await resolvePrepaidWindow(right, authority, "release", competing)).toMatchObject({ code: "idempotency_conflict" });
              source.set(settle.actionKey, settle);
            }
            policy.mockReturnValue({ owner: consumer.registeredOwner, authorize: async () => true,
              supplement: async (_, input) => input.availableFen === BigInt(12) && input.extraFen === BigInt(12) &&
                +input.at === boundary + 240000 ? "permission:12" : null });
            expect(await resolvePrepaidWindow(right, authority, "lookup", settle)).toMatchObject({ state: "pending" });
          }
          if (scenario === "revoked") {
            const binding = await a.payerScopeBinding.findFirstOrThrow({ where: { payerAccountId: payer.id, state: "active" } });
            await revokeBinding(a, { actorUserId: personalUser, bindingId: binding.id, expectedVersion: binding.version,
              evidenceRef: "withdraw:binding" });
            expect(await resolvePrepaidWindow(right, authority, "confirm", settle)).toMatchObject({ code: "still_pending" });
            expect(await readPrepaidWindow(right, authority, original)).toMatchObject({ state: "pending", heldFen: "105" });
            expect(await a.billingCharge.count({ where: { payerAccountId: payer.id } })).toBe(0);
            return;
          }
          if (scenario === "supplement") {
            const where = { workspaceId: ws, userId: personalUser };
            await a.membership.updateMany({ where, data: { status: "INACTIVE" } });
            expect(await resolvePrepaidWindow(right, authority, "confirm", settle)).toMatchObject({ code: "still_pending" });
            expect(await a.billingCharge.count({ where: { payerAccountId: payer.id } })).toBe(0);
            await a.membership.updateMany({ where, data: { status: "ACTIVE" } });
          }
          const results = [];
          if (scenario === "aggregate") {
            // Simulate lost acknowledgement after commit. The only subsequent call is a read.
            const lost = new Proxy(left, { get(db, key, receiver) {
              if (key !== "$transaction") return Reflect.get(db, key, receiver);
              return async (...args: Parameters<typeof left.$transaction>) => {
                await db.$transaction(...args);
                throw new Error("lost_commit_acknowledgement");
              };
            } });
            expect(await resolvePrepaidWindow(lost, authority, "settle", settle)).toEqual({ status: "unknown", closed: false });
            results.push(await resolvePrepaidWindow(right, authority, "lookup", settle));
          } else {
            results.push(...await Promise.all(clocks.map(db =>
              resolvePrepaidWindow(db, authority, scenario === "supplement" ? "confirm" : "settle", settle))));
          }
          if (scenario === "hard") {
            expect(results[0]).toMatchObject({ state: "pending", reason: "hard_limit" });
            expect(await readPrepaidWindow(right, finance, original)).toMatchObject({ companyFen: "0", unresolvedFen: "140" });
            expect(await a.billingCharge.count({ where: { payerAccountId: payer.id } })).toBe(0);
            return;
          }
          const personalFen = message ? "10" : scenario === "round" ? "70" : scenario === "empty" ? "105" :
            scenario === "supplement" ? "117" : "140";
          const companyFen = scenario === "empty" ? "35" : scenario === "supplement" ? "23" : "0";
          const expected = { state: "settled", personalFen, releasedFen: message ? "10" : shortage ? "0" : "35", heldFen: "0" };
          for (const result of results) {
            expect(result).toMatchObject(expected);
            expect(result).not.toHaveProperty("companyFen");
          }
          expect(await resolvePrepaidWindow(right, authority, "lookup", settle)).toMatchObject(expected);
          expect(await resolvePrepaidWindow(left, authority, "release", release)).toMatchObject({ code: "idempotency_conflict" });
          expect(await readPrepaidWindow(left, { ...finance, identify: async () => ({ subject: who,
            actorUserId: personalUser, access: "finance" }) }, original)).toMatchObject({ status: "rejected" });
          expect(await prepaidWindow(left, auth, "lookup", first)).toMatchObject({ state: "settled", aggregateState: "settled" });
          const report = await readPrepaidWindow(right, finance, original);
          if (otherEstimates !== undefined) {
            expect(report).toMatchObject({ exposure: { platformDay: { estimatedFen: otherEstimates.toString() } } });
          }
          if (scenario === "supplement") {
            expect(report).toMatchObject({ actionKey: settle.actionKey, history: expect.arrayContaining([
              expect.objectContaining({ kind: "pending", actionKey: settle.actionKey }),
              expect.objectContaining({ kind: "settled", actionKey: settle.actionKey }),
            ]) });
          }
          expect(report).toMatchObject({ ...expected, companyFen,
            exposure: { accountDay: { estimatedFen: "0", bookedFen: companyFen }, accountMonth: { bookedFen: companyFen } } });
          expect(report).not.toHaveProperty("movement");
          expect(report).not.toHaveProperty("details");
          if (!("settlementOperationRef" in report) || !report.settlementOperationRef) throw new Error("missing_operation");
          const operationRef = report.settlementOperationRef;
          const reader = { userId: personalUser, workspaceId: ws, grantId: randomUUID() };
          expect(await readSettlementMovement(right, reader, { workspaceId: ws, operationRef })).toMatchObject({ code: "movement_forbidden" });
          await a.$executeRaw`INSERT INTO BillingMovementReadGrant
            (id,userId,workspaceId,operationRef,payerAccountId,approvalRef,validFrom,validUntil)
            VALUES (${reader.grantId},${personalUser},${ws},${operationRef},${payer.id},'approved:synthetic',${startedAt},${risk.validUntil})`;
          expect(await readSettlementMovement(right, reader, { workspaceId: ws, operationRef })).toMatchObject({
            ok: true, walletBeforeFen: scenario === "empty" ? "20000" : "10000",
            walletAfterFen: String((scenario === "empty" ? 20000 : 10000) - Number(personalFen)) });
          const charges = await a.billingCharge.findMany({ where: { payerAccountId: payer.id } });
          expect(charges).toHaveLength(1);
          expect(charges[0]).toMatchObject({ quantity: BigInt(usage.quantityUsed), chargeFen: BigInt(personalFen),
            dayKey: billingPeriodKeys(startedAt).day });
          const buckets = await a.budgetBucket.findMany({ where: { grantId: grant.id } });
          expect(buckets.filter(b => b.settledFen === BigInt(personalFen))).toHaveLength(2);
          expect(buckets.every(b => !b.reservedFen)).toBe(true);
          expect(await a.$transaction(tx => journal.heldEnforceFenInTransaction(tx, payer.id)))
            .toBe(BigInt(shortage ? scenario === "empty" ? 9895 : 9883 : 0));
        } finally {
          await Promise.all(clocks.map(db => db.$disconnect()));
        }
      }, 30000);

    it.each(["whole", "fractional"])("consumer windows: %s fen rate under hard limits", async rate => {
      const fractional = rate === "fractional";
      const { ws, personalUser, payer, policy, client, token, approve, grant, active, priceVersionId, productCode, meter, limit } =
        fractional ? await consumerFixture("177", "5") : await consumerFixture();
      async function pay() {
        const submitted = await client.submit(token);
        expect(submitted.status).toBe(201);
        const row = await a.paymentOrder.findUniqueOrThrow({ where: { id: submitted.body.order.id } });
        const o = { ...row, payerId: payer.id };
        expect(row.payerAccountId).toBe(payer.id);
        const body = double.notify(trade(o));
        expect(await notify(body)).toEqual([200, "success"]);
        expect(await notify(body)).toEqual([200, "success"]);
        double.trades.set(o.providerOrderNo, { code: "10000", msg: "Success", ...trade(o) });
        expect((await query(o)).outcome).toBe("replayed");
        const found = await orderRoute(new Request("https://helm.invalid/x"), { params: Promise.resolve({ id: row.id }) });
        expect(found.status).toBe(200);
        expect(await found.json()).toMatchObject({ order: { id: row.id, state: "paid_verified", amountFen: "10000" } });
        return effects(o);
      }
      expect(await pay()).toEqual({ state: "paid_verified", payments: 1, funds: 1, wallet: UNIT });
      await approve({ kind: "billing_mode", workspaceId: ws, fromMode: "shadow", toMode: "enforce" });
      await expect(genericReserve(a, { type: "SYSTEM", ref: "generic" }, { subjectScope: { kind: "workspace", workspaceId: ws },
        operationRef: "other", idempotencyKey: "bypass:1", ...meter, grantId: grant.id, priceVersionId, payerRef: payer.id,
        quantity: "1", admission: "post_delivery" })).resolves.toEqual({ ok: false, code: "grant_not_active" });
      const who = { policy: "personal_prepaid" as const, userId: personalUser, workspaceId: ws, payerAccountId: payer.id };
      const first: WindowOrder = { ...meter, operationRef: "work:1", streamRef: "stream:1", requestId: "work:1", segment: 0,
        holdRef: null, startedBy: "start:1", caseRef: "case:1", planVersion: "plan:1", capVersion: "cap:1",
        triggerKind: "scheduled", quantityLimit: "3" };
      const cap = new Map([["cap:1", BigInt(105)], ["cap:2", limit]]);
      const allowed = new Map([[first.requestId, first]]);
      let startedAt = new Date();
      const begin = async (original: WindowOrder, holdRef: string) => {
        const command = { original, holdRef, actionKey: original.operationRef + ":start",
          evidenceRef: "activation:1", outcome: { kind: "start" as const } };
        const result = await resolvePrepaidWindow(a, {
          identify: async () => ({ subject: who, actorUserId: personalUser, access: "owner" }),
          verify: async (_, __, previousKey) => ({ subject: who, command, previousKey, final: false, confirmedShortfall: false,
            grantVersion: active.version, meter: "minute", risk: syntheticRisk(), actionLimitFen: limit, dailyCapFen: limit }),
        }, "start", command);
        expect(result).toMatchObject({ state: "started" });
        if (result.status === "recorded") startedAt = new Date(result.recordedAt);
      };
      let paused = false, grantVersion = active.version;
      const authority: WindowAuthority = { authorize: async () => who, verify: async (_, __, input) => {
        const request = allowed.get(input.requestId);
        if (!request || paused) return null;
        return { request, subject: who, dispatch: "new", active: true, phase: request.segment ? "in_progress" : "starting",
          grantId: grant.id, grantVersion, productCode, priceVersionId, priceThrough: new Date(Date.now() + 10000),
          startedAt, pricedAt: startedAt, risk: syntheticRisk(), dailyCapFen: fractional ? limit : cap.get(request.capVersion)!, actionLimitFen: fractional ? BigInt(141) : limit, unreservedUsage: "none" };
      } };
      const lookup = (q: WindowOrder) => prepaidWindow(b, authority, "lookup", q);
      const reserve = (q: WindowOrder) => prepaidWindow(a, authority, "reserve", q);
      const renew = (q: WindowOrder) => prepaidWindow(a, authority, "renew", q);
      expect(await lookup(first)).toEqual({ status: "unknown", closed: false });
      expect(await reserve({ ...first, quantityLimit: "1" })).toMatchObject({ status: "rejected" });
      const start = await reserve(first);
      if (fractional) {
        // 3 + 1 units at 35.4 fen would hold 106 + 35 but cost 142 together, over the 141 fen limit.
        expect(start).toMatchObject({ status: "rejected", code: "window_rate_unsupported", closed: false });
        expect(await lookup(first)).toEqual({ status: "unknown", closed: false });
        expect(await a.billingReservation.count({ where: { payerAccountId: payer.id } })).toBe(0);
        return;
      }
      expect(start).toMatchObject({ status: "held", capFen: "105", availableFen: "9895", authorizesExecution: false });
      if (start.status !== "held") throw new Error("missing hold");
      await begin(first, start.holdRef);
      const next = { ...first, requestId: "work:1:unit:1", segment: 1, holdRef: start.holdRef, quantityLimit: "1" };
      allowed.set(next.requestId, next);
      paused = true;
      expect(await renew(next)).toMatchObject({ status: "rejected", closed: false });
      paused = false;
      const race = await Promise.all([renew(next), prepaidWindow(b, authority, "renew", next)]);
      expect(race.map(r => r.status).sort()).toEqual(["held", "recorded"]);
      expect(race.find(r => r.status === "held")).toMatchObject({ capFen: "35", balanceFen: "10000", heldFen: "140",
        dayUsedFen: "140", availableFen: "9860" });
      expect(await renew(next)).toEqual(await lookup(next));
      const totals = async () => {
        const balance = await a.fundsAccountProjection.findUniqueOrThrow({ where: { payerAccountId_account: {
          payerAccountId: payer.id, account: "customer_wallet_available" } } });
        const held = await a.$transaction(tx => journal.heldEnforceFenInTransaction(tx, payer.id));
        return [balance.balanceFen, held, balance.balanceFen - held].map(Number);
      };
      expect(await totals()).toEqual([10000, 140, 9860]);
      const extra = { ...next, requestId: "work:1:unit:1:other" };
      allowed.set(extra.requestId, extra);
      expect(await renew(extra)).toMatchObject({ code: "idempotency_conflict" });
      const blocked = { ...first, requestId: "work:2", operationRef: "work:2", streamRef: "stream:2" };
      allowed.set(blocked.requestId, blocked);
      expect(await reserve(blocked)).toMatchObject({ status: "insufficient", closed: true, reasons: ["daily_cap"] });
      const occupy = { ...blocked, requestId: "work:3", operationRef: "work:3", streamRef: "stream:3",
        capVersion: "cap:2", quantityLimit: "281" };
      allowed.set(occupy.requestId, occupy);
      const lost = new Proxy(a, { get(db, key, receiver) {
        if (key !== "$transaction") return Reflect.get(db, key, receiver);
        return async (...args: Parameters<typeof a.$transaction>) => {
          await db.$transaction(...args);
          throw new Error("lost_commit_acknowledgement");
        };
      } });
      expect(await prepaidWindow(lost, authority, "reserve", occupy)).toEqual({ status: "unknown", closed: false });
      expect(await lookup(occupy)).toMatchObject({ status: "recorded", state: "held", capFen: "9835" });
      const short = { ...next, requestId: "work:1:unit:2", segment: 2 };
      allowed.set(short.requestId, short);
      const refusal = await renew(short);
      expect(refusal).toMatchObject({ status: "insufficient", closed: true, reasons: ["funds"], subject: who, request: short });
      expect(await lookup(short)).toEqual(refusal);
      const both = { ...blocked, requestId: "work:4", operationRef: "work:4", streamRef: "stream:4" };
      allowed.set(both.requestId, both);
      expect(await reserve(both)).toMatchObject({ reasons: ["funds", "daily_cap"] });
      expect(await totals()).toEqual([10000, 9975, 25]);
      expect(await pay()).toMatchObject({ wallet: BigInt(20000), funds: 2 });
      expect(await renew(short)).toEqual(refusal);
      expect(await lookup(first)).toMatchObject({ state: "held", capFen: "105" });
      expect(await totals()).toEqual([20000, 9975, 10025]);
      const original = await lookup(occupy);
      if (original.status !== "recorded") throw new Error("missing original");
      await begin(occupy, original.holdRef);
      const tightened = await changeSpendGrant(a, { actorUserId: personalUser, grantId: grant.id, expectedVersion: active.version,
        action: "set_limits", evidenceRef: "consent:limit", limits: { perChargeLimitFen: BigInt(9850),
          dailyLimitFen: limit, monthlyLimitFen: limit } });
      const found = await lookup(occupy);
      if (found.status !== "recorded") throw new Error("missing original");
      const hard = { ...occupy, segment: 1, holdRef: found.holdRef, quantityLimit: "1", requestId: "work:3:unit:1" };
      allowed.set(hard.requestId, hard);
      expect(await renew(hard)).toMatchObject({ code: "grant_not_active" });
      grantVersion = tightened.version;
      expect(await renew(hard)).toMatchObject({ closed: true, reasons: ["hard_limit"] });
      expect(await totals()).toEqual([20000, 9975, 10025]);
      await expect(a.$executeRaw`UPDATE BillingPrepaidWindow SET refusalMask = 2
        WHERE workspaceId = ${ws} AND requestId = ${short.requestId}`).rejects.toThrow("prepaid_window_immutable");
      policy.mockRestore();
      expect(await renew(next)).toMatchObject({ status: "rejected" });
    }, 30000);

    async function changeBinding(ws: string, payerId: string) {
      const previous = await a.payerScopeBinding.findFirstOrThrow({ where: { activeScopeRef: ws } });
      await revokeBinding(b, { actorUserId: admin, bindingId: previous.id, expectedVersion: previous.version, evidenceRef: "test:unlink" });
      const payer = await a.payerAccount.findUniqueOrThrow({ where: { id: payerId } });
      await bindScope(b, { actorUserId: admin, payerAccountId: payer.id, expectedPayerVersion: payer.version,
        scopeKind: "workspace", scopeRef: ws, evidenceRef: "test:new-binding" });
    }

    it.each(["org", "personal"] as const)("rejects %s links after binding the other identity's payer", async side => {
      const { org, personal } = await fixtures();
      const [source, other] = side === "org" ? [org, personal] : [personal, org];
      const client = await browser(source.ws), token = await issue(source.ws), key = "target-rebind-001";
      expect((await client.submit(token, key)).status).toBe(201);
      await changeBinding(source.ws, other.payerId);
      expect(await client.page(token)).toContain("切换");
      expect(await client.submit(token, key)).toEqual(denied);
      expect(await client.submit(token)).toEqual(denied);
      await expect(issueTopupTargetUrl(a, actor(source.ws))).rejects.toThrow("topup_target_invalid");
      expect([await orders(source.ws), await orders(other.ws)]).toEqual([1, 0]);
    });

    it("rechecks the payer marker even without a binding change", async () => {
      const { org, payerMarkers } = await fixtures();
      const client = await browser(org.ws), token = await issue(org.ws), key = "target-ownership-001";
      expect((await client.submit(token, key)).status).toBe(201);
      payerMarkers.set(org.payerId, true);
      expect(await client.page(token)).toContain("切换");
      expect(await client.submit(token, key)).toEqual(denied);
      expect(await client.submit(token)).toEqual(denied);
      payerMarkers.delete(org.payerId);
      await expect(issueTopupTargetUrl(a, actor(org.ws))).rejects.toThrow("topup_target_invalid");
      expect(await client.submit(token, key)).toEqual(denied);
      expect(await orders(org.ws)).toBe(1);
    });

    it("issues an enterprise balance link in controlled mode and requires it at checkout", async () => {
      const { ws } = await payerWorkspace("shadow");
      const client = await browser(ws);
      const enabled = process.env.HELM_PERSONAL_WALLET_ENABLED, key = process.env.HELM_PERSONAL_WALLET_TARGET_KEY;
      try {
        vi.stubEnv("HELM_PERSONAL_WALLET_ENABLED", "true");
        vi.stubEnv("HELM_PERSONAL_WALLET_TARGET_KEY", randomBytes(32).toString("hex"));
        const summary = await a.$transaction(tx => readMemberBalanceSummaryInTransaction(tx, { workspaceId: ws, userId: admin }));
        expect(summary.canTopUp).toBe(true);
        const token = new URL(summary.topUpUrl!).searchParams.get("target")!;
        expect(token).toMatch(/^v1[.]/);
        expect(await client.page(token)).toContain("充值到");
        expect(await client.submit()).toEqual(denied);
        expect((await client.submit(token)).status).toBe(201);
      } finally {
        vi.stubEnv("HELM_PERSONAL_WALLET_ENABLED", enabled);
        vi.stubEnv("HELM_PERSONAL_WALLET_TARGET_KEY", key);
      }
    });

    it("keeps an authorized shared enterprise payer available", async () => {
      const { org, markers } = await fixtures(), branch = await payerWorkspace("shadow");
      markers.set(branch.ws, false);
      await changeBinding(branch.ws, org.payerId);
      const client = await browser(branch.ws);
      const result = await client.submit(await issue(branch.ws));
      expect(result.status).toBe(201);
      expect(await a.paymentOrder.findUniqueOrThrow({ where: { id: result.body.order.id } }))
        .toMatchObject({ payerAccountId: org.payerId, workspaceId: branch.ws });
    });

    it("distinguishes an organization named like the personal label", async () => {
      const { org, personal } = await fixtures();
      await a.workspace.update({ where: { id: org.ws }, data: { name: "个人版" } });
      const enterprisePage = await (await browser(org.ws)).page(await issue(org.ws));
      const personalPage = await (await browser(personal.ws)).page(await issue(personal.ws));
      expect(personalPage).toContain("充值到：<bdi>个人版</bdi>");
      expect(enterprisePage).toContain("充值到：机构「<bdi>个人版</bdi>」");
    });

    it("rejects both directions for the same owner, and another authorized person in the same workspace", async () => {
      const { org, personal } = await fixtures();
      const enterpriseLink = await issue(org.ws), personalLink = await issue(personal.ws);
      await expect(issue(org.ws, org.member)).rejects.toThrow("payer_binding_forbidden");
      await a.membership.updateMany({ where: { workspaceId: org.ws, userId: org.member }, data: { role: "BILLING_ADMIN" } });
      for (const [client, token] of [
        [await browser(org.ws), personalLink], [await browser(personal.ws), enterpriseLink],
        [await browser(org.ws, org.member), enterpriseLink],
      ] as const) {
        const page = await client.page(token);
        expect(page).toContain("切换");
        expect(page).not.toMatch(/topup-amount|去支付宝付款|充值到|Synthetic topup|个人版/);
        expect(await client.submit(token)).toEqual(denied);
      }
      expect([await orders(org.ws), await orders(personal.ws)]).toEqual([0, 0]);
    });

    it("displays only the verified label, creates for the bound payer and replays only the same request", async () => {
      const { org, personal } = await fixtures();
      for (const [account, label] of [[org, "机构「<bdi>Synthetic topup</bdi>」"], [personal, "<bdi>个人版</bdi>"]] as const) {
        const client = await browser(account.ws), token = await issue(account.ws);
        const page = await client.page(token);
        expect(page).toContain(`充值到：${label}`);
        expect(page).toContain("去支付宝付款");
        expect(page).not.toContain(account.payerId);
        const key = "topup-valid-001";
        const result = await client.submit(token, key, { workspaceId: "ignored", payerAccountId: "ignored", personal: false });
        expect(result).toMatchObject({ status: 201, body: { replayed: false } });
        const row = await a.paymentOrder.findUniqueOrThrow({ where: { id: result.body.order.id } });
        expect(row).toMatchObject({ workspaceId: account.ws, payerAccountId: account.payerId, createdBy: `USER:${admin}` });
        expect(result.body.payUrl).not.toContain(token);
        expect(await client.submit(await issue(account.ws), key))
          .toMatchObject({ status: 200, body: { replayed: true, order: { id: row.id } } });
        expect(await client.submit(token, key, { amountFen: "20000" }))
          .toEqual({ status: 409, body: { error: "topup_idempotency_conflict" } });
        expect(await client.submit(undefined, key)).toEqual(denied);
        expect(await client.page(undefined, row.id)).not.toContain("topup-amount");
        expect(await orders(account.ws)).toBe(1);
        expect(await a.auditLog.count({ where: { targetId: row.id, actionType: "BILLING_TOPUP_ORDER_CREATED" } })).toBe(1);
        expect(await a.fundsTransaction.count({ where: { payerAccountId: account.payerId } })).toBe(0);
      }
    });

    it.each([
      { ageMs: -5_001, accepted: false },
      { ageMs: -5_000, accepted: true },
      { ageMs: 599_999, accepted: true },
      { ageMs: 600_000, accepted: false },
    ])("checks a target aged $ageMs ms on the page, creation and replay", async ({ ageMs, accepted }) => {
      const { org } = await fixtures();
      const client = await browser(org.ws), token = await issue(org.ws), key = "target-clock-001";
      const issuedAt = Number(token.split(".")[1]);
      const clock = vi.spyOn(Date, "now").mockReturnValue(issuedAt + ageMs);
      if (accepted) {
        expect(await client.page(token)).toContain("去支付宝付款");
        expect((await client.submit(token, key)).status).toBe(201);
        expect(await client.submit(token, key)).toMatchObject({ status: 200, body: { replayed: true } });
      } else {
        expect(await client.page(token)).toContain("失效");
        expect(await client.submit(token, key)).toEqual(denied);
        expect(await orders(org.ws)).toBe(0);
        clock.mockReturnValue(issuedAt);
        expect((await client.submit(token, key)).status).toBe(201);
        clock.mockReturnValue(issuedAt + ageMs);
        expect(await client.submit(token, key)).toEqual(denied);
      }
      expect(await orders(org.ws)).toBe(1);
    });

    it("refuses missing, malformed, expired and invalidated credentials without falling back to legacy", async () => {
      const { org, markers, policy } = await fixtures();
      const token = await issue(org.ws), client = await browser(org.ws);
      const tampered = token.slice(0, -1) + (token.endsWith("a") ? "b" : "a");
      for (const target of [undefined, "", [token, token], tampered, token + "."]) {
        expect(await client.page(target)).toContain("切换");
        expect(await client.submit(target)).toEqual(denied);
      }
      for (const target of [null, 1, {}, false]) expect(await client.submit(target)).toEqual(denied);
      const clock = vi.spyOn(Date, "now").mockReturnValue(Number(token.split(".")[1]) + 600_000);
      expect(await client.submit(token)).toEqual(denied);
      expect(await client.page(token)).toContain("失效");
      clock.mockRestore();
      markers.set(org.ws, true);
      expect(await client.submit(token)).toEqual(denied);
      markers.delete(org.ws);
      await expect(issue(org.ws)).rejects.toThrow("topup_target_invalid");
      markers.set(org.ws, false);
      policy.key = randomBytes(32);
      expect(await client.submit(token)).toEqual(denied);
      policy.key = null;
      expect(await client.submit()).toEqual(denied);
      await expect(issue(org.ws)).rejects.toThrow("topup_target_invalid");
      expect(await orders(org.ws)).toBe(0);
    });

    it("rechecks a switched or revoked session and lost authority after the page was opened", async () => {
      const { org, personal } = await fixtures();
      const client = await browser(org.ws), token = await issue(org.ws);
      expect(await client.page(token)).toContain("去支付宝付款");
      // Hold the route's original session snapshot constant, even after the actual browser session moved.
      await b.authSession.update({ where: { id: client.id }, data: { activeWorkspaceId: personal.ws } });
      expect(await client.submit(token)).toEqual(denied);
      await b.authSession.update({ where: { id: client.id }, data: { activeWorkspaceId: org.ws, revokedAt: new Date() } });
      expect(await client.submit(token)).toEqual(denied);
      const fresh = await browser(org.ws);
      await b.membership.updateMany({ where: { workspaceId: org.ws, userId: admin }, data: { role: "MEMBER" } });
      expect(await fresh.submit(token)).toEqual({ status: 403, body: { error: "topup_forbidden" } });
      expect([await orders(org.ws), await orders(personal.ws)]).toEqual([0, 0]);
    });

    it("refuses expired sessions, disabled payers and expired links before returning an existing order", async () => {
      const { org } = await fixtures();
      const token = await issue(org.ws), client = await browser(org.ws), key = "target-retry-001";
      expect((await client.submit(token, key)).status).toBe(201);
      await b.authSession.update({ where: { id: client.id }, data: { expiresAt: new Date(0) } });
      expect(await client.submit(token, key)).toEqual(denied);
      const fresh = await browser(org.ws);
      await b.payerAccount.update({ where: { id: org.payerId }, data: { billingMode: "off" } });
      expect(await fresh.submit(token, key)).toEqual(denied);
      await b.payerAccount.update({ where: { id: org.payerId }, data: { billingMode: "shadow" } });
      vi.spyOn(Date, "now").mockReturnValue(Number(token.split(".")[1]) + 600_000);
      expect(await fresh.submit(token, key)).toEqual(denied);
      expect(await orders(org.ws)).toBe(1);
    });

    it("refuses stale targets before replay and conflicts on a fresh link after a rebind, even to the same payer", async () => {
      const { org, selected, payerMarkers } = await fixtures();
      const client = await browser(org.ws), key = "topup-binding-001";
      const initial = await issue(org.ws);
      expect((await client.submit(initial, key)).status).toBe(201);
      const other = await createPayerAccount(a, { ...actor(org.ws), kind: "enterprise_contract", contractSubjectRef: "another" });
      payerMarkers.set(other.id, false);
      await a.payerAccount.update({ where: { id: other.id }, data: { billingMode: "shadow" } });
      for (const id of [org.payerId, other.id]) {
        const old = await issue(org.ws);
        const binding = await a.payerScopeBinding.findFirstOrThrow({ where: { activeScopeRef: org.ws } });
        await revokeBinding(b, { actorUserId: admin, bindingId: binding.id, expectedVersion: binding.version, evidenceRef: "proof:synthetic" });
        expect(await client.submit(old, key)).toEqual(denied);
        const payer = await a.payerAccount.findUniqueOrThrow({ where: { id } });
        await bindScope(b, { actorUserId: admin, payerAccountId: id, expectedPayerVersion: payer.version,
          scopeKind: "workspace", scopeRef: org.ws, evidenceRef: "new:synthetic" });
        expect(await client.page(old)).toContain("切换");
        expect(await client.submit(old)).toEqual(denied);
        expect(await client.submit(old, key)).toEqual(denied);
        expect(await client.submit(await issue(org.ws), key)).toEqual({ status: 409, body: { error: "topup_idempotency_conflict" } });
        expect(await orders(org.ws)).toBe(1);
      }
      expect((await client.submit(await issue(org.ws))).status).toBe(201);
      selected.mockReturnValue("legacy");
      expect(await client.submit(undefined, key)).toEqual({ status: 409, body: { error: "topup_idempotency_conflict" } });
      expect(await orders(org.ws)).toBe(2);
    });
  });

  it("creates an order from the session workspace and replays the same Idempotency-Key without a second order", async () => {
    const { ws } = await payerWorkspace();
    const first = await create(ws, { provider: "alipay", amountFen: "1230000" }, "replay-key-0001");
    expect(first).toMatchObject({ status: 201, body: { replayed: false, order: { provider: "alipay", state: "created", amountFen: "1230000" } } });
    const row = await a.paymentOrder.findUniqueOrThrow({ where: { id: first.body.order.id } });
    expect(row).toMatchObject({ workspaceId: ws, createdBy: `USER:${admin}`, idempotencyKey: "replay-key-0001", ...refs });
    const pay = new URL(first.body.payUrl);
    expect(JSON.parse(pay.searchParams.get("biz_content")!)).toMatchObject({ out_trade_no: row.providerOrderNo, total_amount: "12300.00" });
    expect(pay.searchParams.get("notify_url")).toBe("https://helm.example.invalid/api/billing/v1/topup-notify/alipay");
    expect(pay.searchParams.get("biz_content")).not.toContain("passback_params");
    const again = await create(ws, { provider: "alipay", amountFen: "1230000" }, "replay-key-0001");
    expect(again).toMatchObject({ status: 200, body: { replayed: true, order: { id: row.id } } });
    expect(await create(ws, { provider: "alipay", amountFen: "1240000" }, "replay-key-0001"))
      .toEqual({ status: 409, body: { error: "topup_idempotency_conflict" } });
    expect(await orders(ws)).toBe(1);
    // The same key from another workspace is a different request.
    const other = await payerWorkspace();
    expect((await create(other.ws, { provider: "alipay", amountFen: "1230000" }, "replay-key-0001")).status).toBe(201);
  });

  it("serializes concurrent requests with one key into one order", async () => {
    const { ws } = await payerWorkspace();
    sessionHolder.session = { user: { id: admin }, workspace: { id: ws } };
    const request = () => createRoute(new Request("https://helm.invalid/x", { method: "POST", body: JSON.stringify({ provider: "alipay",
      amountFen: "50000" }), headers: { "content-type": "application/json", "idempotency-key": "concurrent-key-1" } }));
    const responses = await Promise.all([request(), request(), request(), request()]);
    const bodies = await Promise.all(responses.map(r => r.json() as Promise<{ order: { id: string } }>));
    expect(responses.map(r => r.status).sort()).toEqual([200, 200, 200, 201]);
    expect(new Set(bodies.map(b => b.order.id)).size).toBe(1);
    expect(await orders(ws)).toBe(1);
  });

  it("holds the creation limit under concurrent requests with different keys", async () => {
    const { ws } = await payerWorkspace();
    sessionHolder.session = { user: { id: admin }, workspace: { id: ws } };
    const responses = await Promise.all(Array.from({ length: 7 }, (_, i) => createRoute(new Request("https://helm.invalid/x", {
      method: "POST", body: JSON.stringify({ provider: "alipay", amountFen: "10000" }),
      headers: { "content-type": "application/json", "idempotency-key": `parallel-key-${i}-000` } }))));
    expect(responses.map(r => r.status).sort()).toEqual([201, 201, 201, 201, 201, 429, 429]);
    expect(await orders(ws)).toBe(5);
  });

  it("lets different creators create their first orders concurrently (#546 review P2-1: no gap-lock deadlock)", async () => {
    for (let round = 0; round < 4; round += 1) {
      const spaces = await Promise.all(Array.from({ length: 4 }, () => payerWorkspace()));
      // Two billing admins of one workspace, plus first orders in neighbouring new workspaces, all at once.
      const second = `alitop-second-${run}-${round}`;
      await a.$executeRaw`INSERT INTO User (id,name,email,updatedAt) VALUES (${second},'Synthetic',${`${second}@example.invalid`},NOW(3))`;
      await a.$executeRaw`INSERT INTO Membership (id,workspaceId,userId,role,status,updatedAt) VALUES (${`m2-${spaces[0].ws}`},${spaces[0].ws},${second},'BILLING_ADMIN','ACTIVE',NOW(3))`;
      const calls = [...spaces.map(space => [space.ws, admin]), [spaces[0].ws, second]].map(([ws, user]) =>
        createOrReplayTopupOrder(b, { actorUserId: user, workspaceId: ws, provider: "alipay", amountFen: BigInt(10_000), ...refs,
          idempotencyKey: `first-order-${round}-0` }));
      const results = await Promise.allSettled(calls);
      expect(results.map(r => r.status)).toEqual(["fulfilled", "fulfilled", "fulfilled", "fulfilled", "fulfilled"]);
      expect(await a.paymentOrder.count({ where: { workspaceId: spaces[0].ws } })).toBe(2);
    }
    // T1: one key is scoped to its creator: another billing admin reusing it later gets an order of their own.
    const { ws } = await payerWorkspace();
    const colleague = `alitop-colleague-${run}`;
    await a.$executeRaw`INSERT INTO User (id,name,email,updatedAt) VALUES (${colleague},'Synthetic',${`${colleague}@example.invalid`},NOW(3))`;
    await a.$executeRaw`INSERT INTO Membership (id,workspaceId,userId,role,status,updatedAt) VALUES (${`mc-${ws}`},${ws},${colleague},'BILLING_ADMIN','ACTIVE',NOW(3))`;
    const mine = await create(ws, { provider: "alipay", amountFen: "10000" }, "shared-key-0001");
    const theirs = await create(ws, { provider: "alipay", amountFen: "10000" }, "shared-key-0001", colleague);
    expect([mine.status, theirs.status, theirs.body.replayed]).toEqual([201, 201, false]);
    expect(theirs.body.order.id).not.toBe(mine.body.order.id);
  });

  it("takes workspace, actor and merchant only from the server and the session (R2, R8, R9)", async () => {
    const { ws } = await payerWorkspace();
    const other = await payerWorkspace();
    const created = await create(ws, { provider: "alipay", amountFen: "20000", workspaceId: other.ws, actorUserId: "someone-else",
      payerAccountId: "x", merchantRef: "merchant:forged", appRef: "app:forged" });
    expect(created.status).toBe(201);
    expect(await a.paymentOrder.findUniqueOrThrow({ where: { id: created.body.order.id } }))
      .toMatchObject({ workspaceId: ws, createdBy: `USER:${admin}`, ...refs });
    expect(await orders(other.ws)).toBe(0);
  });

  it("returns a cashier URL only for an open unexpired order, and validates the key shape (R5, T15)", async () => {
    const { ws } = await payerWorkspace();
    const first = await create(ws, { provider: "alipay", amountFen: "30000" }, "cashier-key-0001");
    expect(first.body.payUrl).toEqual(expect.stringContaining("alipay.trade.page.pay"));
    for (const state of ["paid_verified", "closed_unpaid", "unknown"]) {
      await a.$executeRaw`UPDATE PaymentOrder SET state = ${state} WHERE id = ${first.body.order.id}`;
      expect((await create(ws, { provider: "alipay", amountFen: "30000" }, "cashier-key-0001")).body).toMatchObject({ replayed: true, payUrl: null });
    }
    await a.$executeRaw`UPDATE PaymentOrder SET state = 'created', expiresAt = UTC_TIMESTAMP(3) - INTERVAL 1 MINUTE WHERE id = ${first.body.order.id}`;
    expect((await create(ws, { provider: "alipay", amountFen: "30000" }, "cashier-key-0001")).body).toMatchObject({ replayed: true, payUrl: null });
    for (const key of ["short", "has space key", "x".repeat(129), "key/with/slash"]) {
      expect(await create(ws, { provider: "alipay", amountFen: "30000" }, key)).toEqual({ status: 400, body: { error: "topup_input_invalid" } });
    }
  });

  it("counts only unexpired created, pending or unknown orders against the open limit (T9, T10)", async () => {
    const { ws } = await payerWorkspace();
    const input = { actorUserId: admin, workspaceId: ws, provider: "alipay" as const, amountFen: BigInt(10_000), ...refs };
    const later = new Date(Date.now() + 120_000); // outside the minute window, so only the open limit applies
    for (let i = 0; i < 5; i += 1) await createOrReplayTopupOrder(a, { ...input, idempotencyKey: `expiry-key-${i}-000` });
    await a.$executeRaw`UPDATE PaymentOrder SET expiresAt = UTC_TIMESTAMP(3) - INTERVAL 1 MINUTE WHERE workspaceId = ${ws}`;
    expect((await createOrReplayTopupOrder(a, { ...input, now: later })).replayed).toBe(false); // five expired: none counts
    await a.$executeRaw`UPDATE PaymentOrder SET expiresAt = UTC_TIMESTAMP(3) + INTERVAL 1 HOUR, state = 'unknown' WHERE workspaceId = ${ws}`;
    await expect(createOrReplayTopupOrder(a, { ...input, now: later })).rejects.toThrow("topup_rate_limited"); // unknown counts
  });

  it("refuses without a key, a session or the billing role, for another provider, a bad amount or a billing-off payer", async () => {
    const { ws, member } = await payerWorkspace();
    expect(await create(ws, { provider: "alipay", amountFen: "50000" }, null)).toEqual({ status: 400, body: { error: "idempotency_key_required" } });
    expect(await create(ws, { provider: "alipay", amountFen: "50000" }, undefined, member)).toEqual({ status: 403, body: { error: "topup_forbidden" } });
    // Who may top up (owner 11-12, recommendation kept): the organisation's OWNER or BILLING_ADMIN; a general ADMIN may not.
    for (const role of ["BILLING_ADMIN", "ADMIN"]) {
      const user = `alitop-${role.toLowerCase()}-${run}-${seq}`;
      await a.$executeRaw`INSERT INTO User (id,name,email,updatedAt) VALUES (${user},'Synthetic',${`${user}@example.invalid`},NOW(3))`;
      await a.$executeRaw`INSERT INTO Membership (id,workspaceId,userId,role,status,updatedAt) VALUES (${`m-${ws}-${role}`},${ws},${user},${role},'ACTIVE',NOW(3))`;
      expect((await create(ws, { provider: "alipay", amountFen: "50000" }, undefined, user)).status).toBe(role === "ADMIN" ? 403 : 201);
    }
    expect(await create(ws, { provider: "wechat_pay", amountFen: "50000" })).toEqual({ status: 400, body: { error: "topup_provider_unavailable" } });
    for (const amountFen of ["9999", "1.5", 50000, "-1", "10000000010000"]) expect((await create(ws, { provider: "alipay", amountFen })).status).toBe(400);
    // Owner 11-12: whole multiples of 100 yuan only, no business cap.
    for (const amountFen of ["10050", "15000", "123456"]) {
      expect(await create(ws, { provider: "alipay", amountFen })).toEqual({ status: 400, body: { error: "topup_amount_not_multiple" } });
    }
    expect((await create(ws, { provider: "alipay", amountFen: "1000000000" })).status).toBe(201); // 10 000 000 yuan
    expect((await create(ws, { provider: "alipay", amountFen: "50000", payerAccountId: "x", merchantRef: "x" })).status).toBe(201); // ignored
    sessionHolder.session = null;
    expect((await createRoute(new Request("https://helm.invalid/x", { method: "POST", body: "{}", headers: { "idempotency-key": "k-000001" } }))).status).toBe(401);
    const off = await payerWorkspace("off");
    expect(await create(off.ws, { provider: "alipay", amountFen: "50000" })).toEqual({ status: 409, body: { error: "topup_billing_off" } });
    expect(await orders(off.ws)).toBe(0);
  });

  it("limits a creator to 5 creations a minute and 5 open unpaid orders", async () => {
    const { ws } = await payerWorkspace();
    for (let i = 0; i < 5; i += 1) expect((await create(ws, { provider: "alipay", amountFen: "10000" })).status).toBe(201);
    await a.$executeRaw`UPDATE PaymentOrder SET state = 'closed_unpaid' WHERE workspaceId = ${ws}`; // none open: the minute limit alone
    expect(await create(ws, { provider: "alipay", amountFen: "10000" })).toEqual({ status: 429, body: { error: "topup_rate_limited" } });
    const later = await payerWorkspace();
    const input = { actorUserId: admin, workspaceId: later.ws, provider: "alipay" as const, amountFen: BigInt(10_000), ...refs };
    for (let i = 0; i < 5; i += 1) await createOrReplayTopupOrder(a, { ...input, idempotencyKey: `open-key-${i}-0000` });
    // Two minutes on, the minute window is empty but five orders are still open.
    await expect(createOrReplayTopupOrder(a, { ...input, now: new Date(Date.now() + 120_000) })).rejects.toThrow("topup_rate_limited");
    await a.$executeRaw`UPDATE PaymentOrder SET state = 'paid_verified' WHERE workspaceId = ${later.ws} LIMIT 1`;
    expect((await createOrReplayTopupOrder(a, { ...input, now: new Date(Date.now() + 120_000) })).replayed).toBe(false);
  });

  it("answers top-up unavailable and creates nothing while merchant configuration is incomplete", async () => {
    const { ws } = await payerWorkspace();
    const alerts = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubEnv("HELM_BILLING_TOPUP_ALIPAY_SELLER_ID", "");
    try { expect(await create(ws, { provider: "alipay", amountFen: "50000" })).toEqual({ status: 503, body: { error: "topup_unavailable" } }); }
    finally { vi.stubEnv("HELM_BILLING_TOPUP_ALIPAY_SELLER_ID", double.env.HELM_BILLING_TOPUP_ALIPAY_SELLER_ID); alerts.mockRestore(); }
    vi.stubEnv("HELM_BILLING_TOPUP_ALIPAY_ENABLED", "false");
    try { expect(await create(ws, { provider: "alipay", amountFen: "50000" })).toEqual({ status: 404, body: "Not Found" }); }
    finally { vi.stubEnv("HELM_BILLING_TOPUP_ALIPAY_ENABLED", "true"); }
    expect(await orders(ws)).toBe(0);
  });

  const onOrder = async (route: typeof verifyRoute, id: string, user = admin, ws?: string) => {
    if (ws) sessionHolder.session = { user: { id: user }, workspace: { id: ws } };
    vi.stubGlobal("fetch", double.fetch);
    try {
      const response = await route(new Request("https://helm.invalid/x", { method: "POST" }), { params: Promise.resolve({ id }) });
      return { status: response.status, body: await response.json() as Record<string, unknown> & { order?: { state: string } } };
    } finally { vi.stubGlobal("fetch", () => { throw new Error("network_forbidden"); }); }
  };
  const sessionOrder = async () => {
    const { ws, member } = await payerWorkspace();
    const created = await create(ws, { provider: "alipay", amountFen: "80000" });
    const row = await a.paymentOrder.findUniqueOrThrow({ where: { id: created.body.order.id } });
    return { ws, member, row };
  };

  it("reads and refreshes only the session workspace's order, crediting a paid query once", async () => {
    const { ws, member, row } = await sessionOrder();
    expect((await onOrder(orderRoute as typeof verifyRoute, row.id, admin, ws)).body.order).toMatchObject({ id: row.id, state: "created", amountFen: "80000" });
    expect(await onOrder(verifyRoute, row.id, member, ws)).toEqual({ status: 403, body: { error: "topup_forbidden" } });
    sessionHolder.session = null;
    for (const route of [orderRoute as typeof verifyRoute, verifyRoute, closeRoute]) {
      expect(await onOrder(route, row.id)).toEqual({ status: 401, body: { error: "UNAUTHORIZED" } });
    }
    const other = await payerWorkspace();
    expect(await onOrder(verifyRoute, row.id, admin, other.ws)).toEqual({ status: 404, body: { error: "topup_order_unknown" } });
    expect(await onOrder(orderRoute as typeof verifyRoute, row.id, admin, other.ws)).toEqual({ status: 404, body: { error: "topup_order_unknown" } });
    expect(await onOrder(verifyRoute, row.id, admin, ws)).toMatchObject({ status: 200, body: { queried: true, order: { state: "pending" } } });
    expect(await onOrder(verifyRoute, row.id)).toEqual({ status: 429, body: { error: "topup_rate_limited" } }); // within 10 s
    double.trades.set(row.providerOrderNo, { code: "10000", msg: "Success", out_trade_no: row.providerOrderNo,
      trade_no: `2026111222${row.providerOrderNo.slice(4, 22)}`, trade_status: "TRADE_SUCCESS", total_amount: "800.00" });
    await a.$executeRaw`UPDATE PaymentOrder SET lastQueriedAt = UTC_TIMESTAMP(3) - INTERVAL 11 SECOND WHERE id = ${row.id}`;
    expect(await onOrder(verifyRoute, row.id)).toMatchObject({ status: 200, body: { queried: true, queryError: null, order: { state: "paid_verified" } } });
    expect(await onOrder(verifyRoute, row.id)).toMatchObject({ status: 200, body: { queried: false, order: { state: "paid_verified" } } });
    expect(await a.verifiedPayment.count({ where: { paymentOrderId: row.id } })).toBe(1);
  });

  // Prisma stores DATETIME in UTC, so test-side clock edits use UTC_TIMESTAMP (the server's NOW() may be another zone).
  it("never sends another provider's order to Alipay, counts each refresh, and keeps the status read behind the gate", async () => {
    const { ws } = await payerWorkspace();
    sessionHolder.session = { user: { id: admin }, workspace: { id: ws } };
    const wechat = await createTopupOrder(a, { actorUserId: admin, workspaceId: ws, provider: "wechat_pay", amountFen: BigInt(10_000),
      merchantRef: "wechat-mch:synthetic", appRef: "wechat-app:synthetic" });
    const sent = double.requests.length;
    for (const route of [verifyRoute, closeRoute]) {
      expect(await onOrder(route, wechat.id)).toEqual({ status: 409, body: { error: "topup_provider_mismatch" } });
    }
    expect(double.requests.length).toBe(sent); // nothing reached the Alipay gateway
    expect(await a.paymentOrder.findUniqueOrThrow({ where: { id: wechat.id } })).toMatchObject({ queryCount: 0, lastQueriedAt: null });
    // Two refreshes of an Alipay order more than 10 s apart count twice.
    const { row } = await sessionOrder();
    expect((await onOrder(verifyRoute, row.id, admin, row.workspaceId)).body).toMatchObject({ queried: true });
    await a.$executeRaw`UPDATE PaymentOrder SET lastQueriedAt = UTC_TIMESTAMP(3) - INTERVAL 11 SECOND WHERE id = ${row.id}`;
    expect((await onOrder(verifyRoute, row.id)).body).toMatchObject({ queried: true });
    expect(await a.paymentOrder.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ queryCount: 2 });
    vi.stubEnv("HELM_BILLING_TOPUP_ALIPAY_ENABLED", "false");
    try {
      const response = await orderRoute(new Request("https://helm.invalid/x"), { params: Promise.resolve({ id: row.id }) });
      expect([response.status, await response.text()]).toEqual([404, "Not Found"]);
    } finally { vi.stubEnv("HELM_BILLING_TOPUP_ALIPAY_ENABLED", "true"); }
  });

  it("checks the session before the configuration on refresh and close, so unsigned requests log nothing", async () => {
    const alerts = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubEnv("HELM_BILLING_TOPUP_ALIPAY_SELLER_ID", "");
    try {
      sessionHolder.session = null;
      for (const route of [verifyRoute, closeRoute]) expect((await onOrder(route, "any-order")).status).toBe(401);
      expect(alerts).not.toHaveBeenCalled();
    } finally { vi.stubEnv("HELM_BILLING_TOPUP_ALIPAY_SELLER_ID", double.env.HELM_BILLING_TOPUP_ALIPAY_SELLER_ID); alerts.mockRestore(); }
  });

  it("caps refreshes at 30 an hour per order and stops querying orders older than 72 hours", async () => {
    const { ws, row } = await sessionOrder();
    sessionHolder.session = { user: { id: admin }, workspace: { id: ws } };
    await a.$executeRaw`UPDATE PaymentOrder SET queryCount = 30, queryWindowStartedAt = UTC_TIMESTAMP(3) - INTERVAL 30 MINUTE,
      lastQueriedAt = UTC_TIMESTAMP(3) - INTERVAL 1 MINUTE WHERE id = ${row.id}`;
    expect((await onOrder(verifyRoute, row.id)).status).toBe(429);
    await a.$executeRaw`UPDATE PaymentOrder SET queryWindowStartedAt = UTC_TIMESTAMP(3) - INTERVAL 61 MINUTE WHERE id = ${row.id}`;
    expect((await onOrder(verifyRoute, row.id)).body).toMatchObject({ queried: true });
    expect(await a.paymentOrder.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ queryCount: 1 });
    await a.$executeRaw`UPDATE PaymentOrder SET createdAt = UTC_TIMESTAMP(3) - INTERVAL 73 HOUR, lastQueriedAt = NULL WHERE id = ${row.id}`;
    expect((await onOrder(verifyRoute, row.id)).body).toMatchObject({ queried: false });
  });

  it("closes a waiting order only through Alipay's confirmation and refuses to close a credited one", async () => {
    const { ws, row } = await sessionOrder();
    sessionHolder.session = { user: { id: admin }, workspace: { id: ws } };
    expect(await onOrder(closeRoute, row.id)).toMatchObject({ status: 200, body: { close: "not_created", order: { state: "pending" } } });
    double.trades.set(row.providerOrderNo, { code: "10000", msg: "Success", out_trade_no: row.providerOrderNo,
      trade_no: `2026111233${row.providerOrderNo.slice(4, 22)}`, trade_status: "WAIT_BUYER_PAY", total_amount: "800.00" });
    await a.$executeRaw`UPDATE PaymentOrder SET lastQueriedAt = NULL WHERE id = ${row.id}`;
    expect(await onOrder(closeRoute, row.id)).toMatchObject({ status: 200, body: { close: "closed", order: { state: "closed_unpaid" } } });
    expect(await onOrder(closeRoute, row.id)).toEqual({ status: 409, body: { error: "topup_order_not_closable" } });
    expect(await effects({ ...row, payerId: row.payerAccountId })).toMatchObject({ payments: 0, wallet: BigInt(0) });
  });

  it("is a plain 404 with the gate off and reads nothing", async () => {
    const o = await order(650);
    vi.stubEnv("HELM_BILLING_TOPUP_ALIPAY_ENABLED", "false");
    try { expect(await notify(double.notify(trade(o)))).toEqual([404, "Not Found"]); }
    finally { vi.stubEnv("HELM_BILLING_TOPUP_ALIPAY_ENABLED", "true"); }
    expect(await effects(o)).toEqual(untouched);
  });
});
