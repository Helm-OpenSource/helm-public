import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { PrismaClient } from "@prisma/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { personalSignup, type PersonalSignupHost } from "@/lib/auth/personal-signup";
import { passwordLoginAction } from "@/features/auth/actions";
import { GET, POST } from "@/app/api/billing/v1/personal-wallet/route";
import TopupPage from "@/app/(workspace)/billing/topup/page";
import { POST as create, GET as recover } from "@/app/api/billing/v1/topup-orders/route";
import { GET as status } from "@/app/api/billing/v1/topup-orders/[id]/route";
import { POST as notify } from "@/app/api/billing/v1/topup-notify/alipay/route";
import { alipayDouble } from "../topup/alipay-gateway-fixture";
import { draftPlatformOperation, reviewPlatformOperation, type PlatformOperationRequest } from "../platform/platform-operations";
import { createPayerAccount } from "../payer/payer-accounts";
import { activateOwnerSpend, stopOwnerSpend, openOwnerWallet, readOwnerWallet, readOwnerWalletForService } from "./owner-wallet";
import { prepaidWindow, resolvePrepaidWindow, readPrepaidWindow, type WindowOrder,
  type ResolutionAuthority, type WindowAuthority, type WindowResolution } from "./index";

// Transport only. The password action creates the cookie and database session. No supplied actor or session record.
const jar = vi.hoisted(() => new Map<string, string>());
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: (name: string) => jar.has(name) ? { value: jar.get(name) } : undefined,
    set: (name: string, value: string) => jar.set(name, value), delete: (name: string) => jar.delete(name) }),
}));

async function signIn() {
  jar.clear();
  const phone = "+861" + randomInt(1000000000, 9999999999);
  const password = randomUUID() + "X1";
  let code = "";
  const declaration = { version: "test", text: "Synthetic enrollment" };
  const host: PersonalSignupHost = {
    statement: () => declaration, deliver: async (_, token) => { code = token; },
    enrollment: statement => ({
      verifyDeclaration: async () => statement === declaration ? "declaration:synthetic" : null,
      bind: async (tx, owner) => (await tx.workspace.findUnique({ where: { id: owner.workspaceId } }))?.personalOwnerUserId === owner.userId,
    }),
  };
  const sent = await personalSignup(host, { action: "send", phone });
  if (sent.state !== "sent") throw new Error(sent.state);
  expect(await personalSignup(host, { action: "open", phone, password, accepted: true,
    challenge: sent.challenge, code })).toEqual({ state: "opened" });
  expect(await passwordLoginAction({ identifier: phone, password })).toMatchObject({ ok: true });
  const key = jar.get("helm-auth-session");
  if (!key) throw new Error("missing_cookie");
  return key;
}

async function assertIsolated() {
  const url = process.env.BILLING_MYSQL_DATABASE_URL;
  if (!url || url !== process.env.DATABASE_URL) throw new Error("isolated_database_required");
  const target = new URL(url);
  if (target.protocol !== "mysql:" || target.searchParams.getAll("socket").length > 1) throw new Error("invalid_target");
  const socket = target.searchParams.get("socket");
  if (socket === null) {
    if (process.env.GITHUB_ACTIONS !== "true" || !/^[a-f0-9]{12,64}$/.test(process.env.BILLING_MYSQL_CI_CONTAINER ?? "") ||
        target.hostname !== "127.0.0.1" || target.port !== "3306" || target.pathname !== "/helm_caio_p1d_ci") {
      throw new Error("invalid_ci_target");
    }
    return;
  }
  if (!/^\/private\/tmp\/helm-billing-mysql\.[a-zA-Z0-9]+\/db\.sock$/.test(socket) ||
      !lstatSync(socket).isSocket() || statSync(socket).uid !== process.getuid?.() ||
      realpathSync(socket) !== socket || statSync(dirname(socket)).uid !== process.getuid?.() || (statSync(dirname(socket)).mode & 0o077) !== 0) throw new Error("invalid_socket");
  const [row] = await db.$queryRaw<{ offline: bigint; dir: string }[]>`SELECT @@skip_networking AS offline, @@datadir AS dir`;
  if (Number(row.offline) !== 1 || realpathSync(row.dir) !== dirname(socket) + "/data") throw new Error("invalid_server");
}

// Reuse the disposable reserved-workspace finance roster from the isolated billing suite.
async function approve(request: PlatformOperationRequest) {
  const actor = async (role: "maker" | "checker") => (await db.platformFinanceGrant.findFirstOrThrow({
    where: { state: "active", role, evidenceRef: "roster:synthetic", userId: { startsWith: "pp-" } },
  })).userId;
  const common = { request, evidenceRef: "review:" + randomUUID(), confirmEnforce: true };
  await draftPlatformOperation(db, { ...common, actorUserId: await actor("maker") });
  return (await reviewPlatformOperation(db, { ...common, actorUserId: await actor("checker"),
    decision: "approve", reviewEvidenceRef: "review:synthetic" })).operation.resultRef!;
}

it.runIf(process.env.OWNER_WALLET_MYSQL === "1")("authenticates the owner, credits signed funds once and reconciles a metered window", async () => {
  await assertIsolated();
  const payment = alipayDouble();
  const origin = payment.env.APP_URL;
  const post = (data: object) => new Request(origin, { method: "POST", headers: {
    origin, "content-type": "application/json", "idempotency-key": randomUUID() }, body: JSON.stringify(data) });
  const list = () => GET(new Request(origin));
  const lookup = (key: string, suffix = "") => recover(new Request(origin + suffix, { headers: { "idempotency-key": key } }));
  const pageFor = async (params: Record<string, string>) => renderToStaticMarkup(await TopupPage({ searchParams: Promise.resolve(params) }));
  try {
    for (const [name, value] of Object.entries(payment.env)) vi.stubEnv(name, value);
    vi.stubEnv("HELM_PERSONAL_WALLET_ENABLED", "false");
    expect((await list()).status).toBe(404);
    expect((await lookup(randomUUID())).status).toBe(404);
    vi.stubEnv("HELM_PERSONAL_WALLET_ENABLED", "true");
    vi.stubEnv("HELM_PERSONAL_WALLET_TARGET_KEY", randomBytes(32).toString("hex"));
    vi.stubEnv("HELM_FINANCIAL_ACTIONS_ENABLED", "true");
    vi.stubEnv("HELM_BILLING_TOPUP_ALIPAY_ENABLED", "true");
    expect((await list()).status).toBe(401);
    expect((await lookup(randomUUID())).status).toBe(401);
    const session = await signIn();
    const crossSite = post({ action: "open" });
    crossSite.headers.set("origin", "https://other.invalid");
    expect((await POST(crossSite)).status).toBe(403);
    expect((await GET(new Request(origin + "?userId=other"))).status).toBe(400);
    expect((await POST(post({ action: "open", payer: "other" }))).status).toBe(400);
    expect(await (await POST(post({ action: "open" }))).json()).toEqual({ opened: true, billingMode: "off" });
    const { subject } = await openOwnerWallet(db, session);
    const { userId, workspaceId, payerAccountId } = subject;
    await expect(createPayerAccount(db, { workspaceId, actorUserId: userId, kind: "consumer",
      contractSubjectRef: userId })).rejects.toThrow("payer_binding_forbidden");
    await approve({ kind: "billing_mode", workspaceId, fromMode: "off", toMode: "shadow" });
    const link = await (await POST(post({ action: "topup" }))).json();
    const target = new URL(link.url).searchParams.get("target")!;
    vi.stubEnv("HELM_PERSONAL_WALLET_RETURN_PATH", "//other.invalid");
    expect(await pageFor({ target })).not.toContain("返回个人钱包");
    vi.stubEnv("HELM_PERSONAL_WALLET_RETURN_PATH", "/my/wallet");
    const native = await TopupPage({ searchParams: Promise.resolve({ target, returnUrl: "//other.invalid" }) });
    const page = renderToStaticMarkup(native);
    expect(page).toContain("个人版");
    expect(page).toContain('href="/my/wallet"');
    expect(page).not.toContain("other.invalid");
    const attempt: string = native.props.children.props.personalKey;
    expect(attempt).toMatch(/^[a-f0-9]{64}$/);
    expect((await lookup(attempt)).status).toBe(404);
    expect((await lookup("bad")).status).toBe(400);
    expect((await lookup(attempt, "?actor=other")).status).toBe(400);
    const body = { provider: "alipay", amountFen: "10000", target };
    expect((await create(post({ ...body, payerAccountId }))).status).toBe(400);
    const request = post(body);
    request.headers.set("idempotency-key", attempt);
    const created = await create(request);
    expect(created.status).toBe(201);
    const { order, payUrl } = await created.json();
    const recovered = await lookup(attempt);
    expect(recovered.headers.get("cache-control")).toBe("no-store");
    expect(await recovered.json()).toEqual({ order: { ...order, createdAt: expect.any(String) } });
    expect((await lookup(attempt.toUpperCase())).status).toBe(404);
    expect(await pageFor({ order: order.id, returnUrl: "//other.invalid" })).toContain('href="/my/wallet"');
    const cashier = JSON.parse(new URL(payUrl).searchParams.get("biz_content")!);
    const form = payment.notify({ out_trade_no: cashier.out_trade_no, total_amount: cashier.total_amount,
      trade_no: "synthetic" + randomBytes(12).toString("hex"), trade_status: "TRADE_SUCCESS" });
    for (let i = 0; i < 2; i++) {
      const response = await notify(new Request(origin, { method: "POST", body: form,
        headers: { "content-type": "application/x-www-form-urlencoded" } }));
      expect(await response.text()).toBe("success");
    }
    const query = () => status(new Request(origin), { params: Promise.resolve({ id: order.id }) });
    expect(await (await lookup(attempt)).json()).toMatchObject({ order: { id: order.id, state: "paid_verified" } });
    expect(await db.paymentOrder.count({ where: { payerAccountId } })).toBe(1);
    expect(await (await query()).json()).toMatchObject({ order: { state: "paid_verified" } });
    expect(await (await list()).json()).toMatchObject({ balanceFen: "10000", availableFen: "10000",
      items: [{ operationRef: order.id, status: "credited", amountFen: "10000" }] });
    expect(await db.fundsTransaction.count({ where: { payerAccountId, kind: "topup" } })).toBe(1);
    await expect(activateOwnerSpend(db, session, async () => null)).rejects.toThrow("wallet_forbidden");
    const productCode = "unit-" + randomUUID();
    const meter = { billingEventRef: "synthetic:duration", meterUnit: "minute" };
    const validFrom = new Date(Date.now() - 60000), validUntil = new Date(Date.now() + 86400000);
    const priceVersionId = await approve({ kind: "price_publish", productCode, version: 1, ...meter,
      priceLabel: "approved_billing_price", approvalRef: "approved:synthetic", acceptanceRef: "test:accepted",
      unitPriceFenNumerator: "35", unitPriceDenominator: "1", effectiveFrom: validFrom.toISOString(), effectiveUntil: validUntil.toISOString() });
    const price = await db.billingPriceVersion.findUniqueOrThrow({ where: { id: priceVersionId } });
    const limit = BigInt(20000);
    const consent = { operationKey: "consent:synthetic", evidenceRef: "consent:confirmed",
      priceVersionId, priceContentHash: price.contentHash, validFrom, validUntil,
      limits: { perChargeLimitFen: limit, dailyLimitFen: limit, monthlyLimitFen: limit } };
    await expect(activateOwnerSpend(db, session, async () => ({ ...consent, priceContentHash: "wrong" })))
      .rejects.toThrow("price_version_mismatch");
    const authorize = () => activateOwnerSpend(db, session, async (_, who) => who.userId === userId ? consent : null);
    const [active, replay, balance, issued] = await Promise.all([
      authorize(), authorize(), readOwnerWallet(db, session), POST(post({ action: "topup" })),
    ]);
    expect(issued.status).toBe(200);
    expect(active).toEqual(replay);
    expect(balance.availableFen).toBe("10000");
    const { grantId, grantVersion } = active;
    await expect(activateOwnerSpend(db, session, async () => ({ ...consent, operationKey: "consent:overlap" })))
      .rejects.toThrow("wallet_forbidden");
    await approve({ kind: "billing_mode", workspaceId, fromMode: "shadow", toMode: "enforce" });
    const risk = { version: "policy:1", validFrom, validUntil, accountDayFen: limit, accountMonthFen: limit, platformDayFen: limit };
    const root = (operationRef: string): WindowOrder => ({ ...meter, operationRef, requestId: operationRef,
      streamRef: "stream:" + operationRef, segment: 0, holdRef: null, startedBy: "test:request", caseRef: "case:1",
      planVersion: "plan:1", capVersion: "cap:1", triggerKind: "scheduled", quantityLimit: "3" });
    const original = root("use:one");
    const common = { subject, grantVersion, risk, actionLimitFen: limit, dailyCapFen: limit };
    const windows: WindowAuthority = {
      authorize: async () => subject,
      verify: async (_, who, request) => who.userId !== userId ? null : ({ ...common, request, productCode, grantId,
        priceVersionId, priceThrough: new Date(Date.now() + 60000), dispatch: "new", active: true,
        phase: request.segment ? "in_progress" : "starting", unreservedUsage: "none",
        ...(request.segment ? timing : {}) }),
    };
    const resolution: ResolutionAuthority = {
      identify: async () => ({ subject, access: "owner", actorUserId: userId }),
      verify: async (_, command, previousKey) => ({ ...common, command, previousKey, meter: "minute",
        confirmedShortfall: false, final: command.outcome.kind !== "start" }),
    };
    const held = await prepaidWindow(db, windows, "reserve", original);
    expect(held).toMatchObject({ status: "held", capFen: "105" });
    if (held.status !== "held") throw new Error("no_hold");
    const base = { original, holdRef: held.holdRef };
    // Inspect only the lock modes. Never log statements, parameters or session data.
    const inspected = new PrismaClient({ datasources: { db: { url: process.env.BILLING_MYSQL_DATABASE_URL } },
      log: [{ emit: "event", level: "query" }] });
    const locks = new Set<string>();
    inspected.$on("query", ({ query }) => {
      const lock = query.match(/FROM (BillingPrepaidWindow|BillingReservation)\b[\s\S]*FOR (SHARE|UPDATE)\s*$/);
      if (lock) locks.add(lock[1] + ":" + lock[2]);
    });
    const start = await (async () => {
      try {
        const result = await resolvePrepaidWindow(inspected, resolution, "start", { ...base, actionKey: "start:one",
          evidenceRef: "dispatch:one", outcome: { kind: "start" } });
        expect(locks).toEqual(new Set(["BillingPrepaidWindow:SHARE", "BillingReservation:UPDATE"]));
        locks.clear();
        expect(await readOwnerWallet(inspected, session)).toMatchObject({ heldFen: "105" });
        expect(locks).toEqual(new Set(["BillingPrepaidWindow:SHARE", "BillingReservation:SHARE"]));
        return result;
      } finally { await inspected.$disconnect(); }
    })();
    if (start.status !== "recorded" || start.state !== "started") throw new Error("no_start");
    const startedAt = new Date(start.recordedAt), pricedAt = startedAt;
    const timing = { startedAt, pricedAt };
    const next = { ...original, holdRef: held.holdRef, segment: 1, requestId: "renew:one", quantityLimit: "1" };
    expect(await prepaidWindow(db, windows, "renew", next)).toMatchObject({ status: "held", capFen: "35" });
    expect(await readOwnerWallet(db, session)).toMatchObject({ balanceFen: "10000", heldFen: "140", availableFen: "9860" });
    const settle: WindowResolution = { ...base, actionKey: "settle:one", evidenceRef: "meter:one",
      outcome: { kind: "settle", startedAt, pricedAt, quantityUsed: "4", totalMillis: "181000" } };
    expect(await resolvePrepaidWindow(db, resolution, "lookup", settle)).toMatchObject({ status: "unknown" });
    expect(await resolvePrepaidWindow(db, resolution, "settle", settle)).toMatchObject({ state: "settled", personalFen: "140" });
    expect(await resolvePrepaidWindow(db, resolution, "lookup", settle)).toMatchObject({ state: "settled", personalFen: "140" });
    expect(await readPrepaidWindow(db, resolution, base)).toMatchObject({ state: "settled", heldFen: "0",
      totalMillis: "181000", quantityUsed: "4", personalFen: "140", attempts: [
        { segment: 0, requestId: original.requestId, capFen: "105" }, { segment: 1, requestId: next.requestId, capFen: "35" },
      ] });
    expect(await db.billingCharge.count({ where: { payerAccountId } })).toBe(1);
    expect(await db.fundsTransaction.count({ where: { payerAccountId, kind: "charge" } })).toBe(1);
    const other = root("use:missed");
    const missed = await prepaidWindow(db, windows, "reserve", other);
    if (missed.status !== "held") throw new Error("no_hold");
    expect(await prepaidWindow(db, windows, "reserve", { ...root("use:large"), quantityLimit: "300" }))
      .toMatchObject({ closed: true, reasons: ["funds"] });
    const stop = { grantId, expectedVersion: grantVersion, action: "pause" as const, evidenceRef: "consent:stop" };
    expect(await stopOwnerSpend(db, session, stop)).toMatchObject({ state: "paused" });
    expect(await prepaidWindow(db, windows, "reserve", root("use:paused"))).toMatchObject({ status: "rejected" });
    // Isolated fault fixture only: there is no suspension UI. Never change grants or money in setup.
    const payer = { id: payerAccountId };
    await db.payerAccount.update({ where: payer, data: { status: "suspended" } });
    try {
      expect(await stopOwnerSpend(db, session, { ...stop, action: "revoke", expectedVersion: grantVersion + 1 }))
        .toMatchObject({ state: "revoked" });
    } finally {
      await db.payerAccount.update({ where: payer, data: { status: "active" } });
    }
    expect(await prepaidWindow(db, windows, "reserve", root("use:revoked"))).toMatchObject({ status: "rejected" });
    expect(await resolvePrepaidWindow(db, resolution, "release", { original: other, holdRef: missed.holdRef,
      actionKey: "release:missed", evidenceRef: "terminal:missed", outcome: { kind: "release", reason: "not_connected" } }))
      .toMatchObject({ state: "released", releasedFen: "105" });
    const page1 = await readOwnerWallet(db, session, { limit: 2 });
    expect(page1).toMatchObject({ balanceFen: "9860", heldFen: "0", availableFen: "9860" });
    expect(await readOwnerWalletForService(db, async () => ({ userId, workspaceId }), { limit: 2 }))
      .toMatchObject({ items: page1.items, availableFen: page1.availableFen });
    expect(page1.items).toContainEqual(expect.objectContaining({ operationRef: original.operationRef, status: "settled",
      quantity: "4", unitPriceFen: "35", totalMillis: "181000", amountFen: "140" }));
    expect(page1.items).toContainEqual(expect.objectContaining({ status: "released", releasedFen: "105", amountFen: "0" }));
    expect(JSON.stringify(page1)).not.toMatch(/companyFen|payerAccountId|grantId|exposure|userId/);
    expect((await readOwnerWallet(db, session, { cursor: page1.nextCursor! })).items).toHaveLength(1);
    await expect(readOwnerWalletForService(db, async () => null)).rejects.toThrow("wallet_forbidden");
    const second = await signIn();
    await openOwnerWallet(db, second);
    await expect(stopOwnerSpend(db, second, stop)).rejects.toThrow("wallet_forbidden");
    expect((await create(post(body))).status).toBe(403);
    expect((await lookup(attempt)).status).toBe(404);
    expect(await pageFor({ order: order.id })).not.toContain("返回个人钱包");
    expect(await pageFor({ target })).not.toContain("去支付宝付款");
    expect((await query()).status).toBe(404);
    await expect(readOwnerWallet(db, second, { cursor: page1.nextCursor! })).rejects.toThrow("wallet_cursor_invalid");
    expect(await readOwnerWallet(db, second)).toMatchObject({ balanceFen: "0", items: [] });
  } finally { vi.unstubAllEnvs(); jar.clear(); }
}, 30000);
