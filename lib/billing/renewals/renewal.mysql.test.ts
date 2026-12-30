import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { grantPlatformFinanceRole, revokePlatformFinanceRole } from "../bank-receipts/bank-receipts";
import { changeSpendGrant, createSpendGrant } from "../grants/price-grants";
import { draftPlatformOperation, reviewPlatformOperation, type PlatformOperationRequest } from "../platform/platform-operations";
import { markUnknown, quote, release, reserve, resolveUnknown, settle } from "../reservations/reservations";
import { revokeBinding } from "../payer/payer-accounts";
import { balanceStatus } from "../balance/balance-status";
import { changeCreditFacility, proposeCreditFacility } from "../credit/credit-facilities";
import { postFundsTransactionInTransaction } from "../funds/funds-journal";
import { admitPrepaid, markPrepaidUnknown, settlePrepaid, type PrepaidAuthority } from "../prepaid";
import { manageRollout } from "./rollout";
import { runRenewalCommand } from "./command";
import { digest, renewalList } from "./renewal";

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
      !["/helm_caio_p1d_ci", "/helm_billing_rollback_ci"].includes(parsed.pathname)) throw new Error("ephemeral_ci_target_invalid");
  return null;
}

describe.skipIf(!url)("platform grant renewal on isolated MySQL", () => {
  if (!url) { it.skip("requires an explicit synthetic target", () => {}); return; }
  const prefix = "renew-" + randomUUID().slice(0, 12);
  const [admin, maker, checker, dual, owner] = ["admin", "maker", "checker", "dual", "owner"].map(role => prefix + role);
  const evidenceRef = "ruling:" + prefix;
  const service = { type: "SYSTEM", ref: "synthetic-meter" } as const;
  const meter = { billingEventRef: "event:parsed", meterUnit: "document" };
  const productCode = "synthetic." + prefix;
  const start = "2033-05-01T00:00:00.000Z", cut = "2033-05-15T04:00:00.000Z";
  const end = "2033-06-10T04:00:00.000Z", next = "2033-07-01T00:00:00.000Z";
  const db = new PrismaClient({ datasources: { db: { url } } });
  const clocks = new Map<string, PrismaClient>();
  async function at(time: string, lane = 0) {
    const key = time + "/" + lane;
    if (clocks.has(key)) return clocks.get(key)!;
    const client = new PrismaClient({ datasources: { db: { url: url + (url!.includes("?") ? "&" : "?") + "connection_limit=1" } } });
    clocks.set(key, client);
    await client.$executeRawUnsafe("SET timestamp = " + (Date.parse(time) / 1000).toFixed(3));
    return client;
  }
  const previous = (time: string) => new Date(Date.parse(time) - 1).toISOString();
  async function platform(request: PlatformOperationRequest, ruling = evidenceRef) {
    await draftPlatformOperation(db, { request, evidenceRef: ruling, actorUserId: maker });
    return (await reviewPlatformOperation(db, { request, evidenceRef: ruling, actorUserId: checker,
      reviewEvidenceRef: "review:synthetic", decision: "approve" })).operation.resultRef!;
  }
  const readers = ["quote/a", "reserve/a", "balance/a", "platform/a"];
  let generation: string | null = null;
  async function enableReaders() {
    generation = (await manageRollout(db, ["begin", readers])).generation;
    for (const reader of readers) await manageRollout(db, ["confirm", generation, reader]);
  }
  const prices: { priceVersionId: string; priceContentHash: string }[] = [];
  beforeAll(async () => {
    const datadir = assertIsolatedTarget(url);
    if (datadir) {
      const [server] = await db.$queryRaw<Array<{ offline: bigint; directory: string }>>`SELECT @@skip_networking AS offline, @@datadir AS directory`;
      if (Number(server.offline) !== 1 || realpathSync(server.directory) !== realpathSync(datadir)) throw new Error("synthetic_server_identity_invalid");
    }
    await enableReaders();
    const existing = await db.workspace.findUnique({ where: { systemKey: "helm_reserved_primary" } });
    const reserved = existing?.id ?? prefix + "reserved";
    if (!existing) await db.$executeRaw`INSERT INTO Workspace (id,name,slug,workspaceClass,systemKey,updatedAt)
      VALUES (${reserved},'Synthetic reserved',${reserved},'HELM_RESERVED','helm_reserved_primary',NOW(3))`;
    for (const user of [admin, maker, checker, dual, owner]) {
      await db.$executeRaw`INSERT INTO User (id,name,email,updatedAt) VALUES (${user},'Synthetic',${user + "@example.invalid"},NOW(3))`;
      if (user !== owner) await db.$executeRaw`INSERT INTO Membership (id,workspaceId,userId,role,status,updatedAt)
        VALUES (${"m-" + user},${reserved},${user},${user === admin ? "OWNER" : "MEMBER"},'ACTIVE',NOW(3))`;
    }
    for (const [userId, role] of [[maker, "maker"], [checker, "checker"], [dual, "maker"], [dual, "checker"]] as const) {
      await grantPlatformFinanceRole(db, { actorUserId: admin, userId, role, evidenceRef });
    }
    for (const [i, effectiveFrom] of [start, cut, end].entries()) {
      const priceVersionId = await platform({ kind: "price_publish", ...meter, productCode, version: i + 1, effectiveFrom,
        effectiveUntil: [cut, end, next][i], priceLabel: "approved_billing_price", acceptanceRef: "accept:synthetic",
        approvalRef: "approval:synthetic", unitPriceFenNumerator: String(i + 1), unitPriceDenominator: "1" });
      const price = await db.billingPriceVersion.findUniqueOrThrow({ where: { id: priceVersionId } });
      prices.push({ priceVersionId, priceContentHash: price.contentHash });
    }
  }, 30000);
  afterAll(async () => {
    try { if (generation) await manageRollout(db, ["close", generation]); }
    finally { await Promise.all([db, ...clocks.values()].map(c => c.$disconnect())); }
  });

  let count = 0;
  async function setup(until = cut, dailyLimitFen = "10000") {
    const workspaceId = prefix + ++count;
    await db.$executeRaw`INSERT INTO Workspace (id,name,slug,updatedAt) VALUES (${workspaceId},'Synthetic payer',${workspaceId},NOW(3))`;
    await db.$executeRaw`INSERT INTO Membership (id,workspaceId,userId,role,status,updatedAt)
      VALUES (${"m-" + workspaceId},${workspaceId},${owner},'OWNER','ACTIVE',NOW(3))`;
    const payerAccountId = await platform({ kind: "payer_onboard", workspaceId, contractSubjectRef: "synthetic" });
    await platform({ kind: "billing_mode", workspaceId, fromMode: "off", toMode: "shadow" });
    const first = { kind: "spend_grant", workspaceId, productCode, priceVersion: 1, validFrom: start, validUntil: until,
      perChargeLimitFen: dailyLimitFen, dailyLimitFen, monthlyLimitFen: "10000" } as const;
    const previousGrantId = await platform(first);
    const grant = await db.spendGrant.findUniqueOrThrow({ where: { id: previousGrantId } });
    const payer = await db.payerAccount.findUniqueOrThrow({ where: { id: payerAccountId } });
    const binding = await db.payerScopeBinding.findFirstOrThrow({ where: { payerAccountId } });
    const request = { kind: "spend_grant_renewal", workspaceId, payerAccountId, expectedPayerVersion: payer.version,
      bindingId: binding.id, expectedBindingVersion: binding.version, previousGrantId, expectedGrantVersion: grant.version,
      ...meter, productCode, ...prices[1], validFrom: cut, validUntil: end } as const;
    const subjectScope = { kind: "workspace", workspaceId } as const;
    const ask = async (time: string) => quote(await at(time), service, { ...meter, subjectScope, quantity: "1" });
    const hold = (key: string, units: number, grantId = previousGrantId, price = prices[0]) => ({
      subjectScope, ...meter, payerRef: payerAccountId, grantId, priceVersionId: price.priceVersionId,
      quantity: String(units), operationRef: "op:" + key, idempotencyKey: "reserve:" + key });
    return { request, ask, hold, first };
  }

  it("refuses ambiguous direct admission, even with an explicit grant id", async () => {
    const { request, hold, ask } = await setup();
    const { grant } = await createSpendGrant(db, { actorUserId: owner, payerAccountId: request.payerAccountId,
      priceVersionId: prices[0].priceVersionId, operationKey: "extra", evidenceRef, validFrom: new Date(start), validUntil: new Date(cut),
      limits: { perChargeLimitFen: BigInt(1), dailyLimitFen: BigInt(1), monthlyLimitFen: BigInt(1) } });
    await changeSpendGrant(db, { actorUserId: owner, grantId: grant.id, action: "activate", expectedVersion: 1, evidenceRef });
    expect(await ask(start)).toEqual({ ok: false, code: "grant_not_active" });
    expect(await reserve(await at(start), service, hold("ambiguous", 1))).toEqual({ ok: false, code: "grant_not_active" });
  });

  type Fixture = Awaited<ReturnType<typeof setup>>;
  const draft = ["--command=renewal-draft", "--actor-user-id=" + maker];
  const review = ["--command=renewal-review", "--actor-user-id=" + checker, "--decision=approve", "--review-evidence-ref=review:synthetic"];
  const check = ["--command=renewal-check", "--actor-user-id=" + checker];
  const verifyHold = (r: Fixture["request"], key: string) => ["--command=reservation-check", "--actor-user-id=" + maker,
    "--workspace-id=" + r.workspaceId, "--payer-account-id=" + r.payerAccountId, "--operation-ref=op:" + key];
  const list = (request: object, ruling = evidenceRef) => Buffer.from(JSON.stringify({ entries: [request], evidenceRef: ruling }));
  const confirm = (plan: { listSha: string; planSha: string }) => ["--apply", "--list-sha=" + plan.listSha, "--plan-sha=" + plan.planSha];
  const run = (args: string[], bytes: Buffer, client = db) =>
    runRenewalCommand(client, [...args, "--list-file=synthetic.json"], () => bytes);
  const prepare = async (args: string[], bytes: Buffer, client = db) => {
    const plan = await run(args, bytes, client);
    expect(plan).toMatchObject({ ok: true, applied: false });
    if (!("planSha" in plan) || !plan.planSha) throw new Error("missing plan");
    return () => run([...args, ...confirm(plan)], bytes, client);
  };
  const apply = async (args: string[], bytes: Buffer, client = db) => {
    const result = await (await prepare(args, bytes, client))();
    expect(result).toMatchObject({ ok: true, applied: true });
    if (!("results" in result) || !result.results) throw new Error("missing receipts");
    return result.results[0];
  };
  async function renew(request: object) {
    await apply(draft, list(request));
    const row = await apply(review, list(request));
    if (!row.ok || !("successor" in row) || !row.successor) throw new Error("missing successor");
    return row.successor;
  }
  const refused = (code: string) => ({ ok: false, plan: [{ ok: false, code }] });
  const noGrant = { ok: false, code: "grant_not_active" };
  const over = { ok: false, code: "limit_exceeded" };

  it("refuses an incomplete inventory, duplicates, stale generations and unregistered readers", async () => {
    await expect(manageRollout(db, ["begin", readers.slice(1)])).rejects.toMatchObject({ name: "ZodError" });
    await expect(manageRollout(db, ["begin", [...readers, readers[0]]])).rejects.toMatchObject({ name: "ZodError" });
    await expect(manageRollout(db, ["begin", readers])).rejects.toMatchObject({ code: "P2002" });
    await expect(manageRollout(db, ["confirm", randomUUID(), readers[0]])).rejects.toThrow("rollout_changed");
    await expect(manageRollout(db, ["close", randomUUID()])).rejects.toThrow("rollout_changed");
    await expect(manageRollout(db, ["confirm", generation, "reserve/b"])).rejects.toThrow("reader_not_registered");
    const ready = { generation, ready: true, missing: [] };
    expect(await manageRollout(db, ["confirm", generation, readers[0]])).toEqual(ready);
    expect(await manageRollout(db, ["status"])).toEqual(ready);
  });

  it("blocks a fresh approval without reader receipts but still permits rejection", async () => {
    const { request } = await setup();
    const bytes = list(request);
    await apply(draft, bytes);
    const other = list((await setup()).request);
    await apply(draft, other);
    const stale = await prepare(review, other);
    await manageRollout(db, ["close", generation]);
    generation = null;
    try {
      expect(await run(review, bytes)).toMatchObject(refused("renewal_readers_not_ready"));
      expect(await run(check, bytes)).toMatchObject({ ok: true, results: [{ state: "drafted" }] });
      await apply(review.map(arg => arg.replace("approve", "reject")), bytes);
    } finally { await enableReaders(); }
    expect(await stale()).toMatchObject({ ok: false, code: "plan_sha_mismatch" });
    expect(await run(check, other)).toMatchObject({ ok: true, results: [{ state: "drafted" }] });
  });

  it("switches exactly once at the intersection boundary, preserving the original grant and first-issue refusal", async () => {
    const { request, ask, hold, first } = await setup(end);
    const before = await db.spendGrant.findUniqueOrThrow({ where: { id: request.previousGrantId } });
    const successor = await renew(request);
    expect(successor).toMatchObject({ ...prices[1], priceVersion: 2, validFrom: new Date(cut), validUntil: new Date(end) });
    expect(await db.spendGrant.findUnique({ where: { id: request.previousGrantId } })).toEqual(before);
    expect(await ask(previous(cut))).toMatchObject({ ok: true, grantId: request.previousGrantId, priceVersionId: prices[0].priceVersionId });
    expect(await ask(cut)).toMatchObject({ ok: true, grantId: successor.grantId, priceVersionId: request.priceVersionId });
    expect(await ask(end)).toEqual(noGrant);
    expect(await reserve(await at(previous(cut)), service, hold("early", 1, successor.grantId, prices[1]))).toEqual(noGrant);
    expect(await reserve(await at(cut), service, hold("late", 1))).toEqual(noGrant);
    await expect(platform({ ...first, priceVersion: 2, validFrom: cut, validUntil: end })).rejects.toThrow("grant_active_exists");
    const op = await db.platformBillingOperation.findFirstOrThrow({ where: { resultRef: successor.grantId } });
    expect(await db.auditLog.count({ where: { targetId: op.id } })).toBe(4);
    await expect(db.platformBillingOperation.update({ where: { id: op.id }, data: { resultRef: before.id } })).rejects.toThrow();
  });

  it("uses the actual platform CLI to preflight, apply, replay and inspect independent receipts and an unknown hold", async () => {
    const a = await setup(), b = await setup(), c = await setup();
    const held = await reserve(await at(start), service, a.hold("timeout", 9));
    if (!held.ok) throw new Error(held.code);
    await markUnknown(db, service, { reservationId: held.reservationId, operationRef: "op:timeout",
      evidenceRef: "evidence:timeout", idempotencyKey: "mark:timeout" });
    const dir = mkdtempSync(join(tmpdir(), "renewal-cli-"));
    const file = join(dir, "list.json");
    const cli = (args: string[], status = 0) => {
      const result = spawnSync("npm", ["run", "--silent", "billing:platform-ops", "--", ...args],
        { env: { ...process.env, DATABASE_URL: url }, encoding: "utf8" });
      expect(result.status, result.stderr + result.stdout).toBe(status);
      return JSON.parse(result.stdout);
    };
    try {
      writeFileSync(file, JSON.stringify({ evidenceRef, entries: [a.request, { ...c.request, expectedGrantVersion: 99 }, b.request] }));
      const command = (args: string[]) => [...args, "--list-file=" + file];
      const plan = cli(command(draft), 1);
      expect(plan.plan).toMatchObject([{ ok: true, priceVersion: 2, lineageHash: expect.stringMatching(/^[a-f0-9]{64}$/) },
        { code: "grant_version_conflict" }, { ok: true }]);
      expect(cli(command([...draft, ...confirm(plan)]), 1).results).toMatchObject([{ state: "drafted" }, { ok: false }, { state: "drafted" }]);
      writeFileSync(file, JSON.stringify({ evidenceRef, entries: [a.request, b.request] }));
      const preflight = cli(command(review));
      const applied = cli(command([...review, ...confirm(preflight)]));
      expect(applied.results).toMatchObject([a, b].map(f => ({ workspaceId: f.request.workspaceId, state: "applied",
        previousGrantId: f.request.previousGrantId, successor: { priceVersion: 2, validFrom: cut, validUntil: end } })));
      expect(applied.results[0].successor.grantId).not.toBe(applied.results[1].successor.grantId);
      expect(applied.results[0].budget).toMatchObject({ budgetGrantId: a.request.previousGrantId,
        lineageHash: plan.plan[0].lineageHash, monthlyLimitFen: "10000" });
      expect(cli(command(check)).results[0].successor).toEqual(applied.results[0].successor);
      expect(cli(command([...review, ...confirm(cli(command(review)))])).results[0].replayed).toBe(true);
      expect(cli(command(["--command=renewal-draft", "--actor-user-id=" + owner]), 1).plan[0].code).toBe("platform_operation_forbidden");
      const original = cli(verifyHold(a.request, "timeout"));
      expect(original.reservation).toMatchObject({ reservationId: held.reservationId, state: "unknown", grantId: a.request.previousGrantId,
        grantVersion: a.request.expectedGrantVersion, ...prices[0], capFen: "9", billingMode: "shadow" });
      expect(cli([...verifyHold(a.request, "timeout"), "--apply"], 2).code).toBe("usage");
      expect(await db.billingCharge.count({ where: { payerAccountId: a.request.payerAccountId } })).toBe(0);
    } finally { rmSync(dir, { recursive: true }); }
  });

  async function admit(client: PrismaClient, input: ReturnType<Fixture["hold"]>) {
    const result = await reserve(client, service, input);
    if (!result.ok) throw new Error(result.code);
    return { reservationId: result.reservationId, operationRef: input.operationRef, evidenceRef: "verified:synthetic",
      idempotencyKey: "resolve:" + input.operationRef };
  }

  it("carries 40 settled and 30 unknown across a price change without refreshing a 100 fen cap", async () => {
    const { request, hold } = await setup(cut, "100");
    const old = await at(previous(cut)), current = await at(cut);
    const paid = await admit(old, hold("first-paid", 40));
    expect(await settle(old, service, { ...paid, quantityUsed: "40" })).toMatchObject({ ok: true, chargeFen: "40" });
    const pending = await admit(old, hold("first-unknown", 30));
    expect(await markUnknown(old, service, pending)).toMatchObject({ ok: true });
    expect(await reserve(old, service, hold("first-over", 35))).toEqual(over);
    const successor = await renew(request);
    expect(await reserve(current, service, hold("second-over", 18, successor.grantId, prices[1]))).toEqual(over);
    expect(await reserve(current, service, hold("second-exact", 15, successor.grantId, prices[1]))).toMatchObject({ ok: true, capFen: "30" });
    expect(await runRenewalCommand(current, verifyHold(request, "first-unknown"), () => Buffer.alloc(0)))
      .toMatchObject({ ok: true, reservation: { ...prices[0], state: "unknown" } });
  });

  it("includes 8000 settled + 1950 unknown against the same monthly 10000, releases once and rechecks 80", async () => {
    const { request, hold } = await setup();
    const old = await at(start), now = await at(cut);
    const paid = await admit(old, hold("paid", 8000));
    expect(await settle(old, service, { ...paid, quantityUsed: "8000" })).toMatchObject({ ok: true, chargeFen: "8000" });
    const input = hold("unknown", 1950);
    const pending = await admit(old, input);
    expect(await markUnknown(old, service, { ...pending, idempotencyKey: "unknown:pending" })).toMatchObject({ ok: true });
    const successor = await renew(request);
    expect(await db.budgetBucket.count({ where: { grantId: successor.grantId } })).toBe(0);
    const attempt = hold("new", 40, successor.grantId, prices[1]);
    expect(await reserve(now, service, attempt)).toEqual(over);
    expect(await reserve(now, service, input)).toMatchObject({ ok: true, state: "unknown", reservationId: pending.reservationId });
    expect(await reserve(now, service, { ...input, quantity: "1951" })).toEqual({ ok: false, code: "idempotency_conflict" });
    expect(await reserve(now, service, { ...attempt, operationRef: input.operationRef })).toEqual({ ok: false, code: "idempotency_conflict" });
    expect(await release(now, service, { ...pending, reasonCode: "failed" })).toEqual({ ok: false, code: "reservation_state_conflict" });
    const query = (args: string[]) => runRenewalCommand(now, args, () => Buffer.alloc(0));
    const args = verifyHold(request, "unknown");
    expect(await query(args)).toMatchObject({ ok: true, reservation: { ...prices[0], state: "unknown", dayKey: "2033-05-01" } });
    for (const bad of [[...args, "--reservation-id=" + paid.reservationId], args.map(a => a.startsWith("--workspace-id=") ? a + "x" : a),
      args.map(a => a.startsWith("--operation-ref=") ? a.toUpperCase().replace("--OPERATION-REF=", "--operation-ref=") : a)]) {
      expect(await query(bad)).toMatchObject({ ok: false, code: "reservation_unavailable" });
    }
    expect(await query(args.map(a => a.startsWith("--actor-user-id=") ? "--actor-user-id=" + owner : a)))
      .toMatchObject({ ok: false, code: "platform_operation_forbidden" });
    expect(await reserve(now, service, attempt)).toEqual(over);
    for (let i = 0; i < 2; i++) {
      expect(await resolveUnknown(now, service, { ...pending, outcome: "released" })).toEqual({ ok: true, state: "released" });
    }
    expect(await reserve(now, service, attempt)).toMatchObject({ ok: true, capFen: "80" });
    const month = await db.budgetBucket.findMany({ where: { payerAccountId: request.payerAccountId, periodKind: "month" } });
    expect(month).toHaveLength(2);
    expect(month).toEqual(expect.arrayContaining([
      expect.objectContaining({ grantId: request.previousGrantId, settledFen: BigInt(8000), reservedFen: BigInt(0) }),
      expect.objectContaining({ grantId: successor.grantId, settledFen: BigInt(0), reservedFen: BigInt(80) }),
    ]));
    expect(await db.fundsTransaction.count({ where: { payerAccountId: request.payerAccountId } })).toBe(0);
  });

  it("sizes a prepaid hold at cutover using settled and unknown usage from the prior grant", async () => {
    const { request } = await setup(cut, "1000");
    const { payerAccountId, workspaceId } = request;
    await db.$executeRaw`UPDATE PayerAccount SET billingMode = 'enforce' WHERE id = ${payerAccountId}`;
    await db.$transaction(tx => postFundsTransactionInTransaction(tx, { payerAccountId, kind: "topup",
      operationKey: "topup:" + randomUUID(), actor: service, evidenceRef,
      entries: [{ account: "topup_clearing", direction: "debit", amountFen: BigInt(5000) },
        { account: "customer_wallet_available", direction: "credit", amountFen: BigInt(5000) }] }));
    const old = await at(previous(cut)), current = await at(cut);
    const order = (name: string, units: number) => ({ ...meter, operationRef: "work:" + name,
      idempotencyKey: "reserve:" + name, quantityLimit: String(units) });
    const authority = (time: string, coverage: "fixed" | "up_to"): PrepaidAuthority => ({
      authorize: async () => ({ policy: "personal_prepaid", userId: owner, workspaceId, payerAccountId }),
      verifyBound: async (_, __, input) => ({ ...meter, productCode, quantityLimit: input.quantityLimit,
        triggerKind: "user_initiated", quantityScope: "bounded_operation", coverage,
        priceThrough: new Date(time), unreservedUsage: "none" }),
    });
    const before = authority(previous(cut), "fixed");
    for (const [name, units] of [["paid", 600], ["pending", 200]] as const) {
      const input = order(name, units);
      const result = await admitPrepaid(old, before, input);
      if (result.status !== "admitted") throw new Error(JSON.stringify(result));
      const close = { ...input, reservationId: result.receipt.reservationId, actionKey: "finish:" + name, evidenceRef };
      if (name === "paid") {
        expect(await settlePrepaid(old, before, { ...close, quantityUsed: "600" })).toMatchObject({ state: "settled" });
      } else {
        expect(await markPrepaidUnknown(old, before, close)).toMatchObject({ state: "unknown" });
      }
    }
    const successor = await renew(request);
    const nextOrder = order("incoming", 300);
    expect(await admitPrepaid(current, authority(cut, "fixed"), nextOrder)).toEqual({ status: "rejected", code: "limit_exceeded" });
    // 1,000 minus 600 settled and 200 pending leaves 200 fen, or 100 units at the new price.
    const flexible = authority(cut, "up_to");
    expect(await admitPrepaid(current, flexible, nextOrder)).toMatchObject({ status: "admitted",
      receipt: { grantId: successor.grantId, coveredQuantity: "100", capFen: "200", priceVersionId: prices[1].priceVersionId } });
    expect(await admitPrepaid(current, flexible, nextOrder)).toMatchObject({ status: "recorded", state: "held" });
    expect(await admitPrepaid(current, flexible, order("over", 1))).toEqual({ status: "rejected", code: "limit_exceeded" });
  });

  it("keeps day limits under concurrent admission, partial settlement at the old rate and the original day on release", async () => {
    const { request, hold } = await setup(cut, "1000");
    const old = await at(previous(cut)), now = await at(cut);
    const frozen = await admit(old, hold("original", 900));
    const successor = await renew(request);
    const incoming = (key: string, quantity: number) => hold(key, quantity, successor.grantId, prices[1]);
    const parallel = await Promise.all([0, 1].map(async i => reserve(await at(cut, i), service, incoming("race" + i, 40))));
    expect(parallel.filter(r => r.ok)).toHaveLength(1);
    expect(parallel).toContainEqual(over);
    // Clock rollback must not make the successor's 80 fen invisible to the first grant.
    expect(await reserve(old, service, hold("back-across-cutover", 21))).toEqual(over);
    const settled = await settle(now, service, { ...frozen, quantityUsed: "400" });
    expect(settled).toMatchObject({ ok: true, chargeFen: "400" });
    expect(await settle(now, service, { ...frozen, quantityUsed: "400" })).toEqual(settled);
    expect(await db.billingCharge.count({ where: { reservationId: frozen.reservationId } })).toBe(1);
    const newHold = await admit(now, incoming("exact", 260));
    expect(await reserve(now, service, incoming("over", 1))).toEqual(over);
    const tomorrow = await at("2033-05-15T16:00:00.000Z");
    expect(await reserve(tomorrow, service, incoming("another-day", 500))).toMatchObject({ ok: true, capFen: "1000" });
    expect(await release(tomorrow, service, { ...newHold, reasonCode: "failed" })).toMatchObject({ ok: true });
    expect(await reserve(tomorrow, service, incoming("day-full", 1))).toEqual(over);
  });

  it("walks three grants, separates months and modes, and retains prior holds after month rollover", async () => {
    const { request, hold, ask } = await setup();
    const pending = await admit(await at(start), hold("month", 9950));
    const second = await renew({ ...request, validUntil: "2033-05-20T00:00:00.000Z" });
    const third = await renew({ ...request, previousGrantId: second.grantId, expectedGrantVersion: second.grantVersion,
      validFrom: second.validUntil.toISOString(), validUntil: end });
    const after = await at(second.validUntil.toISOString());
    const last = (key: string, units: number) => hold(key, units, third.grantId, prices[1]);
    expect(await reserve(after, service, last("all-ancestors", 40))).toEqual(over);
    const june = await at("2033-05-31T16:00:00.000Z");
    expect(await reserve(june, service, last("next-month", 5000))).toMatchObject({ ok: true, capFen: "10000" });
    expect(await release(june, service, { ...pending, reasonCode: "not_executed" })).toMatchObject({ ok: true });
    expect(await reserve(june, service, last("still-full", 1))).toEqual(over);
    // Synthetic mode fixture only. A shadow cap cannot block an enforce hold, or vice versa.
    await db.$executeRaw`UPDATE PayerAccount SET billingMode = 'enforce' WHERE id = ${request.payerAccountId}`;
    expect(await ask("2033-06-01T00:00:00.000Z")).toMatchObject({ ok: true, mode: "enforce", grantId: third.grantId });
    const enforced = { ...last("enforced", 5000), admission: "post_delivery" as const, expectedMode: "enforce" as const };
    const current = await admit(june, enforced);
    expect(await reserve(june, service, { ...enforced, expectedMode: "shadow" })).toEqual({ ok: false, code: "mode_mismatch" });
    const receipt = await settle(june, service, { ...current, quantityUsed: "4" });
    expect(receipt).toMatchObject({ ok: true, chargeFen: "8" });
    expect(await settle(june, service, { ...current, quantityUsed: "4" })).toEqual(receipt);
    expect(await db.fundsTransaction.count({ where: { payerAccountId: request.payerAccountId, kind: "charge" } })).toBe(1);
  });

  it("binds approval, role and evidence, refuses self-review, checks list and plan, allows an explicit rejection", async () => {
    const { request } = await setup();
    const bytes = list(request);
    const as = (args: string[], user: string) => args.map(a => a.startsWith("--actor-user-id=") ? "--actor-user-id=" + user : a);
    expect(await run(as(draft, checker), bytes)).toMatchObject(refused("platform_operation_forbidden"));
    expect(await run(as(review, maker), bytes)).toMatchObject(refused("platform_operation_forbidden"));
    expect(await run(as(check, owner), bytes)).toMatchObject({ ok: false, results: [{ code: "platform_operation_forbidden" }] });
    const plan = await run(as(draft, dual), bytes);
    if (!("planSha" in plan) || !plan.planSha) throw new Error("missing plan");
    const args = [...as(draft, dual), ...confirm(plan)];
    expect(await run(args, list(request, "other"))).toMatchObject({ ok: false, code: "list_sha_mismatch" });
    expect(await run([...draft, ...confirm(plan)], bytes)).toMatchObject({ ok: false, code: "plan_sha_mismatch" });
    const first = await apply(as(draft, dual), bytes);
    expect(await apply(as(draft, dual), bytes)).toMatchObject({ ...first, replayed: true });
    expect(await run(as(review, dual), bytes)).toMatchObject(refused("platform_operation_self_review_forbidden"));
    expect(await run(review, list({ ...request, validUntil: previous(end) }))).toMatchObject(refused("platform_operation_conflict"));
    const decline = review.map(a => a.replace("approve", "reject"));
    const reject = await apply(decline, bytes);
    expect(reject).toMatchObject({ state: "rejected", successor: null });
    expect(await apply(decline, bytes)).toMatchObject({ ...reject, replayed: true });
    expect(await run(review, bytes)).toMatchObject(refused("platform_operation_conflict"));
    expect(await run(decline.map(a => a.replace("review:synthetic", "new")), bytes)).toMatchObject(refused("platform_operation_conflict"));
    expect(await db.spendGrant.count({ where: { payerAccountId: request.payerAccountId } })).toBe(1);
  });

  it("serializes competing reviews, gives only one successor, and rejects changed replay evidence", async () => {
    const { request } = await setup();
    const batches = [list(request), list(request, evidenceRef + ":second")];
    const approve = await Promise.all(batches.map(async (bytes, i) => {
      const client = await at(start, i);
      await apply(draft, bytes, client);
      return prepare(review, bytes, client);
    }));
    const results = await Promise.all(approve.map(f => f()));
    const winner = results.findIndex(result => result.ok);
    expect(results.filter(result => result.ok)).toHaveLength(1);
    const count = await db.spendGrant.count({ where: { payerAccountId: request.payerAccountId } });
    expect(count).toBe(2);
    expect(await run(review, batches[1 - winner])).toMatchObject(refused("grant_already_renewed"));
    expect(await apply(review, batches[winner])).toMatchObject({ replayed: true, state: "applied" });
    expect(await run(review.map(arg => arg.replace("review:synthetic", "changed")), batches[winner]))
      .toMatchObject(refused("platform_operation_conflict"));
    expect(await db.platformBillingOperation.count({ where: { kind: request.kind, payerAccountId: request.payerAccountId, state: "applied" } })).toBe(1);
  });

  it("rejects gaps, overlaps, mismatched pins, stale or cross-payer requests and review at the cutoff", async () => {
    const { request } = await setup(), other = await setup();
    for (const [patch, code] of [
      [{ validFrom: previous(cut) }, "grant_window_discontinuous"],
      [{ validFrom: new Date(+new Date(cut) + 1).toISOString() }, "grant_window_discontinuous"],
      [{ validUntil: next }, "price_version_not_effective"],
      [{ priceContentHash: "0".repeat(64) }, "price_version_mismatch"],
      [{ priceVersionId: prices[0].priceVersionId }, "price_version_mismatch"],
      [{ billingEventRef: "Event:parsed" }, "grant_unavailable"], [{ meterUnit: "sheet" }, "grant_unavailable"],
      [{ bindingId: other.request.bindingId }, "payer_binding_conflict"], [{ expectedBindingVersion: 2 }, "payer_binding_conflict"],
      [{ previousGrantId: other.request.previousGrantId }, "grant_unavailable"],
      [{ payerAccountId: other.request.payerAccountId }, "payer_account_unavailable"],
      [{ expectedPayerVersion: 1 }, "payer_version_conflict"],
    ] as const) expect(await run(draft, list({ ...request, ...patch }))).toMatchObject(refused(code));
    await apply(draft, list(request));
    expect(await run(review, list(request), await at(cut))).toMatchObject(refused("grant_renewal_late"));
    await platform({ kind: "billing_mode", workspaceId: request.workspaceId, fromMode: "shadow", toMode: "off" });
    expect(await run(review, list(request))).toMatchObject(refused("payer_version_conflict"));
    expect(await db.spendGrant.count({ where: { payerAccountId: request.payerAccountId } })).toBe(1);
  });

  async function competingIssue(workspaceId: string, suffix: string, from = previous(end)) {
    const code = productCode + "." + suffix;
    await platform({ kind: "price_publish", ...meter, productCode: code, version: 1, effectiveFrom: cut,
      effectiveUntil: next, priceLabel: "approved_billing_price", acceptanceRef: "accept:synthetic",
      approvalRef: "approval:synthetic", unitPriceFenNumerator: "2", unitPriceDenominator: "1" });
    const request = { kind: "spend_grant", workspaceId, productCode: code, priceVersion: 1,
      validFrom: from, validUntil: next, perChargeLimitFen: "1", dailyLimitFen: "1", monthlyLimitFen: "1" } as const;
    await draftPlatformOperation(db, { request, evidenceRef, actorUserId: maker });
    return () => reviewPlatformOperation(db, { request, evidenceRef, actorUserId: checker,
      reviewEvidenceRef: "review:synthetic", decision: "approve" });
  }

  it("rejects an overlapping initial issue after renewal but permits touching usable intervals", async () => {
    const { request, ask } = await setup();
    const successor = await renew(request);
    const conflict = await competingIssue(request.workspaceId, "reverse");
    await expect(conflict()).rejects.toThrow("grant_active_exists");
    const adjacent = await competingIssue(request.workspaceId, "adjacent", end);
    await adjacent();
    expect(await ask(previous(end))).toMatchObject({ ok: true, grantId: successor.grantId });
    expect(await ask(end)).toMatchObject({ ok: true });
  });

  it("serializes an initial issue racing a renewal on another product for the same meter", async () => {
    const { request, ask } = await setup();
    const issue = await competingIssue(request.workspaceId, "race", cut);
    await apply(draft, list(request));
    const approve = await prepare(review, list(request));
    const [renewed, issued] = await Promise.all([approve(), issue().then(() => true, (e: Error) => {
      expect(e.message).toBe("grant_active_exists");
      return false;
    })]);
    expect(Number(renewed.ok) + Number(issued)).toBe(1);
    expect(await ask(cut)).toMatchObject({ ok: true });
    expect(await db.spendGrant.count({ where: { payerAccountId: request.payerAccountId } })).toBe(2);
  });

  it("checks a competing future interval anywhere in the requested meter window, including a different product", async () => {
    const { request } = await setup();
    const code = productCode + ".another";
    await platform({ kind: "price_publish", ...meter, productCode: code, version: 1, effectiveFrom: previous(end),
      effectiveUntil: next, priceLabel: "approved_billing_price", acceptanceRef: "accept:synthetic",
      approvalRef: "approval:synthetic", unitPriceFenNumerator: "2", unitPriceDenominator: "1" });
    await apply(draft, list(request));
    await platform({ kind: "spend_grant", workspaceId: request.workspaceId, productCode: code, priceVersion: 1,
      validFrom: previous(end), validUntil: next, perChargeLimitFen: "1", dailyLimitFen: "1", monthlyLimitFen: "1" });
    expect(await run(review, list(request))).toMatchObject(refused("grant_window_overlap"));
  });

  it.each(["pause", "revoke"] as const)("blocks enforce approval and pending estimates after ancestor %s", async action => {
    const { request, ask } = await setup();
    const { payerAccountId, workspaceId } = request;
    await renew(request);
    const { facility } = await proposeCreditFacility(db, { actorUserId: maker, payerAccountId, limitFen: BigInt(1000),
      validUntil: null, operationKey: "credit-" + payerAccountId, evidenceRef });
    await changeCreditFacility(db, { actorUserId: checker, facilityId: facility.id, expectedVersion: 1, action: "approve", evidenceRef });
    await changeCreditFacility(db, { actorUserId: maker, facilityId: facility.id, expectedVersion: 2, action: "activate", evidenceRef });
    const after = await at(cut);
    const pending = () => balanceStatus(after, service, { workspaceIds: [workspaceId],
      pending: [{ workspaceId, ...meter, pendingQuantity: "5" }] });
    expect(await pending()).toMatchObject({ results: [{ headroomFen: "1000", headroomAfterPendingFen: "990" }] });
    const mode = { request: { kind: "billing_mode", workspaceId, fromMode: "shadow", toMode: "enforce" },
      evidenceRef, confirmEnforce: true } as const;
    await draftPlatformOperation(db, { ...mode, actorUserId: maker });
    const decide = () => reviewPlatformOperation(after, { ...mode, actorUserId: checker, decision: "approve",
      reviewEvidenceRef: "review:synthetic" });
    const change = { actorUserId: owner, grantId: request.previousGrantId, evidenceRef };
    const blocked = await changeSpendGrant(db, { ...change, action, expectedVersion: request.expectedGrantVersion });
    expect(await ask(cut)).toEqual(noGrant);
    await expect(decide()).rejects.toThrow("enforce_grant_not_ready");
    expect(await pending()).toMatchObject({ results: [{ billingMode: "shadow", headroomAfterPendingFen: null, arrearsAfterPending: null }] });
    if (action === "pause") {
      await changeSpendGrant(db, { ...change, action: "resume", expectedVersion: blocked.version });
      await decide();
      expect(await pending()).toMatchObject({ results: [{ billingMode: "enforce", headroomAfterPendingFen: "990" }] });
    }
  });

  it("pins every ancestor and the effective limits at draft, even if the direct predecessor stays unchanged", async () => {
    const { request } = await setup();
    const boundary = "2033-05-20T00:00:00.000Z";
    const second = await renew({ ...request, validUntil: boundary });
    const change = (expectedVersion: number, monthly: number) => changeSpendGrant(db, { actorUserId: owner,
      grantId: request.previousGrantId, evidenceRef, action: "set_limits", expectedVersion,
      limits: { perChargeLimitFen: BigInt(100), dailyLimitFen: BigInt(100), monthlyLimitFen: BigInt(monthly) } });
    const tightened = await change(request.expectedGrantVersion, 5000);
    const third = { ...request, validFrom: boundary, previousGrantId: second.grantId, expectedGrantVersion: second.grantVersion };
    const bytes = list(third);
    await apply(draft, bytes);
    const raised = await change(tightened.version, 10000);
    expect(await run(review, bytes)).toMatchObject(refused("grant_budget_conflict"));
    await change(raised.version, 5000);
    expect(await run(review, bytes)).toMatchObject(refused("grant_budget_conflict"));
    expect(await db.spendGrant.count({ where: { payerAccountId: request.payerAccountId } })).toBe(2);
    await apply(review.map(arg => arg.replace("approve", "reject")), bytes);
    const fresh = list(third, "fresh:" + prefix);
    await apply(draft, fresh);
    await apply(review, fresh);
    const grant = await db.spendGrant.findFirstOrThrow({ where: { payerAccountId: request.payerAccountId, validFrom: new Date(boundary) } });
    expect(grant.monthlyLimitFen).toBe(BigInt(5000));
  });

  // Synthetic compatibility only: the pinned pre-renewal release cannot issue any renewal draft.
  it("allows lookup and rejection of a legacy draft without approving an unconfirmed budget", async () => {
    const fixture = await setup();
    const bytes = list(fixture.request);
    const [request] = renewalList.parse(JSON.parse(bytes.toString())).entries;
    const { workspaceId, payerAccountId, previousGrantId, kind } = request;
    const operationKey = "pbo:" + kind + ":" + digest({ v: 1, evidenceRef, kind, workspaceId, previousGrantId }).slice(0, 40);
    const op = await db.platformBillingOperation.create({ data: { kind, workspaceId, payerAccountId, operationKey,
      contentHash: digest({ v: 1, evidenceRef, ...request }), request, evidenceRef, draftedByUserId: maker } });
    expect(await run(check, bytes)).toMatchObject({ ok: true, results: [{ operationId: op.id, budget: null }] });
    expect(await run(review, bytes)).toMatchObject(refused("grant_budget_conflict"));
    const decline = review.map(arg => arg.replace("approve", "reject"));
    await apply(decline, bytes);
    expect(await apply(decline, bytes)).toMatchObject({ state: "rejected", replayed: true, operationId: op.id });
  });

  it("keeps pauses, tightened limits and revocations effective across cutover without stranding old holds", async () => {
    const { request, ask, hold } = await setup();
    const prior = await admit(await at(start), hold("before", 10));
    const bytes = list(request);
    const change = (action: "pause" | "resume" | "revoke" | "set_limits", expectedVersion: number) =>
      changeSpendGrant(db, { actorUserId: owner, grantId: request.previousGrantId, action, expectedVersion, evidenceRef,
        ...(action === "set_limits" ? { limits: { perChargeLimitFen: BigInt(40), dailyLimitFen: BigInt(40), monthlyLimitFen: BigInt(40) } } : {}) });
    await apply(draft, bytes);
    const stale = await prepare(review, bytes);
    const paused = await change("pause", request.expectedGrantVersion);
    expect(await stale()).toMatchObject({ ok: false, code: "plan_sha_mismatch" });
    expect(await run(review, bytes)).toMatchObject(refused("grant_not_active"));
    const resumed = await change("resume", paused.version);
    expect(await run(review, bytes)).toMatchObject(refused("grant_version_conflict"));
    await apply(review.map(a => a.replace("approve", "reject")), bytes);
    const fresh = list({ ...request, expectedGrantVersion: resumed.version }, "another:" + prefix);
    await apply(draft, fresh);
    const applied = await apply(review, fresh);
    if (!applied.ok || !("successor" in applied) || !applied.successor) throw new Error("no successor");
    const target = hold("post", 22, applied.successor.grantId, prices[1]);
    const after = await at(cut);
    const blocked = await change("pause", resumed.version);
    expect(await ask(cut)).toEqual(noGrant);
    expect(await reserve(after, service, target)).toEqual(noGrant);
    const unblocked = await change("resume", blocked.version);
    expect(await ask(cut)).toMatchObject({ ok: true, grantId: target.grantId });
    const tightened = await change("set_limits", unblocked.version);
    expect(await reserve(after, service, target)).toEqual(over);
    await change("revoke", tightened.version);
    expect(await reserve(after, service, { ...target, quantity: "1" })).toEqual(noGrant);
    expect(await settle(after, service, { ...prior, quantityUsed: "5" })).toMatchObject({ ok: true, chargeFen: "5" });
    expect(await runRenewalCommand(after, verifyHold(request, "before"), () => bytes)).toMatchObject({
      ok: true, reservation: { grantVersion: request.expectedGrantVersion, state: "settled", capFen: "10" } });
  });

  it("rechecks binding and maker authority after draft, including when a different checker approves", async () => {
    const a = await setup(), b = await setup();
    await apply(draft, list(a.request));
    await revokeBinding(db, { actorUserId: owner, bindingId: a.request.bindingId, expectedVersion: a.request.expectedBindingVersion,
      evidenceRef: "revoke:synthetic" });
    expect(await run(review, list(a.request))).toMatchObject(refused("payer_unresolved"));
    await apply([draft[0], "--actor-user-id=" + dual], list(b.request));
    const role = await db.platformFinanceGrant.findFirstOrThrow({ where: { userId: dual, role: "maker", state: "active" } });
    await revokePlatformFinanceRole(db, { actorUserId: admin, grantId: role.id, expectedVersion: role.version, evidenceRef });
    expect(await run(review, list(b.request))).toMatchObject(refused("platform_operation_forbidden"));
  });

  it("refuses an estimate in place of an approved successor even with the catalog's matching id and digest", async () => {
    const { request } = await setup();
    const estimate = await platform({ kind: "price_publish", ...meter, productCode, version: 4, effectiveFrom: cut, effectiveUntil: end,
      priceLabel: "planning_estimate_not_a_quote", acceptanceRef: "accept:synthetic", approvalRef: "approval:synthetic",
      unitPriceFenNumerator: "2", unitPriceDenominator: "1" });
    const price = await db.billingPriceVersion.findUniqueOrThrow({ where: { id: estimate } });
    expect(await run(draft, list({ ...request, priceVersionId: price.id, priceContentHash: price.contentHash })))
      .toMatchObject(refused("price_version_mismatch"));
  });

  it("rolls back grant and both audits on an interrupted review and recovers by original operation", async () => {
    const { request } = await setup();
    const bytes = list(request);
    const row = await apply(draft, bytes);
    const plan = await run(review, bytes);
    if (!("planSha" in plan) || !plan.planSha) throw new Error("missing plan");
    let transactions = 0;
    const broken = { $transaction: (f: Parameters<PrismaClient["$transaction"]>[0]) => db.$transaction(async tx => {
      const receipt = await (f as (t: typeof tx) => Promise<unknown>)(tx);
      if (++transactions === 2) throw new Error("synthetic_after_write_failure");
      return receipt;
    }) } as unknown as PrismaClient;
    expect(await run([...review, ...confirm(plan)], bytes, broken)).toMatchObject({ ok: false, results: [{ code: "unavailable" }] });
    expect(await run(check, bytes)).toMatchObject({ ok: true, results: [{ state: "drafted", successor: null }] });
    expect(await db.spendGrant.count({ where: { payerAccountId: request.payerAccountId } })).toBe(1);
    if (!row.ok || !row.operationId) throw new Error("missing draft");
    expect(await db.auditLog.count({ where: { targetId: row.operationId } })).toBe(2);
    expect(await apply(review, bytes)).toMatchObject({ operationId: row.operationId, state: "applied" });
    expect(await db.auditLog.count({ where: { targetId: row.operationId } })).toBe(4);
  });
});
