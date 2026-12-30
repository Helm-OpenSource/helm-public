import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { grantPlatformFinanceRole, revokePlatformFinanceRole } from "../bank-receipts/bank-receipts";
import { changeCreditFacility, proposeCreditFacility } from "../credit/credit-facilities";
import { changeSpendGrant, createSpendGrant, createSpendGrantInTransaction, publishPriceVersion,
  publishPriceVersionInTransaction } from "../grants/price-grants";
import { bindScope, createPayerAccount, revokeBinding } from "../payer/payer-accounts";
import { readApprovedBillingPrice } from "./approved-price";
import { parseOperationList, parsePlatformBatchArgs, runPlatformBatch, type PlatformBatchArgs, type PlatformOperationList } from "./platform-batch";
import { draftPlatformOperation, normalizePlatformOperation, reviewPlatformOperation, type PlatformOperationRequest } from "./platform-operations";

// Runs only against a fully migrated, explicitly isolated database; never DATABASE_URL or the app's connection.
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

describe.skipIf(!url)("platform billing operations against MySQL", () => {
  if (!url) { it.skip("requires an explicit synthetic target", () => {}); return; }
  const run = randomUUID().replaceAll("-", "").slice(0, 16);
  const id = (name: string) => `pbo-${name}-${run}`;
  const [admin, maker, checker, dual, owner] = ["admin", "maker", "checker", "dual", "owner"].map(id);
  const ruling = `owner-ruling:synthetic-${run}`;
  let a: PrismaClient, b: PrismaClient, reserved: string;
  let seq = 0;
  const workspace = async (personalOwner: string | null = null) => {
    const ws = id(`ws${(seq += 1)}`);
    await a.$executeRaw`INSERT INTO Workspace (id,name,slug,personalOwnerUserId,updatedAt)
      VALUES (${ws},'Synthetic customer',${ws},${personalOwner},NOW(3))`;
    await a.$executeRaw`INSERT INTO Membership (id,workspaceId,userId,role,status,updatedAt) VALUES (${`m-${ws}`},${ws},${owner},'OWNER','ACTIVE',NOW(3))`;
    return ws;
  };
  beforeAll(async () => {
    const datadir = assertIsolatedTarget(url);
    a = new PrismaClient({ datasources: { db: { url } } });
    b = new PrismaClient({ datasources: { db: { url } } });
    if (datadir) {
      const [server] = await a.$queryRaw<Array<{ offline: bigint; directory: string }>>`SELECT @@skip_networking AS offline, @@datadir AS directory`;
      if (Number(server?.offline) !== 1 || realpathSync(server.directory) !== realpathSync(datadir)) throw new Error("synthetic_server_identity_invalid");
    }
    const existing = await a.workspace.findUnique({ where: { systemKey: "helm_reserved_primary" }, select: { id: true } });
    reserved = existing?.id ?? id("reserved");
    if (!existing) await a.$executeRaw`INSERT INTO Workspace (id,name,slug,workspaceClass,systemKey,updatedAt)
      VALUES (${reserved},'Synthetic reserved',${reserved},'HELM_RESERVED','helm_reserved_primary',NOW(3))`;
    for (const u of [admin, maker, checker, dual, owner]) {
      await a.$executeRaw`INSERT INTO User (id,name,email,updatedAt) VALUES (${u},'Synthetic',${`${u}@example.invalid`},NOW(3))`;
    }
    for (const [u, role] of [[admin, "OWNER"], [maker, "MEMBER"], [checker, "MEMBER"], [dual, "MEMBER"]]) {
      await a.$executeRaw`INSERT INTO Membership (id,workspaceId,userId,role,status,updatedAt) VALUES (${`m-${reserved}-${u}`},${reserved},${u},${role},'ACTIVE',NOW(3))`;
    }
    const grant = (userId: string, role: "maker" | "checker") => grantPlatformFinanceRole(a, { actorUserId: admin, userId, role, evidenceRef: "approval:finance-roster" });
    await grant(maker, "maker"); await grant(checker, "checker"); await grant(dual, "maker"); await grant(dual, "checker");
  });
  // Operation rows refuse DELETE by trigger; this synthetic database is discarded after the run.
  afterAll(async () => { await Promise.all([a?.$disconnect(), b?.$disconnect()]); });

  const onboard = (workspaceId: string): PlatformOperationRequest => ({ kind: "payer_onboard", workspaceId, contractSubjectRef: "subject-e1a" });
  const mode = (workspaceId: string, fromMode: "off" | "shadow" | "enforce", toMode: "off" | "shadow" | "enforce"): PlatformOperationRequest =>
    ({ kind: "billing_mode", workspaceId, fromMode, toMode });
  const draft = (request: PlatformOperationRequest, actorUserId = maker, extra: { confirmEnforce?: boolean; client?: PrismaClient } = {}) =>
    draftPlatformOperation(extra.client ?? a, { actorUserId, evidenceRef: ruling, request, confirmEnforce: extra.confirmEnforce });
  const review = (request: PlatformOperationRequest, actorUserId = checker,
    extra: { decision?: "approve" | "reject"; confirmEnforce?: boolean; client?: PrismaClient } = {}) =>
    reviewPlatformOperation(extra.client ?? a, { actorUserId, evidenceRef: ruling, request, decision: extra.decision ?? "approve",
      reviewEvidenceRef: "review:synthetic", confirmEnforce: extra.confirmEnforce });
  const payerOf = async (ws: string) => {
    const binding = await a.payerScopeBinding.findFirstOrThrow({ where: { scopeKind: "workspace", activeScopeRef: ws } });
    return a.payerAccount.findUniqueOrThrow({ where: { id: binding.payerAccountId } });
  };
  const modeOfPayer = async (id: string) => (await a.payerAccount.findUniqueOrThrow({ where: { id } })).billingMode;
  const onboarded = async () => { const ws = await workspace(); await draft(onboard(ws)); await review(onboard(ws)); return ws; };

  it("preserves registered ownership when the wallet is disabled or missing its key", async () => {
    const personal = await workspace(owner);
    const request = onboard(personal);
    await draft(request);
    try {
      vi.stubEnv("HELM_FINANCIAL_ACTIONS_ENABLED", "true");
      for (const enabled of ["false", "true"]) {
        vi.stubEnv("HELM_PERSONAL_WALLET_ENABLED", enabled);
        vi.stubEnv("HELM_PERSONAL_WALLET_TARGET_KEY", enabled === "true" ? undefined : "a".repeat(64));
        const company = await payerOf(await onboarded());
        await expect(createPayerAccount(a, { actorUserId: owner, workspaceId: personal, kind: "enterprise_contract",
          contractSubjectRef: "synthetic" })).rejects.toThrow("payer_binding_forbidden");
        await expect(bindScope(a, { actorUserId: owner, payerAccountId: company.id, expectedPayerVersion: company.version,
          scopeKind: "workspace", scopeRef: personal, evidenceRef: "binding:synthetic" })).rejects.toThrow("payer_binding_forbidden");
        await expect(review(request)).rejects.toThrow("workspace_unavailable");
        expect(await a.payerAccount.count({ where: { governingWorkspaceId: personal } })).toBe(0);
        expect(await a.payerScopeBinding.count({ where: { scopeRef: personal } })).toBe(0);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("onboards a workspace payer without the customer OWNER, maker and checker distinct, replaying both steps", async () => {
    const ws = await workspace();
    const drafted = await draft(onboard(ws));
    expect(drafted).toMatchObject({ replayed: false, operation: { state: "drafted", draftedByUserId: maker } });
    expect(await a.payerScopeBinding.count({ where: { scopeRef: ws } })).toBe(0); // nothing applied before review
    expect((await draft(onboard(ws))).replayed).toBe(true);
    await expect(draft({ ...onboard(ws), contractSubjectRef: "other-subject" } as PlatformOperationRequest)).rejects.toThrow("platform_operation_conflict");
    // The checker's list must restate the drafted content exactly.
    await expect(review({ ...onboard(ws), contractSubjectRef: "other-subject" } as PlatformOperationRequest)).rejects.toThrow("platform_operation_conflict");
    const applied = await review(onboard(ws));
    expect(applied.operation).toMatchObject({ state: "applied", reviewedByUserId: checker, version: 2 });
    const payer = await payerOf(ws);
    expect(payer).toMatchObject({ id: applied.operation.resultRef, kind: "enterprise_contract", governingWorkspaceId: ws, billingMode: "off", version: 2 });
    expect(await a.payerScopeBinding.findFirstOrThrow({ where: { activeScopeRef: ws } })).toMatchObject({ authorizedByUserId: checker, evidenceRef: ruling });
    expect((await review(onboard(ws))).replayed).toBe(true);
    await expect(review(onboard(ws), checker, { decision: "reject" })).rejects.toThrow("platform_operation_not_pending");
    // Audit commits with the change, in the reserved workspace and the target workspace.
    const actions = await a.auditLog.findMany({ where: { targetId: { in: [applied.operation.id] } }, select: { workspaceId: true, actionType: true } });
    expect(actions).toHaveLength(4);
    expect(new Set(actions.map(row => row.workspaceId))).toEqual(new Set([reserved, ws]));
    expect(await a.auditLog.count({ where: { workspaceId: ws, actionType: "BILLING_PAYER_SCOPE_BOUND" } })).toBe(1);
    await expect(draft(onboard(ws), maker)).resolves.toMatchObject({ replayed: true }); // same ruling: replay, not a second payer
  });

  it("refuses the drafter as reviewer, non-platform identities and revoked grants (service and DB CHECK)", async () => {
    const ws = await workspace();
    await expect(draft(onboard(ws), owner)).rejects.toThrow("platform_operation_forbidden"); // customer OWNER
    await expect(draft(onboard(ws), checker)).rejects.toThrow("platform_operation_forbidden"); // checker cannot draft
    await draft(onboard(ws), dual);
    await expect(review(onboard(ws), dual)).rejects.toThrow("platform_operation_self_review_forbidden");
    await expect(review(onboard(ws), maker)).rejects.toThrow("platform_operation_forbidden"); // maker cannot review
    await expect(review(onboard(ws), owner)).rejects.toThrow("platform_operation_forbidden");
    const revoked = await a.platformFinanceGrant.findFirstOrThrow({ where: { userId: dual, role: "checker", state: "active" } });
    await revokePlatformFinanceRole(a, { actorUserId: admin, grantId: revoked.id, expectedVersion: revoked.version, evidenceRef: "approval:finance-roster" });
    await expect(review(onboard(ws), dual)).rejects.toThrow("platform_operation_forbidden"); // revoked checker grant
    await grantPlatformFinanceRole(a, { actorUserId: admin, userId: dual, role: "checker", evidenceRef: "approval:finance-roster" });
    await expect(a.$executeRaw`UPDATE PlatformBillingOperation SET state='rejected', reviewedByUserId=draftedByUserId,
      reviewEvidenceRef='x', reviewedAt=NOW(3), version=version+1 WHERE workspaceId=${ws}`).rejects.toThrow(/maker_checker_check/);
    await expect(a.$executeRaw`DELETE FROM PlatformBillingOperation WHERE workspaceId=${ws}`).rejects.toThrow(/no_delete/);
    expect(await a.payerScopeBinding.count({ where: { scopeRef: ws } })).toBe(0);
    await expect(draft(onboard(reserved))).rejects.toThrow("workspace_unavailable");
  });

  const day = 86_400_000;
  const priceStart = Date.now() + day;
  const instant = (offset: number) => new Date(priceStart + offset);
  const publication = (productCode: string, version: number, start: number, end: number | null) => ({
    kind: "price_publish", productCode, version, priceLabel: "approved_billing_price", approvalRef: "approval:synthetic",
    billingEventRef: "event:parsed", meterUnit: "document", acceptanceRef: "acceptance:readable",
    unitPriceFenNumerator: "17", unitPriceDenominator: "2", effectiveFrom: instant(start).toISOString(),
    effectiveUntil: end === null ? null : instant(end).toISOString(),
  } as const);
  const lookup = (productCode: string, offset = 0) => ({ productCode, billingEventRef: "event:parsed",
    meterUnit: "document", at: instant(offset), quantity: BigInt(3) });
  const publish = async (request: PlatformOperationRequest) => {
    await draft(request);
    return (await review(request)).operation;
  };
  // Exercise the two operator steps with the actual plan hash, including retry after a partial batch.
  const batch = (list: PlatformOperationList) => {
    const args = (extra: Partial<PlatformBatchArgs>): PlatformBatchArgs => ({ command: "draft", listFile: "-", actorUserId: maker,
      apply: true, listSha: list.sha256, planSha: null, decision: null, reviewEvidenceRef: null, confirmEnforce: false, ...extra });
    const dryRun = async (extra: Partial<PlatformBatchArgs> = {}) => {
      const dry = await runPlatformBatch(a, args({ ...extra, apply: false, listSha: null }), list);
      if (!("plan" in dry) || !dry.planSha) throw new Error("missing_plan");
      return dry;
    };
    const apply = async (extra: Partial<PlatformBatchArgs> = {}) => {
      const result = await runPlatformBatch(a, args({ ...extra, planSha: (await dryRun(extra)).planSha }), list);
      if (!("results" in result)) throw new Error("missing_results");
      return result;
    };
    return { args, dryRun, apply };
  };

  const priceList = (...entries: PlatformOperationRequest[]) => parseOperationList(Buffer.from(JSON.stringify({ evidenceRef: ruling, entries })));
  const approvePrice = { command: "review" as const, actorUserId: checker, decision: "approve" as const, reviewEvidenceRef: "review:synthetic" };

  it("refuses a new open-ended approved price before any batch write and at the maker transaction", async () => {
    const request = publication(id("bounded"), 1, 0, null);
    const list = priceList(publication(id("earlier"), 1, 0, day), request);
    const { args } = batch(list);
    const counts = () => Promise.all([a.platformBillingOperation.count(), a.billingPriceVersion.count(), a.auditLog.count()]);
    const before = await counts();
    for (const apply of [false, true]) {
      await expect(runPlatformBatch(a, args({ apply }), list)).resolves.toMatchObject({
        ok: false, applied: false, index: 1, code: "platform_operation_input_invalid" });
    }
    await expect(draft(request, owner)).rejects.toThrow("platform_operation_forbidden");
    await expect(draft(request)).rejects.toThrow("platform_operation_input_invalid");
    expect(await counts()).toEqual(before);
    await expect(publish({ ...request, effectiveUntil: instant(1).toISOString() })).resolves.toMatchObject({ state: "applied" });
  });

  it("allows an old open-ended draft to replay or be rejected, never newly approved", async () => {
    const request = publication(id("pending"), 1, 0, null);
    const pending = await a.platformBillingOperation.create({ data: { ...normalizePlatformOperation(ruling, request),
      workspaceId: reserved, kind: request.kind, draftedByUserId: dual } });
    const list = priceList(request);
    const { args, apply } = batch(list);
    await expect(draft(request, dual)).resolves.toMatchObject({ replayed: true, operation: { id: pending.id } });
    await expect(runPlatformBatch(a, args({ ...approvePrice, apply: false }), list)).resolves.toMatchObject({
      ok: false, applied: false, code: "platform_operation_input_invalid" });
    await expect(review(request, dual)).rejects.toThrow("platform_operation_self_review_forbidden");
    await expect(review(request)).rejects.toThrow("platform_operation_input_invalid");
    expect(await a.platformBillingOperation.findUniqueOrThrow({ where: { id: pending.id } })).toEqual(pending);
    expect(await a.billingProduct.findUnique({ where: { code: request.productCode } })).toBeNull();
    for (const replayed of [false, true]) {
      await expect(apply({ ...approvePrice, decision: "reject" })).resolves.toMatchObject({
        ok: true, results: [{ operationId: pending.id, state: "rejected", replayed }] });
    }
  });

  it("retains historical open-ended approvals for exact replay, lookup and overlap detection", async () => {
    const request = publication(id("legacy"), 1, 0, null);
    // Seed the immutable links as recorded before new approvals required an end.
    const legacy = await a.platformBillingOperation.create({ data: { ...normalizePlatformOperation(ruling, request),
      workspaceId: reserved, kind: request.kind, draftedByUserId: maker, reviewedByUserId: checker, reviewedAt: new Date(),
      state: "applied", resultRef: randomUUID(), reviewEvidenceRef: approvePrice.reviewEvidenceRef, version: 2 } });
    const { priceVersion } = await a.$transaction(tx => publishPriceVersionInTransaction(tx, { ...request,
      actor: { type: "SYSTEM", ref: `platform-op:${legacy.id}` }, scopeKind: "workspace",
      unitPriceFenNumerator: BigInt(request.unitPriceFenNumerator), unitPriceDenominator: BigInt(request.unitPriceDenominator),
      effectiveFrom: instant(0), effectiveUntil: null }, legacy));
    const list = priceList(request);
    const { apply } = batch(list);
    const receipt = { ok: true, results: [{ operationId: legacy.id, state: "applied", replayed: true }] };
    await expect(apply()).resolves.toMatchObject(receipt);
    await expect(apply(approvePrice)).resolves.toMatchObject(receipt);
    await expect(apply({ ...approvePrice, reviewEvidenceRef: "review:other" })).resolves.toMatchObject({
      ok: false, stoppedAt: { code: "platform_operation_conflict" } });
    await expect(runPlatformBatch(a, { command: "price-check", listFile: "-", actorUserId: maker,
      at: instant(10 * day).toISOString(), quantity: "3" }, list)).resolves.toMatchObject({ ok: true, applied: false,
      price: { priceVersionId: legacy.resultRef, priceContentHash: priceVersion.contentHash, effectiveUntil: null, chargeFen: "26" } });
    await expect(draft({ ...request, effectiveUntil: instant(day).toISOString() })).rejects.toThrow("platform_operation_conflict");
    await expect(publish(publication(request.productCode, 2, day, 2 * day))).rejects.toThrow("price_window_overlap");
    expect(await a.platformBillingOperation.findUniqueOrThrow({ where: { id: legacy.id } })).toEqual(legacy);
    expect(await a.billingPriceVersion.findUniqueOrThrow({ where: { id: priceVersion.id } })).toEqual(priceVersion);
    expect(await a.auditLog.count({ where: { targetId: legacy.id } })).toBe(0);
  });

  it("cannot promote an estimate by changing its label, reusing its reference or matching its amount", async () => {
    const code = id("estimate");
    const requested = publication(code, 1, 0, day);
    const estimate = { ...requested, priceLabel: "planning_estimate_not_a_quote" } as const;
    await draft(estimate);
    await expect(review(requested)).rejects.toThrow("platform_operation_conflict");
    const planned = (await review(estimate)).operation;
    const old = await a.billingPriceVersion.findUniqueOrThrow({ where: { id: planned.resultRef! } });
    const relabelled = parseOperationList(Buffer.from(JSON.stringify({ evidenceRef: ruling, entries: [requested] })));
    await expect(runPlatformBatch(a, { command: "draft", listFile: "-", actorUserId: maker, apply: false, listSha: null,
      planSha: null, decision: null, reviewEvidenceRef: null, confirmEnforce: false }, relabelled))
      .resolves.toMatchObject({ ok: false, applied: false, code: "platform_operation_conflict" });
    await expect(readApprovedBillingPrice(a, lookup(code))).rejects.toThrow("price_version_not_effective");
    const other = { request: requested, evidenceRef: id("new-ruling") };
    await draftPlatformOperation(a, { ...other, actorUserId: maker });
    await expect(reviewPlatformOperation(a, { ...other, actorUserId: checker, reviewEvidenceRef: "review:synthetic",
      decision: "approve" })).rejects.toThrow("price_version_conflict");
    const second = { ...requested, version: 2, approvalRef: "approval:formal" };
    const formal = { request: second, evidenceRef: id("formal-ruling") };
    const approve = (actorUserId: string) => reviewPlatformOperation(a, { ...formal, actorUserId,
      decision: "approve", reviewEvidenceRef: "review:formal" });
    await draftPlatformOperation(a, { ...formal, actorUserId: maker });
    await expect(readApprovedBillingPrice(a, lookup(code))).rejects.toThrow("price_version_not_effective");
    await expect(approve(owner)).rejects.toThrow("platform_operation_forbidden");
    const approved = (await approve(checker)).operation;
    expect((await approve(checker)).replayed).toBe(true);
    await expect(readApprovedBillingPrice(a, lookup(code))).resolves.toMatchObject({ priceVersionId: approved.resultRef,
      version: 2, priceLabel: "approved_billing_price", approvalRef: second.approvalRef, evidenceRef: formal.evidenceRef,
      operationId: approved.id, reviewEvidenceRef: "review:formal", reviewedAt: approved.reviewedAt, chargeFen: BigInt(26) });
    await expect(readApprovedBillingPrice(a, { ...lookup(code), priceVersionId: old.id, priceContentHash: old.contentHash }))
      .rejects.toThrow("price_version_mismatch");
    expect(await a.billingPriceVersion.findUniqueOrThrow({ where: { id: old.id } })).toEqual(old);
    expect((await review(estimate)).replayed).toBe(true);
  });

  it("treats evidence references as opaque even when reused across versions, never as prior approval", async () => {
    const code = id("same-refs");
    const request = publication(code, 2, 0, day);
    const estimate = await publish({ ...request, version: 1, priceLabel: "planning_estimate_not_a_quote" });
    const { operation } = await draft(request);
    expect(operation.id).not.toBe(estimate.id);
    await expect(readApprovedBillingPrice(a, lookup(code))).rejects.toThrow("price_version_not_effective");
    const applied = (await review(request)).operation;
    expect(applied.resultRef).not.toBe(estimate.resultRef);
    await expect(readApprovedBillingPrice(a, lookup(code))).resolves.toMatchObject({ operationId: operation.id, version: 2,
      approvalRef: request.approvalRef, evidenceRef: estimate.evidenceRef, reviewEvidenceRef: estimate.reviewEvidenceRef });
  });

  it.each(["approve", "reject"] as const)("binds a repeated price %s decision to its original review evidence", async decision => {
    const request = publication(id(`retry-${decision}`), 1, 0, day);
    const list = parseOperationList(Buffer.from(JSON.stringify({ evidenceRef: ruling, entries: [request] })));
    const { operation } = await draft(request);
    const { apply } = batch(list);
    const args = { command: "review" as const, actorUserId: checker, decision, reviewEvidenceRef: "review:original" };
    const first = await apply(args);
    const original = await a.platformBillingOperation.findUniqueOrThrow({ where: { id: operation.id } });
    await expect(apply({ ...args, reviewEvidenceRef: "review:changed" })).resolves.toMatchObject({
      ok: false, stoppedAt: { code: "platform_operation_conflict" } });
    const receipt = { operationId: original.id, reviewEvidenceRef: args.reviewEvidenceRef };
    expect(first).toMatchObject({ ok: true, results: [{ ...receipt, replayed: false }] });
    await expect(apply(args)).resolves.toMatchObject({ ok: true, results: [{ ...receipt, replayed: true }] });
    expect(await a.platformBillingOperation.findUniqueOrThrow({ where: { id: original.id } })).toEqual(original);
    expect(await a.auditLog.count({ where: { targetId: original.id } })).toBe(2);
  });

  it("requires the applied operation, not a catalog actor, approval reference, draft or rejected decision", async () => {
    const code = id("rejected");
    const request = publication(code, 1, 0, day);
    const pending = (await draft(request)).operation;
    const catalog = { actor: { type: "SYSTEM" as const, ref: `platform-op:${pending.id}` }, productCode: code,
      version: 1, billingEventRef: request.billingEventRef, meterUnit: request.meterUnit, acceptanceRef: request.acceptanceRef,
      scopeKind: "workspace" as const, unitPriceFenNumerator: BigInt(17), unitPriceDenominator: BigInt(2),
      effectiveFrom: instant(0), effectiveUntil: instant(day), approvalRef: request.approvalRef };
    await expect(publishPriceVersion(a, { ...catalog, priceLabel: "approved_billing_price" })).rejects.toThrow("price_approval_required");
    await expect(a.$transaction(tx => publishPriceVersionInTransaction(tx, { ...catalog, priceLabel: "approved_billing_price" },
      pending))).rejects.toThrow("price_approval_required");
    await publishPriceVersion(a, catalog);
    await expect(readApprovedBillingPrice(a, lookup(code))).rejects.toThrow("price_version_not_effective");
    await review(request, checker, { decision: "reject" });
    await expect(review(request)).rejects.toThrow("platform_operation_not_pending");
    await expect(readApprovedBillingPrice(a, lookup(code))).rejects.toThrow("price_version_not_effective");
  });

  it("recomputes each line from its original version, refusing gaps, stale references and meter drift", async () => {
    const code = id("history");
    const first = await publish(publication(code, 1, 0, day));
    const before = await readApprovedBillingPrice(a, lookup(code, day - 1));
    const pin = { priceVersionId: before.priceVersionId, priceContentHash: before.priceContentHash };
    expect(before).toMatchObject({ priceVersionId: first.resultRef, version: 1, effectiveFrom: instant(0), effectiveUntil: instant(day),
      unitPriceFenNumerator: BigInt(17), unitPriceDenominator: BigInt(2), chargeFen: BigInt(26), acceptanceRef: "acceptance:readable" });
    const next = await publish({ ...publication(code, 2, day, 2 * day), unitPriceFenNumerator: "11", approvalRef: "approval:second" });
    await expect(readApprovedBillingPrice(b, { ...lookup(code, day - 1), ...pin })).resolves.toEqual(before);
    await expect(readApprovedBillingPrice(b, lookup(code, day))).resolves.toMatchObject({ priceVersionId: next.resultRef,
      version: 2, chargeFen: BigInt(17), approvalRef: "approval:second" });
    for (const offset of [-1, 2 * day]) {
      await expect(readApprovedBillingPrice(a, lookup(code, offset))).rejects.toThrow("price_version_not_effective");
    }
    await expect(readApprovedBillingPrice(a, { ...lookup(code, day), ...pin })).rejects.toThrow("price_version_mismatch");
    await expect(readApprovedBillingPrice(a, { ...lookup(code), ...pin, priceContentHash: "0".repeat(64) }))
      .rejects.toThrow("price_version_mismatch");
    for (const changed of [{ meterUnit: "page" }, { billingEventRef: "event:Parsed" }]) {
      await expect(readApprovedBillingPrice(a, { ...lookup(code), ...changed })).rejects.toThrow("price_meter_mismatch");
    }
    await expect(readApprovedBillingPrice(a, { ...lookup(code), at: new Date(NaN) })).rejects.toThrow("price_input_invalid");
    await expect(readApprovedBillingPrice(a, { ...lookup(code), quantity: BigInt(0) })).rejects.toThrow("price_input_invalid");
  });

  it("refuses expired, overlapping or incompatible approvals atomically and recovers with a corrected ruling", async () => {
    const code = id("windows");
    await publish(publication(code, 1, 0, day));
    const next = publication(code, 2, day, 6 * day);
    const bad = [
      [publication(code, 2, -3 * day, -2 * day), "price_version_not_effective"],
      [publication(code, 2, day - 1, 2 * day), "price_window_overlap"],
      [publication(code, 2, -1, day + 1), "price_window_overlap"],
      [{ ...next, meterUnit: "page" }, "price_meter_mismatch"],
      [{ ...next, billingEventRef: "event:other" }, "price_meter_mismatch"],
    ] as const;
    for (const [index, [request, failure]] of bad.entries()) {
      const common = { request, evidenceRef: id(`ruling-${index}`) };
      const pending = (await draftPlatformOperation(a, { ...common, actorUserId: maker })).operation;
      const check = { ...common, actorUserId: checker, reviewEvidenceRef: "review:synthetic" };
      await expect(reviewPlatformOperation(a, { ...check, decision: "approve" })).rejects.toThrow(failure);
      expect(await b.platformBillingOperation.findUniqueOrThrow({ where: { id: pending.id } }))
        .toMatchObject({ state: "drafted", resultRef: null });
      await reviewPlatformOperation(a, { ...check, decision: "reject" });
    }
    const second = await publish(next);
    await expect(readApprovedBillingPrice(a, lookup(code, day))).resolves.toMatchObject({ priceVersionId: second.resultRef });
    await expect(publish(publication(code, 3, 5 * day, 6 * day))).rejects.toThrow("price_window_overlap");
  });

  it("keeps a now-expired price available only for its original interval", async () => {
    const code = id("expired");
    const request = publication(code, 1, -4 * day, -2 * day);
    // One private connection simulates the original decision. Other clients keep the current DB clock.
    const pastUrl = new URL(url);
    pastUrl.searchParams.set("connection_limit", "1");
    const past = new PrismaClient({ datasources: { db: { url: pastUrl.toString() } } });
    try {
      await past.$executeRaw`SET timestamp = ${Math.floor(instant(-5 * day).getTime() / 1000)}`;
      await draft(request, maker, { client: past });
      await review(request, checker, { client: past });
    } finally { await past.$disconnect(); }
    await expect(readApprovedBillingPrice(b, lookup(code, -3 * day))).resolves.toMatchObject({ version: 1, chargeFen: BigInt(26) });
    await expect(readApprovedBillingPrice(a, { ...lookup(code), at: new Date() })).rejects.toThrow("price_version_not_effective");
  });

  it("refuses a competing interval committed after the third review established its repeatable-read snapshot", async () => {
    const code = id("race");
    await publish(publication(code, 1, 0, day));
    const product = await a.billingProduct.findUniqueOrThrow({ where: { code } });
    const second = publication(code, 2, day, 3 * day);
    const third = publication(code, 3, 2 * day, 4 * day);
    await draft(second);
    const pending = (await draft(third)).operation;
    const reviewThird = b.$transaction(async tx => {
      const versions = () => tx.billingPriceVersion.count({ where: { productId: product.id } });
      expect(await versions()).toBe(1);
      await review(second, checker, { client: a });
      expect(await versions()).toBe(1); // The ordinary read still cannot see the committed second version.
      // Run the production reviewer inside this same transaction. Let the refusal roll the whole transaction back.
      const client = { $transaction: <T>(body: (current: typeof tx) => Promise<T>) => body(tx) } as PrismaClient;
      return review(third, checker, { client });
    }, { isolationLevel: "RepeatableRead", timeout: 15000 });
    await expect(reviewThird).rejects.toMatchObject({ code: "price_window_overlap" });
    expect(pending.state).toBe("drafted");
    expect(await a.platformBillingOperation.findUniqueOrThrow({ where: { id: pending.id } })).toEqual(pending);
    expect(await a.billingPriceVersion.count({ where: { productId: product.id } })).toBe(2);
    await expect(readApprovedBillingPrice(a, lookup(code, 2 * day))).resolves.toMatchObject({ version: 2 });
  });

  it("rejects the wrong price-check version before pricing a quantity that would overflow at the newer rate", async () => {
    const code = id("overflow");
    const first = { ...publication(code, 1, 0, day), unitPriceFenNumerator: "1", unitPriceDenominator: "1" };
    const second = { ...publication(code, 2, day, 2 * day), unitPriceFenNumerator: "2", unitPriceDenominator: "1" };
    await publish(first);
    await publish(second);
    const check = (request: typeof first, offset: number) => {
      const list = parseOperationList(Buffer.from(JSON.stringify({ evidenceRef: ruling, entries: [request] })));
      return runPlatformBatch(a, { command: "price-check", listFile: "-", actorUserId: maker,
        at: instant(offset).toISOString(), quantity: "9007199254740991" }, list);
    };
    await expect(check(first, day)).resolves.toMatchObject({ ok: false, code: "price_version_mismatch" });
    await expect(check(second, day)).resolves.toMatchObject({ ok: false, code: "price_amount_out_of_range" });
    await expect(check(first, 0)).resolves.toMatchObject({ ok: true, price: { chargeFen: "9007199254740991" } });
  });

  it("checks one original approved list entry as a finance operator, without writing or disclosing a replacement rate", async () => {
    const code = id("operator");
    const entry = publication(code, 1, -day, day);
    const approved = await publish(entry);
    const check = (user: string, changes: object = {}) => {
      const list = parseOperationList(Buffer.from(JSON.stringify({ evidenceRef: ruling, entries: [{ ...entry, ...changes }] })));
      const args = parsePlatformBatchArgs(["--command=price-check", "--list-file=price.json", `--actor-user-id=${user}`,
        `--at=${instant(0).toISOString()}`, "--quantity=3"]);
      if ("invalid" in args) throw new Error(args.invalid);
      return runPlatformBatch(a, args, list);
    };
    const counts = () => Promise.all([a.platformBillingOperation.count(), a.billingPriceVersion.count(), a.auditLog.count()]);
    const initial = await counts();
    for (const user of [maker, checker]) {
      const result = await check(user);
      expect(JSON.parse(JSON.stringify(result))).toMatchObject({ ok: true, applied: false, price: { priceVersionId: approved.resultRef,
        priceContentHash: expect.stringMatching(/^[a-f0-9]{64}$/), operationId: approved.id, chargeFen: "26", quantity: "3" } });
    }
    await expect(check(owner)).resolves.toMatchObject({ ok: false, code: "platform_operation_forbidden" });
    await expect(check(maker, { unitPriceFenNumerator: "23" })).resolves.toMatchObject({ ok: false, code: "platform_operation_conflict" });
    await expect(check(maker, { priceLabel: "planning_estimate_not_a_quote" })).resolves.toMatchObject({ ok: false, code: "price_approval_required" });
    expect(await counts()).toEqual(initial);
    await expect(readApprovedBillingPrice(a, lookup(code, -day))).rejects.toThrow("price_approval_required");
  });

  /** Publishes a price (one product per call, shared event) and opens an active grant valid from `from` via the customer path. */
  async function grant(payerAccountId: string, product: string, from = Date.now() - day) {
    const { priceVersion } = await publishPriceVersion(a, { actor: { type: "SYSTEM", ref: "synthetic" }, productCode: `${product}-${run}`,
      version: 1, billingEventRef: `event:${run}`, meterUnit: "minute", acceptanceRef: "acceptance:synthetic", scopeKind: "workspace",
      unitPriceFenNumerator: BigInt(35), unitPriceDenominator: BigInt(1), effectiveFrom: new Date(Date.now() - day), effectiveUntil: null, approvalRef: ruling });
    const { grant: row } = await createSpendGrant(a, { actorUserId: owner, payerAccountId, priceVersionId: priceVersion.id, operationKey: product,
      evidenceRef: ruling, validFrom: new Date(from), validUntil: new Date(Date.now() + 2 * day),
      limits: { perChargeLimitFen: BigInt(100), dailyLimitFen: BigInt(100), monthlyLimitFen: BigInt(100) } });
    return changeSpendGrant(a, { actorUserId: owner, grantId: row.id, expectedVersion: 1, action: "activate", evidenceRef: ruling });
  }
  async function credit(payerAccountId: string, limitFen: number) {
    const { facility } = await proposeCreditFacility(a, { actorUserId: maker, payerAccountId, limitFen: BigInt(limitFen), validUntil: null,
      operationKey: `credit-${payerAccountId}`, evidenceRef: ruling });
    await changeCreditFacility(a, { actorUserId: checker, facilityId: facility.id, expectedVersion: 1, action: "approve", evidenceRef: ruling });
    await changeCreditFacility(a, { actorUserId: maker, facilityId: facility.id, expectedVersion: 2, action: "activate", evidenceRef: ruling });
  }

  it("switches off -> enforce only when confirmed twice, with exactly one usable grant and positive headroom; rolls back to shadow", async () => {
    const ws = await onboarded();
    await expect(draft(mode(ws, "off", "enforce"))).rejects.toThrow("platform_enforce_not_confirmed");
    await draft(mode(ws, "off", "enforce"), maker, { confirmEnforce: true });
    await expect(review(mode(ws, "off", "enforce"))).rejects.toThrow("platform_enforce_not_confirmed");
    const enforce = () => review(mode(ws, "off", "enforce"), checker, { confirmEnforce: true });
    await expect(enforce()).rejects.toThrow("enforce_grant_not_ready");
    const payerAccountId = (await payerOf(ws)).id;
    await grant(payerAccountId, "future", Date.now() + day); // active but not yet valid: quote would not find it
    await expect(enforce()).rejects.toThrow("enforce_grant_not_ready");
    await grant(payerAccountId, "usable");
    const second = await grant(payerAccountId, "second"); // two usable grants for one event and unit: quote finds none
    await expect(enforce()).rejects.toThrow("enforce_grant_not_ready");
    await changeSpendGrant(a, { actorUserId: owner, grantId: second.id, expectedVersion: second.version, action: "revoke", evidenceRef: ruling });
    await expect(enforce()).rejects.toThrow("enforce_headroom_insufficient"); // no wallet, no credit: enforce would stop it at once
    await credit(payerAccountId, 1000);
    expect((await payerOf(ws)).billingMode).toBe("off");
    await enforce();
    expect(await payerOf(ws)).toMatchObject({ billingMode: "enforce", version: 3 });
    await draft(mode(ws, "enforce", "shadow")); // recommended rollback; needs no confirmation, still maker + checker
    await review(mode(ws, "enforce", "shadow"));
    expect((await payerOf(ws)).billingMode).toBe("shadow");
    expect(await a.auditLog.count({ where: { workspaceId: ws, actionType: "BILLING_PAYER_MODE_CHANGED" } })).toBe(2);
    // Under the same ruling: back to enforce, then a second identical rollback must not replay as success.
    await draft(mode(ws, "shadow", "enforce"), maker, { confirmEnforce: true });
    await review(mode(ws, "shadow", "enforce"), checker, { confirmEnforce: true });
    await expect(draft(mode(ws, "enforce", "shadow"))).rejects.toThrow("platform_operation_stale_replay");
    await expect(review(mode(ws, "enforce", "shadow"))).rejects.toThrow("platform_operation_stale_replay"); // checker re-running the old list
    expect((await payerOf(ws)).billingMode).toBe("enforce");
  });

  it("nets held enforce reservations out of the headroom", async () => {
    const ws = await onboarded();
    const payerAccountId = (await payerOf(ws)).id;
    const usable = await grant(payerAccountId, "held");
    await credit(payerAccountId, 1000);
    await a.billingReservation.create({ data: { payerAccountId, idempotencyKey: "held-1", operationRef: "held-1", contentHash: "0".repeat(64),
      grantId: usable.id, grantVersion: usable.version, productId: usable.productId, priceVersionId: usable.priceVersionId,
      priceContentHash: "0".repeat(64), billingEventRef: `event:${run}`, meterUnit: "minute", quantity: BigInt(1), chargeFen: BigInt(1000),
      billingMode: "enforce", reservedAt: new Date(), dayKey: "2026-11-12", monthKey: "2026-11", createdBy: "synthetic",
      subjectWorkspaceId: ws, payerBindingId: "synthetic", payerBindingVersion: 1 } });
    await draft(mode(ws, "off", "enforce"), maker, { confirmEnforce: true });
    await expect(review(mode(ws, "off", "enforce"), checker, { confirmEnforce: true })).rejects.toThrow("enforce_headroom_insufficient");
  });

  it("refuses an approval once the workspace was rebound to another payer after the draft", async () => {
    const ws = await onboarded();
    const before = await payerOf(ws);
    await draft(mode(ws, "off", "shadow"));
    const bound = await a.payerScopeBinding.findFirstOrThrow({ where: { activeScopeRef: ws } });
    await revokeBinding(a, { actorUserId: owner, bindingId: bound.id, expectedVersion: bound.version, evidenceRef: ruling });
    const rebind = { actorUserId: maker, evidenceRef: `${ruling}-rebind`, request: onboard(ws) };
    await draftPlatformOperation(a, rebind);
    await reviewPlatformOperation(a, { ...rebind, actorUserId: checker, decision: "approve", reviewEvidenceRef: "review:synthetic" });
    const after = await payerOf(ws);
    await expect(review(mode(ws, "off", "shadow"))).rejects.toThrow("payer_unresolved");
    expect([await modeOfPayer(before.id), after.billingMode, (await payerOf(ws)).billingMode]).toEqual(["off", "off", "off"]);
  });

  it("applies the mode change as a CAS on the expected old mode at approval time", async () => {
    const ws = await onboarded();
    await expect(draft(mode(ws, "shadow", "off"))).rejects.toThrow("billing_mode_conflict"); // wrong old mode at draft
    await draft(mode(ws, "off", "shadow"));
    const payer = await payerOf(ws);
    await a.$executeRaw`UPDATE PayerAccount SET billingMode = 'enforce' WHERE id = ${payer.id}`; // concurrent change after draft
    await expect(review(mode(ws, "off", "shadow"))).rejects.toThrow("billing_mode_conflict");
    expect(await payerOf(ws)).toMatchObject({ billingMode: "enforce", version: payer.version });
    const pending = await a.platformBillingOperation.findFirstOrThrow({ where: { workspaceId: ws, kind: "billing_mode" } });
    expect(pending).toMatchObject({ state: "drafted", version: 1 }); // rolled back with the refused change, no audit
    expect(await a.auditLog.count({ where: { targetId: pending.id, actionType: { not: "BILLING_PLATFORM_OPERATION_DRAFTED" } } })).toBe(0);
    await expect(review(mode(ws, "off", "shadow"), checker, { decision: "reject" })).resolves.toMatchObject({ operation: { state: "rejected" } });
    // Two checkers' sessions approving one draft: exactly one applies.
    const step = mode(ws, "enforce", "shadow");
    await draft(step, maker);
    const results = await Promise.allSettled([checker, dual].flatMap(user => [a, b].map(client => review(step, user, { client }))));
    expect(results.filter(r => r.status === "fulfilled" && !r.value.replayed)).toHaveLength(1);
    expect((await payerOf(ws)).billingMode).toBe("shadow");
  });

  it("rolls the change and its audit back together when the transaction fails", async () => {
    const ws = await workspace();
    await draft(onboard(ws));
    const broken = { $transaction: (fn: Parameters<PrismaClient["$transaction"]>[0]) => a.$transaction(async tx => {
      await (fn as (t: typeof tx) => Promise<unknown>)(tx); throw new Error("synthetic_after_write_failure");
    }) } as unknown as PrismaClient;
    await expect(reviewPlatformOperation(broken, { actorUserId: checker, evidenceRef: ruling, request: onboard(ws), decision: "approve",
      reviewEvidenceRef: "review:synthetic" })).rejects.toThrow("synthetic_after_write_failure");
    expect(await a.payerAccount.count({ where: { governingWorkspaceId: ws } })).toBe(0);
    expect(await a.auditLog.count({ where: { workspaceId: ws, actionType: { not: "BILLING_PLATFORM_OPERATION_DRAFTED" } } })).toBe(0);
    expect((await a.platformBillingOperation.findFirstOrThrow({ where: { workspaceId: ws } })).state).toBe("drafted");
  });

  it("runs a list: dry run writes nothing, apply needs the list and plan sha, stops at a refusal and resumes idempotently", async () => {
    const [w1, w2, w3] = [await workspace(), await workspace(), await workspace()];
    const bytes = (entries: PlatformOperationRequest[]) => Buffer.from(JSON.stringify({ evidenceRef: ruling, entries }));
    const list = parseOperationList(bytes([onboard(w1), onboard(w2), onboard(w3)]));
    const { args, dryRun, apply } = batch(list);
    const dry = await dryRun();
    expect(dry).toMatchObject({ ok: true, applied: false, listSha: list.sha256, planSha: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(await a.platformBillingOperation.count({ where: { workspaceId: { in: [w1, w2, w3] } } })).toBe(0);
    expect(await runPlatformBatch(a, args({ listSha: "0".repeat(64), planSha: dry.planSha }), list)).toMatchObject({ ok: false, code: "list_sha_mismatch" });
    expect(await runPlatformBatch(a, args({ planSha: "0".repeat(64) }), list)).toMatchObject({ ok: false, code: "plan_sha_mismatch" });
    await a.$executeRaw`UPDATE Workspace SET status = 'SUSPENDED' WHERE id = ${w2}`;
    const stopped = await apply();
    expect(stopped).toMatchObject({ ok: false, stoppedAt: { index: 1, code: "workspace_unavailable" } });
    expect(stopped.results).toHaveLength(1);
    await a.$executeRaw`UPDATE Workspace SET status = 'ACTIVE' WHERE id = ${w2}`;
    expect(await runPlatformBatch(a, args({ planSha: dry.planSha }), list)).toMatchObject({ code: "plan_sha_mismatch" }); // state moved on
    const resumed = await apply();
    expect(resumed.ok && resumed.results?.map(row => row.replayed)).toEqual([true, false, false]);
    const reviewArgs = { command: "review" as const, actorUserId: checker, decision: "approve" as const, reviewEvidenceRef: "review:synthetic" };
    expect((await apply(reviewArgs)).ok).toBe(true);
    expect((await apply(reviewArgs)).results?.every(row => row.replayed && row.state === "applied")).toBe(true);
    const after = await dryRun();
    expect(after.plan?.map(row => [row.operationState, row.currentMode])).toEqual([["applied", "off"], ["applied", "off"], ["applied", "off"]]);
    expect(after.plan?.[0]).toMatchObject({ payerAccountId: (await payerOf(w1)).id, bindingId: expect.any(String) });
  });

  it("stops an apply whose workspace was rebound to another payer after the dry run", async () => {
    const ws = await onboarded();
    const list = parseOperationList(Buffer.from(JSON.stringify({ evidenceRef: `${ruling}-drift`, entries: [mode(ws, "off", "shadow")] })));
    const { args, dryRun } = batch(list);
    const dry = await dryRun();
    const bound = await a.payerScopeBinding.findFirstOrThrow({ where: { activeScopeRef: ws } });
    await revokeBinding(a, { actorUserId: owner, bindingId: bound.id, expectedVersion: bound.version, evidenceRef: ruling });
    const rebind = { actorUserId: maker, evidenceRef: `${ruling}-drift-rebind`, request: onboard(ws) };
    await draftPlatformOperation(a, rebind);
    await reviewPlatformOperation(a, { ...rebind, actorUserId: checker, decision: "approve", reviewEvidenceRef: "review:synthetic" });
    expect(await runPlatformBatch(a, args({ planSha: dry.planSha }), list))
      .toMatchObject({ ok: false, code: "plan_sha_mismatch" });
    expect(await a.platformBillingOperation.count({ where: { workspaceId: ws, kind: "billing_mode" } })).toBe(0);
  });

  // E1b: platform price publishing and spend grants. Placeholder price 35/1 fen per minute = 财模规划价 0.35 元/分钟 (规划试算价).
  const price = (version: number, extra: Partial<Record<string, unknown>> = {}) => ({ kind: "price_publish", productCode: `robot-call-${run}`,
    version, billingEventRef: "service-billing-event-v1:robot_call_minute", meterUnit: "minute", acceptanceRef: "acceptance:connected-call",
    unitPriceFenNumerator: "35", unitPriceDenominator: "1", effectiveFrom: "2026-11-01T00:00:00.000Z", effectiveUntil: null,
    approvalRef: "owner-ruling:planning-estimate-not-a-quote", priceLabel: "planning_estimate_not_a_quote", ...extra }) as PlatformOperationRequest;
  const grantFor = (workspaceId: string, priceVersion = 1, perChargeLimitFen = "3500") => ({ kind: "spend_grant", workspaceId,
    productCode: `robot-call-${run}`, priceVersion, validFrom: "2026-11-01T00:00:00.000Z", validUntil: "2027-11-01T00:00:00.000Z",
    perChargeLimitFen, dailyLimitFen: "5000000", monthlyLimitFen: "100000000" }) as PlatformOperationRequest;

  it("publishes a non-zero price version only through maker and a different checker, replaying", async () => {
    await expect(draft(price(1, { unitPriceFenNumerator: "0" }))).rejects.toThrow("price_zero_refused");
    await expect(draft(price(1), owner)).rejects.toThrow("platform_operation_forbidden");
    const drafted = await draft(price(1), dual);
    expect(drafted.operation).toMatchObject({ workspaceId: reserved, payerAccountId: null, state: "drafted" });
    await expect(review(price(1), dual)).rejects.toThrow("platform_operation_self_review_forbidden");
    expect(await a.billingProduct.count({ where: { code: `robot-call-${run}` } })).toBe(0);
    const applied = await review(price(1));
    const row = await a.billingPriceVersion.findUniqueOrThrow({ where: { id: applied.operation.resultRef! } });
    expect(row).toMatchObject({ version: 1, meterUnit: "minute", billingEventRef: "service-billing-event-v1:robot_call_minute",
      unitPriceFenNumerator: BigInt(35), unitPriceDenominator: BigInt(1), createdBy: `SYSTEM:platform-op:${applied.operation.id}` });
    expect((await review(price(1))).replayed).toBe(true);
    expect(await a.auditLog.count({ where: { targetId: applied.operation.id, workspaceId: reserved } })).toBe(2);
  });

  it("opens a spend grant (create, set_limits, activate) for a platform-onboarded payer, one open grant per product", async () => {
    const ws = await onboarded();
    await expect(draft(grantFor(ws, 9))).resolves.toMatchObject({ replayed: false });
    await expect(review(grantFor(ws, 9))).rejects.toThrow("price_version_unavailable");
    await draft(grantFor(ws, 1, "0"));
    await expect(review(grantFor(ws, 1, "0"))).rejects.toThrow("grant_limits_zero");
    expect(await a.spendGrant.count({ where: { payerAccountId: (await payerOf(ws)).id } })).toBe(0); // rolled back with the refusal
    const other = await onboarded();
    await draft(grantFor(other));
    await expect(review(grantFor(other), owner)).rejects.toThrow("platform_operation_forbidden");
    const applied = await review(grantFor(other));
    const grant = await a.spendGrant.findUniqueOrThrow({ where: { id: applied.operation.resultRef! } });
    expect(grant).toMatchObject({ state: "active", version: 3, perChargeLimitFen: BigInt(3500), createdByUserId: checker, evidenceRef: ruling,
      payerAccountId: (await payerOf(other)).id });
    const steps = await a.auditLog.findMany({ where: { workspaceId: other, targetId: grant.id }, select: { actionType: true } });
    expect(steps.map(step => step.actionType).sort()).toEqual(["BILLING_SPEND_GRANT_ACTIVATE", "BILLING_SPEND_GRANT_CREATED",
      "BILLING_SPEND_GRANT_SET_LIMITS"]);
    // The platform authority inside price-grants re-checks the checker grant itself; a maker or customer OWNER is refused there.
    for (const actorUserId of [maker, owner]) {
      await expect(a.$transaction(tx => createSpendGrantInTransaction(tx, { actorUserId, payerAccountId: grant.payerAccountId,
        priceVersionId: grant.priceVersionId, operationKey: `direct-${actorUserId}`, evidenceRef: ruling, validFrom: new Date("2026-11-01T00:00:00Z"),
        validUntil: new Date("2027-11-01T00:00:00Z") }, "platform_checker"))).rejects.toThrow("grant_forbidden");
    }
    await draft(price(2, { unitPriceFenNumerator: "40" }));
    await review(price(2, { unitPriceFenNumerator: "40" }));
    await draft(grantFor(other, 2));
    await expect(review(grantFor(other, 2))).rejects.toThrow("grant_active_exists");
  });

  it("runs a price-and-grant list with the label and price shown, resuming idempotently", async () => {
    const [w1, w2] = [await onboarded(), await onboarded()];
    const bytes = Buffer.from(JSON.stringify({ evidenceRef: `${ruling}-list`, entries: [price(3, { unitPriceFenNumerator: "45" }), grantFor(w1, 3), grantFor(w2, 3)] }));
    const list = parseOperationList(bytes);
    const { dryRun, apply } = batch(list);
    const dry = await dryRun();
    expect(dry.plan?.[0]).toMatchObject({ priceNotice: "规划试算价，不作为报价", operationState: null, payerAccountId: null });
    expect(dry.plan?.[1]).toMatchObject({ limitUnits: null, priceContentHash: null, payerAccountId: (await payerOf(w1)).id }); // price 3 not yet published
    expect((await apply()).ok).toBe(true);
    const reviewArgs = { command: "review" as const, actorUserId: checker, decision: "approve" as const, reviewEvidenceRef: "review:synthetic" };
    expect((await apply(reviewArgs)).results?.map(row => row.state)).toEqual(["applied", "applied", "applied"]);
    expect((await apply(reviewArgs)).results?.every(row => row.replayed)).toBe(true);
    const after = await dryRun();
    expect(after.plan?.[1]).toMatchObject({ limitUnits: { meterUnit: "minute", perCharge: "77", daily: "111111", monthly: "2222222" },
      priceContentHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
    for (const ws of [w1, w2]) expect(await a.spendGrant.count({ where: { payerAccountId: (await payerOf(ws)).id, state: "active" } })).toBe(1);
  });
});
