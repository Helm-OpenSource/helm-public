import { MembershipStatus, PrismaClient, WorkspaceRole } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Call counters around the real session, billing reads, classifier and audit writer.
vi.mock("@/lib/auth/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/session")>();
  return { ...actual, getCurrentWorkspaceSessionOrNull: vi.fn(actual.getCurrentWorkspaceSessionOrNull) };
});
vi.mock("@/lib/billing/wallet/wallet", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/billing/wallet/wallet")>();
  return { ...actual, getWalletInTransaction: vi.fn(actual.getWalletInTransaction) };
});
vi.mock("@/lib/billing/topup/topup-orders", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/billing/topup/topup-orders")>();
  return { ...actual, readTopupOrderForSession: vi.fn(actual.readTopupOrderForSession),
    readTopupOrderSnapshot: vi.fn(actual.readTopupOrderSnapshot) };
});
vi.mock("@/lib/billing/payer/payer-accounts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/billing/payer/payer-accounts")>();
  return { ...actual, readBillingAuthority: vi.fn(actual.readBillingAuthority) };
});
vi.mock("@/lib/ai-device/business-action-device", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai-device/business-action-device")>();
  return { ...actual, classifyBusinessActionAccessToken: vi.fn(actual.classifyBusinessActionAccessToken) };
});
vi.mock("@/lib/audit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/audit")>();
  return { ...actual, writeAuditLog: vi.fn(actual.writeAuditLog) };
});

import { GET as orderRoute } from "@/app/api/billing/v1/topup-orders/[id]/route";
import { POST as closeRoute } from "@/app/api/billing/v1/topup-orders/[id]/close/route";
import { POST as verifyRoute } from "@/app/api/billing/v1/topup-orders/[id]/verify/route";
import { POST as createRoute } from "@/app/api/billing/v1/topup-orders/route";
import { GET as walletRoute } from "@/app/api/billing/v1/wallet/route";
import { writeAuditLog } from "@/lib/audit";
import { getCurrentWorkspaceSessionOrNull } from "@/lib/auth/session";
import { postFundsTransactionInTransaction } from "@/lib/billing/funds/funds-journal";
import { bindScope, createPayerAccount, readBillingAuthority } from "@/lib/billing/payer/payer-accounts";
import { createOrReplayTopupOrder, readTopupOrderForSession, readTopupOrderSnapshot } from "@/lib/billing/topup/topup-orders";
import { getWalletInTransaction } from "@/lib/billing/wallet/wallet";
import { db } from "@/lib/db";
import { revokeMemberAgentConnection } from "@/lib/member-mcp/connection-service";
import { classifyBusinessActionAccessToken } from "./business-action-device";
import {
  addBusinessMember, businessRequest, claimBusinessAccessToken, createBusinessWorkspace, databaseNow, enableBusinessActionChannel,
} from "./business-action.mysql-test-fixtures";
import { describeOperatorReadRoutes } from "./business-action-read-routes.mysql-test-harness";

const walletKey = "billing/v1/wallet:GET";
const orderKey = "billing/v1/topup-orders/[id]:GET";
const walletRead = "money.wallet.query";
const orderRead = "money.topup-order.query";
const site = "https://site.example.test";
type Seeded = { orderId: string };
const amounts = { alpha: { wallet: [10_000, 2_345], order: 20_000 }, beta: { wallet: [60_000, 7_890], order: 30_000 } } as const;
const walletTotal = (marker: keyof typeof amounts) => String(amounts[marker].wallet.reduce((sum, value) => sum + value, 0));
const settler = { type: "SYSTEM" as const, ref: "fixture-settler" };

// A workspace paid for by its own shadow-mode payer: two wallet top-ups posted, one top-up order waiting.
async function seedBilling(workspaceId: string, marker: keyof typeof amounts, suffix: string): Promise<Seeded> {
  const owner = await db.user.create({ data: { name: `Billing owner ${marker}`, email: `billing-reads-owner-${marker}-${suffix}@example.test` } });
  await db.membership.create({ data: { workspaceId, userId: owner.id, role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE } });
  const account = await createPayerAccount(db, { actorUserId: owner.id, workspaceId, kind: "enterprise_contract",
    contractSubjectRef: `subject-${marker}` });
  await db.$executeRaw`UPDATE PayerAccount SET billingMode = 'shadow' WHERE id = ${account.id}`;
  for (const [index, fen] of amounts[marker].wallet.entries()) {
    await db.$transaction((tx) => postFundsTransactionInTransaction(tx, { payerAccountId: account.id, kind: "topup",
      operationKey: `topup:${account.id}:${index}`, actor: settler, evidenceRef: "verified-payment:fixture",
      entries: [{ account: "topup_clearing", direction: "debit", amountFen: BigInt(fen) },
        { account: "customer_wallet_available", direction: "credit", amountFen: BigInt(fen) }] }));
  }
  await bindScope(db, { actorUserId: owner.id, payerAccountId: account.id, expectedPayerVersion: 1, scopeKind: "workspace",
    scopeRef: workspaceId, evidenceRef: "consent:fixture" });
  const { order } = await createOrReplayTopupOrder(db, { actorUserId: owner.id, workspaceId, provider: "alipay",
    amountFen: BigInt(amounts[marker].order), merchantRef: "merchant-fixture", appRef: "app-fixture" });
  return { orderId: order.id };
}

const orderGet = (request: Request, seeded: Seeded) => orderRoute(request, { params: Promise.resolve({ id: seeded.orderId }) });

describeOperatorReadRoutes<Seeded>("operator terminal on the wallet and top-up order read routes", {
  website: { getCurrentWorkspaceSessionOrNull: vi.mocked(getCurrentWorkspaceSessionOrNull) },
  readerRole: WorkspaceRole.BILLING_ADMIN,
  seed: seedBilling,
  routes: [
    { key: walletKey, capability: walletRead, path: () => "/api/billing/v1/wallet", get: (request) => walletRoute(request),
      reached: vi.mocked(getWalletInTransaction), shows: (marker) => `"availableFen":"${walletTotal(marker)}"`,
      terminal: (website) => ({ success: true, data: website }) },
    { key: orderKey, capability: orderRead, path: (seeded) => `/api/billing/v1/topup-orders/${seeded.orderId}`, get: orderGet,
      reached: vi.mocked(readTopupOrderForSession), terminalReached: vi.mocked(readTopupOrderSnapshot),
      shows: (marker) => `"amountFen":"${amounts[marker].order}"`,
      terminal: (website) => ({ success: true, data: website }), missing: { orderId: "fixture-order-missing" } },
  ],
});

const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
(databaseUrl ? describe.sequential : describe.skip)("operator terminal billing reads: limits and refusals", () => {
  const suffix = `${process.pid.toString(36)}-${Date.now().toString(36)}`;
  const email = (label: string) => `billing-limits-${label}-${suffix}@example.test`;
  let home: string;
  let otherWorkspace: string;
  let other: Seeded;
  let seeded: Seeded;
  let reader: Awaited<ReturnType<typeof addBusinessMember>>;
  let approver: Awaited<ReturnType<typeof addBusinessMember>>;
  let token: { accessToken: string; connectionId: string };
  const audit = vi.mocked(writeAuditLog);
  const classify = vi.mocked(classifyBusinessActionAccessToken);

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== databaseUrl) throw new Error("Use the isolated fixture database.");
    enableBusinessActionChannel([walletKey, orderKey]);
    const now = await databaseNow();
    home = await createBusinessWorkspace(`billing-limits-home-${suffix}`, [walletRead, orderRead]);
    otherWorkspace = await createBusinessWorkspace(`billing-limits-other-${suffix}`, [walletRead, orderRead]);
    seeded = await seedBilling(home, "alpha", suffix);
    other = await seedBilling(otherWorkspace, "beta", suffix);
    reader = await addBusinessMember(home, email("reader"), WorkspaceRole.BILLING_ADMIN, now);
    approver = await addBusinessMember(home, email("approver"), WorkspaceRole.ADMIN, now);
    token = await claimBusinessAccessToken(reader, approver, [walletRead, orderRead], now);
  });
  beforeEach(() => {
    audit.mockClear();
    classify.mockClear();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.$disconnect();
  });

  const wallet = (query = "", headers: Record<string, string> = {}, credential: string | null = token.accessToken) =>
    walletRoute(businessRequest(`${site}/api/billing/v1/wallet${query}`, credential, headers));
  const order = (id: string, query = "", credential: string | null = token.accessToken) =>
    orderRoute(businessRequest(`${site}/api/billing/v1/topup-orders/${encodeURIComponent(id)}${query}`, credential),
      { params: Promise.resolve({ id }) });
  const outward = async (response: Response) => [response.status, response.headers.get("cache-control"), await response.text()];
  const reads = () => db.auditLog.count({ where: { workspaceId: home, targetId: token.connectionId, actionType: "BUSINESS_ACTION_READ_SUCCEEDED" } });
  const refusals = () => db.auditLog.findMany({ where: { workspaceId: home, targetId: token.connectionId,
    actionType: "BUSINESS_ACTION_CALL_REFUSED" }, select: { payload: true } });
  const invalidQuery = [400, "no-store", JSON.stringify({ error: { code: "invalid_query" } })];
  const notAllowed = [403, "no-store", JSON.stringify({ error: { code: "route_not_allowed" } })];
  const notFound = [404, "no-store", ""];
  // The website path for the reader, with the reader's own records.
  async function asWebsite<T>(call: () => Promise<T>) {
    const membership = await db.membership.findUniqueOrThrow({ where: { id: reader.membershipId },
      include: { user: true, workspace: true } });
    vi.mocked(getCurrentWorkspaceSessionOrNull).mockResolvedValue({ authSessionId: `fixture-${suffix}`, user: membership.user,
      membership, workspace: membership.workspace, accessState: "ACTIVE" } as never);
    try {
      return await call();
    } finally {
      vi.mocked(getCurrentWorkspaceSessionOrNull).mockReset();
    }
  }

  it("pages the wallet by cursor and limit, and refuses any other or repeated parameter without reading", async () => {
    const first = await wallet("?limit=1");
    const page = (await first.json()) as { data: { transactions: Array<{ id: string; walletDeltaFen: string }>; nextCursor: string | null;
      availableFen: string; headroomFen: string } };
    expect([first.status, first.headers.get("cache-control")]).toEqual([200, "no-store"]);
    expect(page.data.availableFen).toBe(walletTotal("alpha"));
    expect(page.data.transactions).toHaveLength(1);
    expect(page.data.nextCursor).toBe(page.data.transactions[0]?.id);
    const second = await (await wallet(`?cursor=${page.data.nextCursor}&limit=1`)).json() as typeof page;
    expect(second.data.nextCursor).toBeNull();
    // Both top-ups, once each, as decimal fen strings.
    expect([...page.data.transactions, ...second.data.transactions].map((row) => row.walletDeltaFen).sort())
      .toEqual(amounts.alpha.wallet.map(String).sort());
    expect(await reads()).toBe(2);

    // Another payer's transaction reads as an unknown cursor.
    const [foreign] = await db.$queryRaw<Array<{ id: string }>>`SELECT t.id FROM FundsTransaction t
      JOIN PayerScopeBinding b ON b.payerAccountId = t.payerAccountId WHERE b.activeScopeRef = ${otherWorkspace} LIMIT 1`;
    const foreignCursor = foreign?.id ?? "";
    expect(foreignCursor).not.toBe("");
    vi.mocked(getWalletInTransaction).mockClear();
    for (const query of ["?page=1", "?limit=1&limit=2", "?cursor=a&cursor=b", "?limit=", "?limit=0", "?limit=01", "?limit=1e2"]) {
      expect(await outward(await wallet(query)), query).toEqual(invalidQuery);
    }
    expect(getWalletInTransaction).not.toHaveBeenCalled();
    for (const query of ["?limit=101", "?cursor=", "?cursor=fixture-cursor-unknown", `?cursor=${foreignCursor}`]) {
      expect(await outward(await wallet(query)), query).toEqual(invalidQuery);
    }
    expect(await reads()).toBe(2);
  });

  it("answers a missing, foreign or malformed order the same bodiless 404, refuses any query string, and leaves the order untouched", async () => {
    const before = await db.paymentOrder.findUniqueOrThrow({ where: { id: seeded.orderId } });
    const own = await order(seeded.orderId);
    expect(await own.json()).toEqual({ success: true, data: { order: {
      id: seeded.orderId, provider: "alipay", state: "created", amountFen: String(amounts.alpha.order),
      expiresAt: before.expiresAt.toISOString(), createdAt: before.createdAt.toISOString() } } });
    expect(await db.paymentOrder.findUniqueOrThrow({ where: { id: seeded.orderId } })).toEqual(before);
    const readsBefore = await reads();
    for (const id of [other.orderId, "fixture-order-missing", "bad id!", "../wallet", "x".repeat(200)]) {
      expect(await outward(await order(id)), id).toEqual(notFound);
    }
    for (const query of ["?x=1", "?id=" + other.orderId, "?&"]) {
      expect(await outward(await order(seeded.orderId, query)), query).toEqual(invalidQuery);
    }
    expect(await reads()).toBe(readsBefore);
    expect(await refusals()).toEqual([]);
  });

  // A terminal may poll. Its order read takes no row lock, so it neither waits for nor holds the rows that payment
  // notifications, verify and close lock; the website read keeps its locking read.
  it("reads the order without waiting for rows another transaction holds, while the website read still waits", async () => {
    const holder = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    let release = () => {};
    const released = new Promise<void>((resolve) => { release = resolve; });
    let markLocked = () => {};
    const locked = new Promise<void>((resolve) => { markLocked = resolve; });
    const holding = holder.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM PaymentOrder WHERE id = ${seeded.orderId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM Membership WHERE id = ${reader.membershipId} FOR UPDATE`;
      markLocked();
      await released;
    }, { maxWait: 5000, timeout: 60_000 });
    const within = <T>(promise: Promise<T>, ms: number) =>
      Promise.race([promise, new Promise<"waiting">((resolve) => setTimeout(() => resolve("waiting"), ms))]);
    let website: Promise<Response> | null = null;
    try {
      await locked;
      const terminal = await within(order(seeded.orderId), 3000);
      expect(terminal, "the terminal read waited for a row lock").not.toBe("waiting");
      expect((terminal as Response).status).toBe(200);
      website = asWebsite(() => order(seeded.orderId, "", null));
      expect(await within(website, 1500)).toBe("waiting");
    } finally {
      release();
      await holding;
      await holder.$disconnect();
    }
    expect((await website!).status).toBe(200);
  });

  it("holds no lock on the order or the member while its read transaction is open", async () => {
    const actual = await vi.importActual<typeof import("@/lib/billing/payer/payer-accounts")>("@/lib/billing/payer/payer-accounts");
    let markEntered = () => {};
    const entered = new Promise<void>((resolve) => { markEntered = resolve; });
    let open = () => {};
    const gate = new Promise<void>((resolve) => { open = resolve; });
    // Pauses the terminal's transaction after both of its reads.
    vi.mocked(readBillingAuthority).mockImplementationOnce(async (...args) => {
      await actual.readBillingAuthority(...args);
      markEntered();
      await gate;
    });
    const holder = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    const reading = order(seeded.orderId);
    try {
      const reached = await Promise.race([entered.then(() => true), new Promise<false>((resolve) => setTimeout(() => resolve(false), 3000))]);
      expect(reached, "the terminal read did not reach the unlocked authority read").toBe(true);
      const lockedRows = await holder.$transaction(async (tx) => [
        await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM PaymentOrder WHERE id = ${seeded.orderId} FOR UPDATE NOWAIT`,
        await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM Membership WHERE id = ${reader.membershipId} FOR UPDATE NOWAIT`,
      ], { maxWait: 5000, timeout: 5000 });
      expect(lockedRows.map((rows) => rows.map((row) => row.id))).toEqual([[seeded.orderId], [reader.membershipId]]);
    } finally {
      open();
      await holder.$disconnect();
    }
    expect((await reading).status).toBe(200);
  });

  it("keeps the gate-closed 404 for both callers", async () => {
    vi.stubEnv("HELM_BILLING_TOPUP_ALIPAY_ENABLED", "false");
    try {
      vi.mocked(readTopupOrderForSession).mockClear();
      vi.mocked(readTopupOrderSnapshot).mockClear();
      expect(await outward(await order(seeded.orderId))).toEqual(notFound);
      const browser = await asWebsite(() => order(seeded.orderId, "", null));
      expect([browser.status, await browser.text()]).toEqual([404, "Not Found"]);
      expect(readTopupOrderForSession).not.toHaveBeenCalled();
      expect(readTopupOrderSnapshot).not.toHaveBeenCalled();
    } finally {
      vi.stubEnv("HELM_BILLING_TOPUP_ALIPAY_ENABLED", "true");
    }
  });

  it("refuses an Origin header, and a key the deployment does not list, before classifying", async () => {
    expect(await outward(await wallet("", { origin: site }))).toEqual(notAllowed);
    vi.stubEnv("HELM_BUSINESS_ACTION_ROUTES", walletKey);
    try {
      expect(await outward(await order(seeded.orderId))).toEqual(notFound);
      expect((await wallet()).status).toBe(200);
    } finally {
      vi.stubEnv("HELM_BUSINESS_ACTION_ROUTES", [walletKey, orderKey].join(","));
    }
    expect(classify).toHaveBeenCalledTimes(1);
  });

  it("returns no data when the read cannot be recorded", async () => {
    const before = await reads();
    audit.mockRejectedValueOnce(new Error("fixture audit failure"));
    const refused = await wallet();
    expect(await outward(refused)).toEqual([503, "no-store", JSON.stringify({ error: { code: "temporarily_unavailable" } })]);
    audit.mockRejectedValueOnce(new Error("fixture audit failure"));
    expect(await outward(await order(seeded.orderId))).toEqual(
      [503, "no-store", JSON.stringify({ error: { code: "temporarily_unavailable" } })]);
    expect(await reads()).toBe(before);
  });

  it("follows the member's billing role on every call, as the website does, and stops at once when the access is revoked", async () => {
    const refusedBefore = (await refusals()).length;
    await db.membership.update({ where: { id: reader.membershipId }, data: { role: WorkspaceRole.ADMIN } });
    try {
      expect(await outward(await wallet())).toEqual(notAllowed);
      expect(await outward(await order(seeded.orderId))).toEqual(notAllowed);
      // A refused role still cannot tell a foreign order from its own.
      expect(await outward(await order(other.orderId))).toEqual(notAllowed);
      const rows = (await refusals()).slice(refusedBefore).map((row) => JSON.parse(row.payload ?? "null"));
      expect(rows).toEqual([
        { route: walletKey, capability: walletRead, code: "role_refused" },
        { route: orderKey, capability: orderRead, code: "role_refused" },
        { route: orderKey, capability: orderRead, code: "role_refused" },
      ]);
      // The website answers the same member with its own refusals, unchanged.
      const website = await asWebsite(async () => [await wallet("", {}, null), await order(seeded.orderId, "", null)]);
      expect(await Promise.all(website.map(async (response) => [response.status, await response.text()]))).toEqual([
        [403, JSON.stringify({ error: "wallet_forbidden" })], [403, JSON.stringify({ error: "topup_forbidden" })],
      ]);
      await db.membership.update({ where: { id: reader.membershipId }, data: { role: WorkspaceRole.OWNER } });
      expect((await wallet()).status).toBe(200);
    } finally {
      await db.membership.update({ where: { id: reader.membershipId }, data: { role: WorkspaceRole.BILLING_ADMIN } });
    }
    expect((await order(seeded.orderId)).status).toBe(200);
    await revokeMemberAgentConnection({ workspaceId: home, connectionId: token.connectionId, actor: reader.actor, now: await databaseNow() });
    const signIn = [401, "no-store", JSON.stringify({ error: { code: "sign_in_required" } })];
    expect(await outward(await wallet())).toEqual(signIn);
    expect(await outward(await order(seeded.orderId))).toEqual(signIn);
  });

  it("keeps the terminal credential out of the top-up write routes", async () => {
    const fresh = await claimBusinessAccessToken(reader, approver, [walletRead, orderRead], await databaseNow());
    const params = { params: Promise.resolve({ id: seeded.orderId }) };
    const calls: Array<[string, (credential: string | null) => Promise<Response>]> = [
      ["verify", (credential) => verifyRoute(businessRequest(`${site}/api/billing/v1/topup-orders/${seeded.orderId}/verify`, credential), params)],
      ["close", (credential) => closeRoute(businessRequest(`${site}/api/billing/v1/topup-orders/${seeded.orderId}/close`, credential), params)],
      ["create", (credential) => createRoute(new Request(`${site}/api/billing/v1/topup-orders`, { method: "POST",
        headers: { ...(credential ? { authorization: `Bearer ${credential}` } : {}), "idempotency-key": "fixture-key" },
        body: JSON.stringify({ provider: "alipay", amountFen: "10000" }) }))],
    ];
    const auditsBefore = await db.auditLog.count({ where: { workspaceId: home } });
    const before = await db.paymentOrder.findMany({ where: { workspaceId: home } });
    for (const [name, call] of calls) {
      // With no website session, as an operator terminal has none.
      vi.mocked(getCurrentWorkspaceSessionOrNull).mockResolvedValue(null);
      try {
        const terminal = await call(fresh.accessToken);
        const anonymous = await call(null);
        expect([terminal.status, await terminal.text()], name).toEqual([anonymous.status, await anonymous.text()]);
        expect(terminal.status, name).not.toBe(200);
      } finally {
        vi.mocked(getCurrentWorkspaceSessionOrNull).mockReset();
      }
    }
    expect(classify).not.toHaveBeenCalled();
    expect(await db.auditLog.count({ where: { workspaceId: home } })).toBe(auditsBefore);
    expect(await db.paymentOrder.findMany({ where: { workspaceId: home } })).toEqual(before);
  });
});
