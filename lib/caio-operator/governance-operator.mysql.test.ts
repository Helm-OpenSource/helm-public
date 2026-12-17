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
    expect(rows).toEqual(expect.arrayContaining([
      { programId: expired.id, state: "expired", version: 1, expiresAt: expired.expiresAt.toISOString() },
      { programId: active.id, state: "active", version: 1, expiresAt: active.expiresAt.toISOString() },
    ]));
    // Only whitelisted per-row fields leave the server.
    expect(Object.keys(value).every((key) => key === "itemCount" || /^items\.\d+\.(programId|status|state|version|expiresAt)$/u.test(key)))
      .toBe(true);

    await expect(list(reviewerId)).resolves.toMatchObject({ ok: false, code: "not_owner" });
    await expect(list(guardianId)).resolves.toMatchObject({ ok: false, code: "not_owner" });
    await expect(list(ownerId, { workspaceId: "other" })).resolves.toMatchObject({ ok: false, code: "input_invalid" });

    // Another workspace's programs never appear.
    const other = await db.workspace.create({ data: { name: `CAIO governance other ${suffix}`, slug: `caio-governance-other-${suffix}` } });
    const otherOwner = await db.user.create({ data: { email: `caio-governance-other-${suffix}@example.com`, name: "Other owner" } });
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
});
