import { MembershipStatus, WorkspaceRole } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Governance CLI runner against real services and an isolated MySQL database. Nothing is mocked:
 * membership, binding, stop/resume and audit checks are the real ones.
 *
 *   CAIO_OPERATOR_DATABASE_URL=<disposable helm_caio_operator_* db url> DATABASE_URL=<same url> \
 *     npx vitest run lib/caio-operator/governance-operator.mysql.test.ts --config vitest.public.config.ts
 */

import { db } from "@/lib/db";
import {
  confirmDataAssetInventory,
  createDataAssetCatalogEntry,
} from "@/lib/stage1-owner-loop/data-asset-catalog.service";
import { createEnterpriseObservationProgram } from "@/lib/stage1-owner-loop/observation.service";

import { runCaioGovernanceOperation, type CaioGovernanceOperationKey } from "./governance-operator";

const integrationDatabaseUrl = process.env.CAIO_OPERATOR_DATABASE_URL;
const describeMysql = integrationDatabaseUrl ? describe.sequential : describe.skip;
const suffix = `${process.pid}-${Date.now()}`;
const CEO_REF = "ceo-operator-it";
const GUARDIAN_REF = "guardian-operator-it";

function seconds(ms: number) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/u, "Z");
}

describeMysql("CAIO governance CLI runner with an isolated MySQL database", () => {
  let workspaceId = "";
  let ownerId = "";
  let guardianId = "";
  let reviewerId = "";

  const run = (operation: CaioGovernanceOperationKey, actorUserId: string, rawInput: unknown, apply = true) =>
    runCaioGovernanceOperation({ operation, workspaceId, actorUserId, rawInput, apply });
  const auditCount = (actionType: string) => db.auditLog.count({ where: { workspaceId, actionType } });

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== integrationDatabaseUrl) {
      throw new Error("DATABASE_URL must equal CAIO_OPERATOR_DATABASE_URL for the isolated integration test.");
    }
    // Disposable databases only: rows are retained (append-only evidence, per-run suffixes).
    const databaseName = new URL(integrationDatabaseUrl ?? "").pathname.replace(/^\//u, "");
    if (!databaseName.startsWith("helm_caio_operator_")) {
      throw new Error("CAIO_OPERATOR_DATABASE_URL must name a disposable helm_caio_operator_* database.");
    }
    const workspace = await db.workspace.create({ data: { name: `CAIO governance ${suffix}`, slug: `caio-governance-${suffix}` } });
    workspaceId = workspace.id;
    const makeMember = async (label: string, role: WorkspaceRole) => {
      const user = await db.user.create({ data: { email: `caio-governance-${label}-${suffix}@example.com`, name: `CAIO ${label}` } });
      await db.membership.create({ data: { workspaceId, userId: user.id, role, status: MembershipStatus.ACTIVE } });
      return user.id;
    };
    ownerId = await makeMember("owner", WorkspaceRole.OWNER);
    guardianId = await makeMember("guardian", WorkspaceRole.ADMIN);
    reviewerId = await makeMember("reviewer", WorkspaceRole.REVIEWER);
  });

  afterAll(async () => {
    // Same retention rule as the other CAIO isolated suites: governance and audit rows are kept.
    await db.$disconnect();
  });

  it("refuses a non-owner registration and writes nothing without --apply", async () => {
    const binding = { userId: reviewerId, principalRef: "reviewer-self", principalKind: "ceo", evidenceRef: `evidence-${suffix}` };
    await expect(run("registerPrincipalBinding", reviewerId, binding)).resolves.toMatchObject({ ok: false, code: "not_owner" });
    await expect(run("registerPrincipalBinding", ownerId, binding, false)).resolves.toEqual({ ok: true, value: { validated: true } });
    expect(await auditCount("CAIO_PRINCIPAL_BINDING_REGISTERED")).toBe(0);
    expect(await db.caioPrincipalBinding.count({ where: { workspaceId } })).toBe(0);
  });

  it("runs the governance loop: owner registers, CEO activates, a non-owner guardian stops, only the CEO resumes", async () => {
    await expect(run("registerPrincipalBinding", ownerId, {
      userId: ownerId, principalRef: CEO_REF, principalKind: "ceo", evidenceRef: `binding-ceo-${suffix}`,
    })).resolves.toMatchObject({ ok: true });
    await expect(run("registerPrincipalBinding", ownerId, {
      userId: guardianId, principalRef: GUARDIAN_REF, principalKind: "guardian", evidenceRef: `binding-guardian-${suffix}`,
    })).resolves.toMatchObject({ ok: true });
    expect(await auditCount("CAIO_PRINCIPAL_BINDING_REGISTERED")).toBe(2);

    const now = Date.now();
    const draft = await run("createMandateDraft", ownerId, {
      caioRef: "caio-operator-it", ceoRef: CEO_REF, stage: "observe", stageDecisionRef: `stage-decision-${suffix}`,
      objectiveRefs: ["objective:operator-it"], scopeRefs: ["scope:observe-readouts"],
      grantBasisRefs: [`caio-mandate-grant:${CEO_REF}:issuance-${suffix}`], reservedMatterRefs: ["reserved:legal"],
      humanResponsePolicyRef: "policy:human-response-v1", accountabilityAnchorRefs: ["anchor:ceo"],
      guardianStopRefs: [GUARDIAN_REF], validFrom: seconds(now - 60_000), validUntil: seconds(now + 86_400_000),
      inFlightDisposition: "freeze", auditRefs: [`audit:operator-it-${suffix}`],
    });
    expect(draft).toMatchObject({ ok: true, value: { status: "draft" } });
    const mandateRecordId = (draft as { value: { mandateId: string } }).value.mandateId;
    expect(mandateRecordId).toMatch(/\S/);

    await expect(run("activateMandate", ownerId, { actorCeoRef: CEO_REF, mandateRecordId }))
      .resolves.toMatchObject({ ok: true, value: { status: "active" } });

    // The guardian is ADMIN, not OWNER, and must still be able to stop.
    const stop = await run("recordGuardianStop", guardianId, {
      guardianRef: GUARDIAN_REF, mandateRecordId, reason: "operator integration stop", auditRefs: [`audit:stop-${suffix}`],
    });
    expect(stop).toMatchObject({ ok: true, value: { "mandate.status": "suspended" } });
    const stopRecordId = (stop as { value: Record<string, string> }).value["stop.stopId"];
    expect(stopRecordId).toMatch(/\S/);

    // A guardian can never resume, even by naming the CEO ref.
    await expect(run("resumeGuardianStop", guardianId, { actorCeoRef: CEO_REF, stopRecordId }))
      .resolves.toMatchObject({ ok: false, code: "governance_rejected" });

    await expect(run("resumeGuardianStop", ownerId, { actorCeoRef: CEO_REF, stopRecordId })).resolves.toMatchObject({ ok: true });
    await expect(run("revokeMandate", ownerId, { actorCeoRef: CEO_REF, mandateRecordId })).resolves.toMatchObject({ ok: true });
  });

  it("reads one asset's inventory confirmation read-only, with the console's authority and no write", async () => {
    const catalogInput = (key: string, actorUserId: string, targetWorkspaceId: string) => ({
      workspaceId: targetWorkspaceId, actorUserId, actorName: "CAIO owner", assetKey: `${key}-${suffix}`,
      sourceSystemRef: "system:operator-it", displayName: "Operator IT asset", sourceKind: "relational_database",
      businessDomain: "operations", businessOwnerRef: "owner:operations", purpose: "Observe aggregate activity",
      scopeRefs: ["scope:workspace"], recommendedAccessMode: "read_only_replica" as const, retentionDays: 90,
      freshnessSlaMinutes: 10, residencyRequirements: ["domestic"], blindSpots: [], blockerCodes: [],
      riskOwnerRef: null, nextReviewAt: null, evidenceRefs: [`evidence:${key}-${suffix}`],
    });
    const created = await createDataAssetCatalogEntry(catalogInput("cli-read", ownerId, workspaceId));
    const assetId = (created as { id: string }).id;
    const read = (actorUserId: string, rawInput: unknown) =>
      runCaioGovernanceOperation({ operation: "readAssetInventoryConfirmation", workspaceId, actorUserId, rawInput, apply: false });
    const auditsBefore = await db.auditLog.count({ where: { workspaceId } });

    await expect(read(ownerId, { assetId })).resolves.toEqual({
      ok: true, value: { assetId, inventoryStatus: "INVENTORIED", version: 1 },
    });
    await confirmDataAssetInventory({
      workspaceId, assetId, expectedVersion: 1, reason: "Owner reviewed", evidenceRefs: [`evidence:cli-${suffix}`],
      actorName: "CAIO owner", actorUserId: ownerId,
    });
    await expect(read(ownerId, { assetId })).resolves.toEqual({
      ok: true, value: { assetId, inventoryStatus: "CONFIRMED", version: 1 },
    });

    // Not the owner: refused before the read. An ADMIN (the guardian here) is not the owner either.
    await expect(read(reviewerId, { assetId })).resolves.toMatchObject({ ok: false, code: "not_owner" });
    await expect(read(guardianId, { assetId })).resolves.toMatchObject({ ok: false, code: "not_owner" });

    // Another workspace's asset reads exactly like a missing one.
    const other = await db.workspace.create({ data: { name: `CAIO governance other ${suffix}`, slug: `caio-governance-other-${suffix}` } });
    const otherOwner = await db.user.create({ data: { email: `caio-governance-other-${suffix}@example.com`, name: "Other owner" } });
    await db.membership.create({ data: { workspaceId: other.id, userId: otherOwner.id, role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE } });
    const foreign = await createDataAssetCatalogEntry(catalogInput("cli-foreign", otherOwner.id, other.id));
    const foreignId = (foreign as { id: string }).id;
    const crossed = await read(ownerId, { assetId: foreignId });
    expect(crossed).toMatchObject({ ok: false, code: "not_found" });
    expect(JSON.stringify(crossed)).not.toContain(foreignId);
    await expect(read(ownerId, { assetId: `missing-${suffix}` })).resolves.toMatchObject({ ok: false, code: "not_found" });

    // Only the explicit confirmation above wrote an audit row; the reads wrote none.
    expect(await db.auditLog.count({ where: { workspaceId } })).toBe(auditsBefore + 1);
  });

  it("confirms and withdraws one asset through the CLI with the console's authority, one closed code per refusal", async () => {
    const catalog = async (key: string, targetWorkspaceId: string, actorUserId: string) => (await createDataAssetCatalogEntry({
      workspaceId: targetWorkspaceId, actorUserId, actorName: "CAIO owner", assetKey: `${key}-${suffix}`,
      sourceSystemRef: "system:operator-it", displayName: "Operator IT asset", sourceKind: "relational_database",
      businessDomain: "operations", businessOwnerRef: "owner:operations", purpose: "Observe aggregate activity",
      scopeRefs: ["scope:workspace"], recommendedAccessMode: "read_only_replica" as const, retentionDays: 90,
      freshnessSlaMinutes: 10, residencyRequirements: ["domestic"], blindSpots: [], blockerCodes: [],
      riskOwnerRef: null, nextReviewAt: null, evidenceRefs: [`evidence:${key}-${suffix}`],
    })) as { id: string; version: number };
    const stored = (id: string) => db.dataAssetCatalogEntry.findUniqueOrThrow({ where: { id }, select: { inventoryStatus: true, version: true } });
    const confirms = () => auditCount("DATA_ASSET_INVENTORY_CONFIRMED");
    const withdrawals = () => auditCount("DATA_ASSET_INVENTORY_CONFIRMATION_WITHDRAWN");
    // The workspace is shared with the cases above, so audit counts are taken relative to here.
    const confirmsBefore = await confirms();
    const withdrawalsBefore = await withdrawals();
    const asset = await catalog("cli-confirm", workspaceId, ownerId);
    const request = { assetId: asset.id, expectedVersion: asset.version, reason: "Owner reviewed via the CLI",
      evidenceRefs: [`evidence:cli-confirm-${suffix}`] };

    // Validate only, a non-owner, an ADMIN, an OWNER whose membership is not ACTIVE and an unregistered field:
    // nothing is written.
    await expect(run("confirmCatalogInventory", ownerId, request, false)).resolves.toEqual({ ok: true, value: { validated: true } });
    await expect(run("confirmCatalogInventory", reviewerId, request)).resolves.toMatchObject({ ok: false, code: "not_owner" });
    await expect(run("confirmCatalogInventory", guardianId, request)).resolves.toMatchObject({ ok: false, code: "not_owner" });
    const invited = await db.user.create({ data: { email: `caio-governance-invited-${suffix}@example.com`, name: "Invited owner" } });
    await db.membership.create({ data: { workspaceId, userId: invited.id, role: WorkspaceRole.OWNER, status: MembershipStatus.INVITED } });
    await expect(run("confirmCatalogInventory", invited.id, request)).resolves.toMatchObject({ ok: false, code: "not_owner" });
    const smuggled = await run("confirmCatalogInventory", ownerId, { ...request, workspaceId: "smuggled-workspace" });
    expect(smuggled).toMatchObject({ ok: false, code: "input_invalid" });
    expect(JSON.stringify(smuggled)).not.toMatch(/smuggled-workspace|Owner reviewed/u);
    expect(await confirms()).toBe(confirmsBefore);
    expect(await stored(asset.id)).toEqual({ inventoryStatus: "INVENTORIED", version: asset.version });

    // The owner confirms; a repeat and a stale version are refused; the version never moves.
    await expect(run("confirmCatalogInventory", ownerId, request)).resolves.toEqual({
      ok: true, value: { id: asset.id, inventoryStatus: "CONFIRMED", version: asset.version },
    });
    await expect(run("confirmCatalogInventory", ownerId, request)).resolves.toMatchObject({ ok: false, code: "already_confirmed" });
    await expect(run("confirmCatalogInventory", ownerId, { ...request, expectedVersion: asset.version + 1 }))
      .resolves.toMatchObject({ ok: false, code: "version_conflict" });
    expect(await confirms()).toBe(confirmsBefore + 1);
    const [audit] = await db.auditLog.findMany({
      where: { workspaceId, actionType: "DATA_ASSET_INVENTORY_CONFIRMED", targetId: asset.id }, select: { payload: true, actor: true },
    });
    expect(audit.actor).toBe("CAIO owner");
    expect(audit.payload).not.toContain("Owner reviewed");
    expect(audit.payload).not.toContain("evidence:cli-confirm");
    expect(await stored(asset.id)).toEqual({ inventoryStatus: "CONFIRMED", version: asset.version });

    // The owner withdraws; a second withdrawal finds no confirmation.
    await expect(run("withdrawCatalogInventoryConfirmation", ownerId, { ...request, reason: "Owner withdrew via the CLI" }))
      .resolves.toEqual({ ok: true, value: { id: asset.id, inventoryStatus: "INVENTORIED", version: asset.version } });
    await expect(run("withdrawCatalogInventoryConfirmation", ownerId, request)).resolves.toMatchObject({ ok: false, code: "not_confirmed" });
    expect(await withdrawals()).toBe(withdrawalsBefore + 1);
    expect(await stored(asset.id)).toEqual({ inventoryStatus: "INVENTORIED", version: asset.version });

    // An excluded asset cannot be confirmed (the fixture sets the stored state directly).
    const excluded = await catalog("cli-excluded", workspaceId, ownerId);
    await db.dataAssetCatalogEntry.update({ where: { id: excluded.id }, data: { inventoryStatus: "EXCLUDED" } });
    await expect(run("confirmCatalogInventory", ownerId, { ...request, assetId: excluded.id, expectedVersion: excluded.version }))
      .resolves.toMatchObject({ ok: false, code: "not_inventoried" });
    expect(await stored(excluded.id)).toEqual({ inventoryStatus: "EXCLUDED", version: excluded.version });

    // Another workspace's asset is refused exactly like a missing one and stays untouched.
    const other = await db.workspace.create({ data: { name: `CAIO governance confirm other ${suffix}`, slug: `caio-governance-confirm-other-${suffix}` } });
    const otherOwner = await db.user.create({ data: { email: `caio-governance-confirm-other-${suffix}@example.com`, name: "Other owner" } });
    await db.membership.create({ data: { workspaceId: other.id, userId: otherOwner.id, role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE } });
    const foreign = await catalog("cli-confirm-foreign", other.id, otherOwner.id);
    const crossed = await run("confirmCatalogInventory", ownerId, { ...request, assetId: foreign.id, expectedVersion: foreign.version });
    expect(crossed).toMatchObject({ ok: false, code: "not_found" });
    expect(JSON.stringify(crossed)).not.toContain(foreign.id);
    expect(await stored(foreign.id)).toEqual({ inventoryStatus: "INVENTORIED", version: foreign.version });
    expect(await db.auditLog.count({ where: { workspaceId: other.id, actionType: { startsWith: "DATA_ASSET_INVENTORY_" } } })).toBe(0);
    expect(await confirms()).toBe(confirmsBefore + 1);
  });

  it("lists observation programs read-only, expired ones included, with the console's authority and no write", async () => {
    const day = 86_400_000;
    const program = (label: string, startsAt: number, expiresAt: number) => createEnterpriseObservationProgram({
      workspaceId, purpose: `Observe operations (${label})`, scopeRefs: ["scope:workspace"], dataCategories: ["operations_aggregate"],
      startsAt: new Date(startsAt), expiresAt: new Date(expiresAt), retentionDays: 90,
      authorizationRef: `authorization:cli-${label}-${suffix}`, actorName: "CAIO owner", actorUserId: ownerId,
    });
    const now = Date.now();
    const expired = await program("expired", now - 10 * day, now - day);
    const active = await program("active", now - day, now + 30 * day);
    const list = (actorUserId: string, rawInput: unknown = {}) =>
      runCaioGovernanceOperation({ operation: "readObservationPrograms", workspaceId, actorUserId, rawInput, apply: false });
    const auditsBefore = await db.auditLog.count({ where: { workspaceId } });

    const result = await list(ownerId);
    expect(result.ok).toBe(true);
    const value = (result as { value: Record<string, unknown> }).value;
    const rows = Array.from({ length: Number(value.itemCount) }, (_, index) => ({
      programId: value[`items.${index}.programId`], state: value[`items.${index}.state`],
      version: value[`items.${index}.version`], expiresAt: value[`items.${index}.expiresAt`],
    }));
    // Latest expiry first, as the owner readout lists them; nothing was cut.
    expect(rows).toEqual([
      { programId: active.id, state: "active", version: 1, expiresAt: active.expiresAt.toISOString() },
      { programId: expired.id, state: "expired", version: 1, expiresAt: expired.expiresAt.toISOString() },
    ]);
    expect(value).toMatchObject({ itemCount: 2, totalCount: 2, truncated: false });
    // Only whitelisted per-row fields and the three listing keys leave the server.
    expect(Object.keys(value).every((key) => ["itemCount", "totalCount", "truncated"].includes(key)
      || /^items\.\d+\.(programId|status|state|version|expiresAt)$/u.test(key)))
      .toBe(true);

    await expect(list(reviewerId)).resolves.toMatchObject({ ok: false, code: "not_owner" });
    await expect(list(guardianId)).resolves.toMatchObject({ ok: false, code: "not_owner" });
    await expect(list(ownerId, { workspaceId: "other" })).resolves.toMatchObject({ ok: false, code: "input_invalid" });

    // Another workspace's programs never appear.
    const other = await db.workspace.create({ data: { name: `CAIO governance programs other ${suffix}`, slug: `caio-governance-programs-other-${suffix}` } });
    const otherOwner = await db.user.create({ data: { email: `caio-governance-programs-other-${suffix}@example.com`, name: "Other owner" } });
    await db.membership.create({ data: { workspaceId: other.id, userId: otherOwner.id, role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE } });
    const foreign = await createEnterpriseObservationProgram({
      workspaceId: other.id, purpose: "Observe operations (foreign)", scopeRefs: ["scope:workspace"], dataCategories: ["operations_aggregate"],
      startsAt: new Date(now - day), expiresAt: new Date(now + day), retentionDays: 90,
      authorizationRef: `authorization:cli-foreign-${suffix}`, actorName: "Other owner", actorUserId: otherOwner.id,
    });
    expect(JSON.stringify(await list(ownerId))).not.toContain(foreign.id);

    // Program creation audits only; the reads wrote nothing.
    expect(await db.auditLog.count({ where: { workspaceId } })).toBe(auditsBefore);
  });

  it("lists at most 50 programs, latest expiry first and equal expiries by ID, and reports the rest as truncated", async () => {
    // A workspace of its own, so the count is exact.
    const own = await db.workspace.create({ data: { name: `CAIO governance many ${suffix}`, slug: `caio-governance-many-${suffix}` } });
    const owner = await db.user.create({ data: { email: `caio-governance-many-${suffix}@example.com`, name: "Many owner" } });
    await db.membership.create({ data: { workspaceId: own.id, userId: owner.id, role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE } });
    const day = 86_400_000;
    const now = Date.now();
    // 53 programs over 10 expiry times, so every time is shared and one shared time straddles the 50-row cut.
    const created: Array<{ id: string; expiresAt: Date }> = [];
    for (let index = 0; index < 53; index += 1) {
      const program = await createEnterpriseObservationProgram({
        workspaceId: own.id, purpose: `Observe operations (many ${index})`, scopeRefs: ["scope:workspace"],
        dataCategories: ["operations_aggregate"], startsAt: new Date(now - day), expiresAt: new Date(now + (1 + (index % 10)) * day),
        retentionDays: 90, authorizationRef: `authorization:cli-many-${index}-${suffix}`, actorName: "Many owner", actorUserId: owner.id,
      });
      created.push({ id: program.id, expiresAt: program.expiresAt });
    }
    const byExpiryThenId = [...created].sort((left, right) =>
      right.expiresAt.getTime() - left.expiresAt.getTime() || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));

    const result = await runCaioGovernanceOperation({
      operation: "readObservationPrograms", workspaceId: own.id, actorUserId: owner.id, rawInput: {}, apply: false,
    });
    expect(result.ok).toBe(true);
    const value = (result as { value: Record<string, unknown> }).value;
    expect(value).toMatchObject({ itemCount: 50, totalCount: 53, truncated: true });
    const listed = Array.from({ length: 50 }, (_, index) => ({
      id: value[`items.${index}.programId`], expiresAt: value[`items.${index}.expiresAt`],
    }));
    expect(listed).toEqual(byExpiryThenId.slice(0, 50).map((program) => ({ id: program.id, expiresAt: program.expiresAt.toISOString() })));
    expect(value["items.50.programId"]).toBeUndefined();
  });

  // Last in the suite: the programs it creates would otherwise show up in the shared workspace's listing above.
  it("renews one program through the CLI with the console's authority and CAS, one closed code per refusal", async () => {
    const day = 86_400_000;
    const now = Date.now();
    const program = (label: string, targetWorkspaceId: string, actorUserId: string, startsAt: number, expiresAt: number) =>
      createEnterpriseObservationProgram({
        workspaceId: targetWorkspaceId, purpose: `Observe operations (${label})`, scopeRefs: ["scope:workspace"],
        dataCategories: ["operations_aggregate"], startsAt: new Date(startsAt), expiresAt: new Date(expiresAt), retentionDays: 90,
        authorizationRef: `authorization:cli-renew-${label}-${suffix}`, actorName: "CAIO owner", actorUserId,
      });
    const renewals = () => auditCount("ENTERPRISE_OBSERVATION_RENEWED");
    const before = await renewals();
    const own = await program("own", workspaceId, ownerId, now - day, now + 30 * day);
    const request = {
      programId: own.id, expectedAuthorizationVersion: own.authorizationVersion, expectedExpiresAt: own.expiresAt.toISOString(),
      expiresAt: new Date(now + 365 * day).toISOString(), reason: "Owner renewed via the CLI",
    };
    const stored = (id: string) => db.enterpriseObservationProgram.findUniqueOrThrow({
      where: { id }, select: { expiresAt: true, authorizationVersion: true, status: true },
    });

    // Validate only, a non-owner, an ADMIN and an unregistered field: nothing is written.
    await expect(run("renewObservationProgram", ownerId, request, false)).resolves.toEqual({ ok: true, value: { validated: true } });
    await expect(run("renewObservationProgram", reviewerId, request)).resolves.toMatchObject({ ok: false, code: "not_owner" });
    await expect(run("renewObservationProgram", guardianId, request)).resolves.toMatchObject({ ok: false, code: "not_owner" });
    const smuggled = await run("renewObservationProgram", ownerId, { ...request, workspaceId: "smuggled-workspace" });
    expect(smuggled).toMatchObject({ ok: false, code: "input_invalid" });
    expect(JSON.stringify(smuggled)).not.toMatch(/smuggled-workspace|Owner renewed/u);
    // Past the horizon cap: refused under the lock, nothing written.
    await expect(run("renewObservationProgram", ownerId, { ...request, expiresAt: new Date(now + 3_661 * day).toISOString() }))
      .resolves.toMatchObject({ ok: false, code: "observation_rejected" });
    expect(await renewals()).toBe(before);
    expect(await stored(own.id)).toEqual({ expiresAt: own.expiresAt, authorizationVersion: 1, status: "ACTIVE" });

    // The owner renews in place; the same request again holds a stale expiry.
    await expect(run("renewObservationProgram", ownerId, request)).resolves.toEqual({
      ok: true, value: { id: own.id, status: "ACTIVE", expiresAt: request.expiresAt },
    });
    await expect(run("renewObservationProgram", ownerId, request)).resolves.toMatchObject({ ok: false, code: "observation_conflict" });
    expect(await renewals()).toBe(before + 1);
    expect(await stored(own.id)).toEqual({ expiresAt: new Date(request.expiresAt), authorizationVersion: 1, status: "ACTIVE" });
    const [audit] = await db.auditLog.findMany({
      where: { workspaceId, actionType: "ENTERPRISE_OBSERVATION_RENEWED", targetId: own.id }, select: { payload: true, actor: true },
    });
    expect(audit.actor).toBe("CAIO owner");
    expect(JSON.parse(audit.payload)).toMatchObject({ reasonLength: "Owner renewed via the CLI".length, authorizationVersion: 1 });
    expect(audit.payload).not.toContain("Owner renewed");

    // An expired program needs a new program, not a renewal.
    const lapsed = await program("lapsed", workspaceId, ownerId, now - 10 * day, now - day);
    await expect(run("renewObservationProgram", ownerId, {
      ...request, programId: lapsed.id, expectedExpiresAt: lapsed.expiresAt.toISOString(),
    })).resolves.toMatchObject({ ok: false, code: "observation_denied" });
    expect(await stored(lapsed.id)).toEqual({ expiresAt: lapsed.expiresAt, authorizationVersion: 1, status: "ACTIVE" });

    // Another workspace's program is refused like a missing one, without naming it.
    const other = await db.workspace.create({ data: { name: `CAIO governance renew other ${suffix}`, slug: `caio-governance-renew-other-${suffix}` } });
    const otherOwner = await db.user.create({ data: { email: `caio-governance-renew-other-${suffix}@example.com`, name: "Other owner" } });
    await db.membership.create({ data: { workspaceId: other.id, userId: otherOwner.id, role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE } });
    const foreign = await program("foreign", other.id, otherOwner.id, now - day, now + 30 * day);
    const crossed = await run("renewObservationProgram", ownerId, {
      ...request, programId: foreign.id, expectedExpiresAt: foreign.expiresAt.toISOString(),
    });
    expect(crossed).toMatchObject({ ok: false, code: "observation_denied" });
    expect(JSON.stringify(crossed)).not.toContain(foreign.id);
    expect(await stored(foreign.id)).toEqual({ expiresAt: foreign.expiresAt, authorizationVersion: 1, status: "ACTIVE" });
    expect(await renewals()).toBe(before + 1);
  });
});
