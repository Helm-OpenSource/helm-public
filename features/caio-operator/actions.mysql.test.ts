import { createHash } from "node:crypto";

import { MembershipStatus, WorkspaceRole } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Operator web entry points against real services and an isolated MySQL database. The governance
 * record loop runs through the controlled CLI and is covered by lib/caio-operator/governance-operator.mysql.test.ts.
 * Only the session and Next cache are mocked; every permission, binding and audit check is real.
 *
 *   CAIO_OPERATOR_DATABASE_URL=<disposable helm_caio_operator_* db url> DATABASE_URL=<same url> \
 *     npx vitest run features/caio-operator/actions.mysql.test.ts --config vitest.public.config.ts
 */

const { sessionMock } = vi.hoisted(() => ({ sessionMock: { getCurrentWorkspaceSession: vi.fn() } }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth/session", () => ({
  getCurrentWorkspaceSession: sessionMock.getCurrentWorkspaceSession,
  getCurrentCaioOperatorSession: sessionMock.getCurrentWorkspaceSession,
}));

import { db } from "@/lib/db";
import {
  createEnterpriseObservationProgram,
  renewEnterpriseObservationProgram,
} from "@/lib/stage1-owner-loop/observation.service";

import {
  confirmCatalogInventoryAction,
  createCatalogEntryAction,
  createObservationProgramAction,
  renewObservationProgramAction,
  withdrawCatalogInventoryConfirmationAction,
} from "./actions";

const integrationDatabaseUrl = process.env.CAIO_OPERATOR_DATABASE_URL;
const describeMysql = integrationDatabaseUrl ? describe.sequential : describe.skip;
const suffix = `${process.pid}-${Date.now()}`;

type Actor = { id: string; name: string; role: WorkspaceRole };

function actAs(workspaceId: string, actor: Actor) {
  sessionMock.getCurrentWorkspaceSession.mockResolvedValue({
    user: { id: actor.id, name: actor.name },
    membership: { role: actor.role },
    workspace: { id: workspaceId, defaultLocale: "zh-CN" },
  });
}

describeMysql("CAIO operator entry points with an isolated MySQL database", () => {
  let workspaceId = "";
  let owner: Actor;
  let reviewer: Actor;

  async function auditCount(actionType: string) {
    return db.auditLog.count({ where: { workspaceId, actionType } });
  }

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== integrationDatabaseUrl) {
      throw new Error("DATABASE_URL must equal CAIO_OPERATOR_DATABASE_URL for the isolated integration test.");
    }
    // Disposable databases only: rows are retained (append-only evidence, per-run suffixes), so never
    // point this suite at a shared development or production database.
    const databaseName = new URL(integrationDatabaseUrl ?? "").pathname.replace(/^\//u, "");
    if (!databaseName.startsWith("helm_caio_operator_")) {
      throw new Error("CAIO_OPERATOR_DATABASE_URL must name a disposable helm_caio_operator_* database.");
    }
    const workspace = await db.workspace.create({ data: { name: `CAIO operator ${suffix}`, slug: `caio-operator-${suffix}` } });
    workspaceId = workspace.id;
    const makeMember = async (label: string, role: WorkspaceRole): Promise<Actor> => {
      const user = await db.user.create({ data: { email: `caio-operator-${label}-${suffix}@example.com`, name: `CAIO ${label}` } });
      await db.membership.create({ data: { workspaceId, userId: user.id, role, status: MembershipStatus.ACTIVE } });
      return { id: user.id, name: user.name ?? label, role };
    };
    owner = await makeMember("owner", WorkspaceRole.OWNER);
    reviewer = await makeMember("reviewer", WorkspaceRole.REVIEWER);
  });

  afterAll(async () => {
    // Same retention rule as the other CAIO isolated suites: governance, catalog and audit rows are kept.
    await db.$disconnect();
  });

  const catalogInput = () => ({
    assetKey: `activity-${suffix}`, sourceSystemRef: "system:operator-it", displayName: "Operator IT activity",
    sourceKind: "relational_database", businessDomain: "operations", businessOwnerRef: "owner:operations",
    purpose: "Observe aggregate activity", scopeRefs: ["scope:workspace"], recommendedAccessMode: "read_only_replica",
    retentionDays: 90, freshnessSlaMinutes: 10, residencyRequirements: ["domestic"], blindSpots: [], blockerCodes: [],
    riskOwnerRef: null, nextReviewAt: null, evidenceRefs: [`evidence:inventory-${suffix}`],
  });

  it("refuses a non-owner registration before any write or audit", async () => {
    actAs(workspaceId, reviewer);
    const before = await auditCount("DATA_ASSET_INVENTORIED");
    const result = await createCatalogEntryAction(catalogInput());
    expect(result).toMatchObject({ ok: false, code: "not_owner" });
    expect(await auditCount("DATA_ASSET_INVENTORIED")).toBe(before);
    expect(await db.dataAssetCatalogEntry.count({ where: { workspaceId } })).toBe(0);
  });

  it("registers a catalog entry and an observation program under the owner with audit, and reports contract refusals as closed codes", async () => {
    actAs(workspaceId, owner);
    const entry = await createCatalogEntryAction(catalogInput());
    expect(entry.ok).toBe(true);

    const program = await createObservationProgramAction({
      purpose: "Observe operations", scopeRefs: ["scope:workspace"], dataCategories: ["operations_aggregate"],
      startsAt: new Date(Date.now() - 60_000).toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      retentionDays: 90, authorizationRef: `authorization:operator-it-${suffix}`,
    });
    // Either registered, or refused by the observation contract with a closed code — never an unmapped failure.
    if (!program.ok) expect(["observation_rejected", "observation_denied"]).toContain(program.code);

    const duplicate = await createCatalogEntryAction(catalogInput());
    if (!duplicate.ok) expect(["catalog_conflict", "catalog_rejected"]).toContain(duplicate.code);

    const audits = await db.auditLog.findMany({ where: { workspaceId }, select: { actionType: true, userId: true } });
    expect(audits.length).toBeGreaterThan(0);
    expect(audits.every((row) => row.userId === owner.id)).toBe(true);
  });

  it("confirms and withdraws one asset's inventory through the owner entry point without touching its version", async () => {
    actAs(workspaceId, owner);
    const created = await createCatalogEntryAction({ ...catalogInput(), assetKey: `confirm-${suffix}` });
    expect(created.ok).toBe(true);
    const asset = await db.dataAssetCatalogEntry.findFirstOrThrow({ where: { workspaceId, assetKey: `confirm-${suffix}` } });
    const request = { assetId: asset.id, expectedVersion: asset.version, reason: "Owner reviewed the inventory",
      evidenceRefs: [`evidence:inventory-review-${suffix}`] };

    actAs(workspaceId, reviewer);
    expect(await confirmCatalogInventoryAction(request)).toMatchObject({ ok: false, code: "not_owner" });
    expect(await auditCount("DATA_ASSET_INVENTORY_CONFIRMED")).toBe(0);

    actAs(workspaceId, owner);
    expect(await confirmCatalogInventoryAction(request))
      .toMatchObject({ ok: true, value: { id: asset.id, inventoryStatus: "CONFIRMED", version: asset.version } });
    // Repeating the confirmation at the same version is idempotent: already_confirmed, nothing more is written.
    expect(await confirmCatalogInventoryAction(request)).toMatchObject({ ok: false, code: "already_confirmed" });
    expect(await confirmCatalogInventoryAction(request)).toMatchObject({ ok: false, code: "already_confirmed" });
    expect(await confirmCatalogInventoryAction({ ...request, expectedVersion: asset.version + 1 }))
      .toMatchObject({ ok: false, code: "version_conflict" });
    expect(await auditCount("DATA_ASSET_INVENTORY_CONFIRMED")).toBe(1);
    // The audit keeps the reason's length and the evidence refs' count and digest, never the text, and takes database time.
    const [confirmedAudit] = await db.auditLog.findMany({
      where: { workspaceId, actionType: "DATA_ASSET_INVENTORY_CONFIRMED" }, select: { payload: true, createdAt: true },
    });
    const payload = JSON.parse(confirmedAudit.payload) as Record<string, unknown>;
    expect(payload).toMatchObject({
      reasonLength: "Owner reviewed the inventory".length,
      evidenceRefCount: 1,
      evidenceRefsSha256: createHash("sha256").update(JSON.stringify(request.evidenceRefs), "utf8").digest("hex"),
      previousInventoryStatus: "INVENTORIED", inventoryStatus: "CONFIRMED", version: asset.version,
    });
    for (const key of ["reason", "reasonSha256", "evidenceRefs"]) expect(payload).not.toHaveProperty(key);
    expect(confirmedAudit.payload).not.toContain("Owner reviewed");
    expect(confirmedAudit.payload).not.toContain("evidence:inventory-review");
    expect(Math.abs(Date.parse(String(payload.transitionedAt)) - confirmedAudit.createdAt.getTime())).toBeLessThan(60_000);
    expect(await db.dataAssetCatalogEntry.findUniqueOrThrow({ where: { id: asset.id } }))
      .toMatchObject({ inventoryStatus: "CONFIRMED", version: asset.version });

    expect(await withdrawCatalogInventoryConfirmationAction({ ...request, reason: "Owner withdrew the confirmation" }))
      .toMatchObject({ ok: true });
    expect(await withdrawCatalogInventoryConfirmationAction(request)).toMatchObject({ ok: false, code: "not_confirmed" });
    expect(await auditCount("DATA_ASSET_INVENTORY_CONFIRMATION_WITHDRAWN")).toBe(1);
    expect(await db.dataAssetCatalogEntry.findUniqueOrThrow({ where: { id: asset.id } }))
      .toMatchObject({ inventoryStatus: "INVENTORIED", version: asset.version });
  });

  // Shared by the three refusal cases below, so each guard shows up as its own test result.
  let guardFixture: Promise<{
    otherWorkspaceId: string; foreign: { id: string; version: number };
    forAdmin: { id: string; version: number }; forInvited: { id: string; version: number };
    adminId: string; invitedId: string;
  }> | null = null;
  const guards = () => {
    guardFixture ??= (async () => {
      const other = await db.workspace.create({ data: { name: `CAIO operator other ${suffix}`, slug: `caio-operator-other-${suffix}` } });
      const otherOwnerUser = await db.user.create({ data: { email: `caio-operator-other-owner-${suffix}@example.com`, name: "Other owner" } });
      await db.membership.create({ data: { workspaceId: other.id, userId: otherOwnerUser.id, role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE } });
      actAs(other.id, { id: otherOwnerUser.id, name: "Other owner", role: WorkspaceRole.OWNER });
      expect((await createCatalogEntryAction({ ...catalogInput(), assetKey: `foreign-${suffix}` })).ok).toBe(true);
      const foreign = await db.dataAssetCatalogEntry.findFirstOrThrow({ where: { workspaceId: other.id, assetKey: `foreign-${suffix}` } });
      actAs(workspaceId, owner);
      // One asset per refusal case, so a refusal that wrongly lets a write through cannot change another case's input.
      const ownAsset = async (label: string) => {
        expect((await createCatalogEntryAction({ ...catalogInput(), assetKey: `guarded-${label}-${suffix}` })).ok).toBe(true);
        return db.dataAssetCatalogEntry.findFirstOrThrow({ where: { workspaceId, assetKey: `guarded-${label}-${suffix}` } });
      };
      const forAdmin = await ownAsset("admin");
      const forInvited = await ownAsset("invited");
      const makeMember = async (label: string, role: WorkspaceRole, status: MembershipStatus) => {
        const user = await db.user.create({ data: { email: `caio-operator-${label}-${suffix}@example.com`, name: label } });
        await db.membership.create({ data: { workspaceId, userId: user.id, role, status } });
        return user.id;
      };
      return {
        otherWorkspaceId: other.id, foreign, forAdmin, forInvited,
        adminId: await makeMember("admin", WorkspaceRole.ADMIN, MembershipStatus.ACTIVE),
        // Starts as an ACTIVE OWNER so it passes the check before the transaction; the case below
        // demotes it to INVITED just before the transaction starts.
        invitedId: await makeMember("invited", WorkspaceRole.OWNER, MembershipStatus.ACTIVE),
      };
    })();
    return guardFixture;
  };
  const guardRequest = (assetId: string, expectedVersion: number) => ({
    assetId, expectedVersion, reason: "Owner reviewed the inventory", evidenceRefs: [`evidence:guard-${suffix}`],
  });
  const transitionAudits = (workspaceIds: string[]) => db.auditLog.count({
    where: {
      workspaceId: { in: workspaceIds },
      actionType: { in: ["DATA_ASSET_INVENTORY_CONFIRMED", "DATA_ASSET_INVENTORY_CONFIRMATION_WITHDRAWN"] },
    },
  });
  const expectUntouched = async (asset: { id: string; version: number }) =>
    expect(await db.dataAssetCatalogEntry.findUniqueOrThrow({ where: { id: asset.id } }))
      .toMatchObject({ inventoryStatus: "INVENTORIED", version: asset.version });

  it("refuses another workspace's asset exactly like a missing one, without naming it or writing", async () => {
    const { otherWorkspaceId, foreign } = await guards();
    const before = await transitionAudits([workspaceId, otherWorkspaceId]);
    actAs(workspaceId, owner);
    for (const action of [confirmCatalogInventoryAction, withdrawCatalogInventoryConfirmationAction]) {
      const crossed = await action(guardRequest(foreign.id, foreign.version));
      expect(crossed).toMatchObject({ ok: false, code: "not_found" });
      expect(JSON.stringify(crossed)).not.toContain(foreign.id);
    }
    expect(await confirmCatalogInventoryAction(guardRequest(`missing-${suffix}`, 1))).toMatchObject({ ok: false, code: "not_found" });
    await expectUntouched(foreign);
    expect(await transitionAudits([workspaceId, otherWorkspaceId])).toBe(before);
  });

  it("refuses an ADMIN the session calls OWNER inside the transaction, with forbidden and no write", async () => {
    const { forAdmin, adminId } = await guards();
    const before = await transitionAudits([workspaceId]);
    actAs(workspaceId, { id: adminId, name: "admin", role: WorkspaceRole.OWNER });
    expect(await confirmCatalogInventoryAction(guardRequest(forAdmin.id, forAdmin.version))).toMatchObject({ ok: false, code: "forbidden" });
    await expectUntouched(forAdmin);
    expect(await transitionAudits([workspaceId])).toBe(before);
  });

  it("refuses an OWNER demoted to INVITED after the pre-check, inside the transaction, with forbidden and no write", async () => {
    const { forInvited, invitedId } = await guards();
    const before = await transitionAudits([workspaceId]);
    actAs(workspaceId, { id: invitedId, name: "invited", role: WorkspaceRole.OWNER });
    // The check before the transaction sees an ACTIVE OWNER. The membership turns INVITED between
    // that check and the transaction, so only the re-check under the row lock can refuse it.
    const transaction = db.$transaction.bind(db) as (...args: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(db, "$transaction").mockImplementationOnce((async (...args: unknown[]) => {
      await db.membership.update({
        where: { workspaceId_userId: { workspaceId, userId: invitedId } },
        data: { status: MembershipStatus.INVITED },
      });
      return transaction(...args);
    }) as typeof db.$transaction);
    try {
      expect(await confirmCatalogInventoryAction(guardRequest(forInvited.id, forInvited.version))).toMatchObject({ ok: false, code: "forbidden" });
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    expect(await db.membership.findUniqueOrThrow({ where: { workspaceId_userId: { workspaceId, userId: invitedId } } }))
      .toMatchObject({ status: MembershipStatus.INVITED });
    await expectUntouched(forInvited);
    expect(await transitionAudits([workspaceId])).toBe(before);
  });

  it("renews an observation program through the owner entry point with strict CAS and audit", async () => {
    const startsAt = new Date(Date.now() - 60_000);
    const expiresAt = new Date(Date.now() + 86_400_000);
    const program = await createEnterpriseObservationProgram({
      workspaceId, purpose: "Observe operations for renewal", scopeRefs: ["scope:workspace"],
      dataCategories: ["operations_aggregate"], startsAt, expiresAt, retentionDays: 90,
      authorizationRef: `authorization:operator-renewal-${suffix}`, actorName: owner.name, actorUserId: owner.id,
    });
    const renewal = {
      programId: program.id, expectedAuthorizationVersion: program.authorizationVersion,
      expectedExpiresAt: expiresAt.toISOString(), expiresAt: new Date(expiresAt.getTime() + 9 * 365 * 86_400_000).toISOString(),
      reason: "Owner renewed the observation authorization",
    };

    actAs(workspaceId, reviewer);
    expect(await renewObservationProgramAction(renewal)).toMatchObject({ ok: false, code: "not_owner" });
    expect(await auditCount("ENTERPRISE_OBSERVATION_RENEWED")).toBe(0);

    actAs(workspaceId, owner);
    expect(await renewObservationProgramAction(renewal)).toMatchObject({
      ok: true, value: { id: program.id, status: "ACTIVE", expiresAt: renewal.expiresAt },
    });
    // The same request again holds a stale expiresAt: a conflict, so the caller re-reads.
    expect(await renewObservationProgramAction(renewal)).toMatchObject({ ok: false, code: "observation_conflict" });
    expect(await auditCount("ENTERPRISE_OBSERVATION_RENEWED")).toBe(1);
    expect(await db.enterpriseObservationProgram.findUniqueOrThrow({ where: { id: program.id } })).toMatchObject({
      expiresAt: new Date(renewal.expiresAt), authorizationVersion: program.authorizationVersion,
    });
  });

  it("refuses renewing another workspace's program, and an ADMIN or INVITED member the session calls OWNER, with no write", async () => {
    const other = await db.workspace.create({ data: { name: `CAIO operator renew other ${suffix}`, slug: `caio-operator-renew-other-${suffix}` } });
    const otherOwner = await db.user.create({ data: { email: `caio-operator-renew-other-${suffix}@example.com`, name: "Other owner" } });
    await db.membership.create({ data: { workspaceId: other.id, userId: otherOwner.id, role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE } });
    const expiresAt = new Date(Date.now() + 86_400_000);
    const programInput = (target: string, actorUserId: string, label: string) => ({
      workspaceId: target, purpose: "Observe operations for renewal guards", scopeRefs: ["scope:workspace"],
      dataCategories: ["operations_aggregate"], startsAt: new Date(Date.now() - 60_000), expiresAt, retentionDays: 90,
      authorizationRef: `authorization:operator-renewal-${label}-${suffix}`, actorName: "Owner", actorUserId,
    });
    const foreign = await createEnterpriseObservationProgram(programInput(other.id, otherOwner.id, "foreign"));
    const own = await createEnterpriseObservationProgram(programInput(workspaceId, owner.id, "own"));
    const makeMember = async (label: string, role: WorkspaceRole, status: MembershipStatus) => {
      const user = await db.user.create({ data: { email: `caio-operator-renew-${label}-${suffix}@example.com`, name: label } });
      await db.membership.create({ data: { workspaceId, userId: user.id, role, status } });
      return user.id;
    };
    const adminId = await makeMember("admin", WorkspaceRole.ADMIN, MembershipStatus.ACTIVE);
    const invitedId = await makeMember("invited", WorkspaceRole.OWNER, MembershipStatus.INVITED);
    const request = (programId: string) => ({
      programId, expectedAuthorizationVersion: 1, expectedExpiresAt: expiresAt.toISOString(),
      expiresAt: new Date(expiresAt.getTime() + 30 * 86_400_000).toISOString(), reason: "Owner renewed",
    });
    const renewals = () => db.auditLog.count({
      where: { workspaceId: { in: [workspaceId, other.id] }, actionType: "ENTERPRISE_OBSERVATION_RENEWED" },
    });
    const before = await renewals();

    // Another workspace's program reads exactly like a missing one.
    actAs(workspaceId, owner);
    const crossed = await renewObservationProgramAction(request(foreign.id));
    expect(crossed).toMatchObject({ ok: false, code: "observation_denied" });
    expect(JSON.stringify(crossed)).not.toContain(foreign.id);
    expect(await renewObservationProgramAction(request(`missing-${suffix}`))).toMatchObject({ ok: false, code: "observation_denied" });
    await expect(renewEnterpriseObservationProgram({
      ...request(foreign.id), workspaceId, expectedExpiresAt: expiresAt, expiresAt: new Date(expiresAt.getTime() + 1_000),
      actorName: owner.name, actorUserId: owner.id,
    })).rejects.toMatchObject({ reasons: ["program_not_found"] });

    // The session claims OWNER; the database says ADMIN (caught in the transaction) or INVITED.
    actAs(workspaceId, { id: adminId, name: "admin", role: WorkspaceRole.OWNER });
    expect(await renewObservationProgramAction(request(own.id))).toMatchObject({ ok: false, code: "observation_denied" });
    await expect(renewEnterpriseObservationProgram({
      ...request(own.id), workspaceId, expectedExpiresAt: expiresAt, expiresAt: new Date(expiresAt.getTime() + 1_000),
      actorName: "admin", actorUserId: adminId,
    })).rejects.toMatchObject({ reasons: ["workspace_owner_required"] });
    actAs(workspaceId, { id: invitedId, name: "invited", role: WorkspaceRole.OWNER });
    expect(await renewObservationProgramAction(request(own.id))).toMatchObject({ ok: false, code: "observation_denied" });

    for (const program of [foreign, own]) {
      expect(await db.enterpriseObservationProgram.findUniqueOrThrow({ where: { id: program.id } }))
        .toMatchObject({ expiresAt, authorizationVersion: 1, status: "ACTIVE" });
    }
    expect(await renewals()).toBe(before);
  });
});
