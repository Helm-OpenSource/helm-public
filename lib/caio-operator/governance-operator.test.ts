import { MembershipStatus, WorkspaceRole } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { dbMock, governanceMock, catalogMock, observationMock } = vi.hoisted(() => ({
  catalogMock: {
    readDataAssetInventoryConfirmation: vi.fn(),
    confirmDataAssetInventory: vi.fn(),
    withdrawDataAssetInventoryConfirmation: vi.fn(),
  },
  observationMock: { listEnterpriseObservationPrograms: vi.fn(), renewEnterpriseObservationProgram: vi.fn() },
  dbMock: {
    membership: { findUnique: vi.fn() },
    user: { findUnique: vi.fn() },
    workspace: { findUnique: vi.fn() },
  },
  governanceMock: {
    registerCaioPrincipalBinding: vi.fn(),
    revokeCaioPrincipalBinding: vi.fn(),
    createCaioMandateDraft: vi.fn(),
    activateCaioMandate: vi.fn(),
    suspendCaioMandate: vi.fn(),
    revokeCaioMandate: vi.fn(),
    recordCaioGuardianStop: vi.fn(),
    resumeCaioGuardianStop: vi.fn(),
  },
}));

vi.mock("@/lib/db", () => ({ db: dbMock }));
vi.mock("@/lib/stage1-owner-loop/data-asset-catalog.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/stage1-owner-loop/data-asset-catalog.service")>()),
  ...catalogMock,
}));
vi.mock("@/lib/stage1-owner-loop/observation.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/stage1-owner-loop/observation.service")>()),
  ...observationMock,
}));
vi.mock("@/lib/caio-governance/mandate-store.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/caio-governance/mandate-store.service")>()),
  ...governanceMock,
}));

import { catalogInventoryConfirmationSchema, renewObservationProgramSchema } from "@/features/caio-operator/schemas";
import { WorkspaceServiceGovernanceError } from "@/lib/auth/service-governance";
import { CaioMandateStoreError } from "@/lib/caio-governance/mandate-store.service";
import {
  DataAssetCatalogConflictError,
  DataAssetCatalogTransitionError,
} from "@/lib/stage1-owner-loop/data-asset-catalog.service";
import {
  ObservationAuthorizationDeniedError,
  ObservationConflictError,
  ObservationContractError,
} from "@/lib/stage1-owner-loop/observation.service";

import {
  CAIO_GOVERNANCE_OPERATIONS,
  caioGovernanceCliUsage,
  createMandateDraftSchema,
  guardianStopSchema,
  inventoryConfirmationSchema,
  mandateTransitionSchema,
  observationRenewalSchema,
  parseCaioGovernanceCliArgs,
  registerPrincipalBindingSchema,
  resumeGuardianStopSchema,
  runCaioGovernanceOperation,
  type CaioGovernanceOperationKey,
} from "./governance-operator";

const ISO = "2026-09-15T08:00:00.000Z";
const LATER = "2026-09-22T08:00:00.000Z";

const inputs: Readonly<Record<CaioGovernanceOperationKey, Record<string, unknown>>> = {
  registerPrincipalBinding: { userId: "user_ceo", principalRef: "ceo-primary", principalKind: "ceo", evidenceRef: "evidence:board-1" },
  revokePrincipalBinding: { bindingId: "binding_1" },
  createMandateDraft: { caioRef: "caio-primary", ceoRef: "ceo-primary", stage: "observe", stageDecisionRef: "decision:1",
    objectiveRefs: ["objective:1"], scopeRefs: ["scope:workspace"], grantBasisRefs: ["grant:1"], reservedMatterRefs: [],
    humanResponsePolicyRef: "policy:1", accountabilityAnchorRefs: ["anchor:1"], guardianStopRefs: [],
    validFrom: ISO, validUntil: LATER, inFlightDisposition: "freeze", auditRefs: ["audit:1"] },
  activateMandate: { actorCeoRef: "ceo-primary", mandateRecordId: "mandate_1" },
  suspendMandate: { actorCeoRef: "ceo-primary", mandateRecordId: "mandate_1" },
  revokeMandate: { actorCeoRef: "ceo-primary", mandateRecordId: "mandate_1" },
  recordGuardianStop: { guardianRef: "guardian-primary", mandateRecordId: "mandate_1", reason: "unexpected volume", auditRefs: ["audit:2"] },
  resumeGuardianStop: { actorCeoRef: "ceo-primary", stopRecordId: "stop_1" },
  confirmCatalogInventory: { assetId: "asset_1", expectedVersion: 3, reason: "Owner reviewed", evidenceRefs: ["evidence:review-1"] },
  withdrawCatalogInventoryConfirmation: { assetId: "asset_1", expectedVersion: 3, reason: "Owner withdrew", evidenceRefs: ["evidence:review-2"] },
  renewObservationProgram: { programId: "program_1", expectedAuthorizationVersion: 1, expectedExpiresAt: LATER,
    expiresAt: "2036-09-22T08:00:00.000Z", reason: "Owner renewed" },
  readAssetInventoryConfirmation: { assetId: "asset_1" },
  readObservationPrograms: {},
};

const services: Readonly<Record<CaioGovernanceOperationKey, ReturnType<typeof vi.fn>>> = {
  registerPrincipalBinding: governanceMock.registerCaioPrincipalBinding,
  revokePrincipalBinding: governanceMock.revokeCaioPrincipalBinding,
  createMandateDraft: governanceMock.createCaioMandateDraft,
  activateMandate: governanceMock.activateCaioMandate,
  suspendMandate: governanceMock.suspendCaioMandate,
  revokeMandate: governanceMock.revokeCaioMandate,
  recordGuardianStop: governanceMock.recordCaioGuardianStop,
  resumeGuardianStop: governanceMock.resumeCaioGuardianStop,
  confirmCatalogInventory: catalogMock.confirmDataAssetInventory,
  withdrawCatalogInventoryConfirmation: catalogMock.withdrawDataAssetInventoryConfirmation,
  renewObservationProgram: observationMock.renewEnterpriseObservationProgram,
  readAssetInventoryConfirmation: catalogMock.readDataAssetInventoryConfirmation,
  readObservationPrograms: observationMock.listEnterpriseObservationPrograms,
};

const allKeys = Object.keys(CAIO_GOVERNANCE_OPERATIONS) as CaioGovernanceOperationKey[];
const isReadOnly = (key: CaioGovernanceOperationKey) => "readOnly" in CAIO_GOVERNANCE_OPERATIONS[key];
const inventoryWriteKeys = ["confirmCatalogInventory", "withdrawCatalogInventoryConfirmation"] as const;
const isInventoryWrite = (key: CaioGovernanceOperationKey) => (inventoryWriteKeys as readonly string[]).includes(key);
// Governance record writes; the inventory writes have their own closed codes and are covered below.
const keys = allKeys.filter((key) => !isReadOnly(key) && !isInventoryWrite(key) && key !== "renewObservationProgram");

function member(role: WorkspaceRole, status: MembershipStatus = MembershipStatus.ACTIVE, defaultLocale = "zh-CN") {
  dbMock.membership.findUnique.mockResolvedValue({ role, status });
  dbMock.workspace.findUnique.mockResolvedValue({ defaultLocale });
}

const run = (operation: CaioGovernanceOperationKey, apply = true, rawInput: unknown = inputs[operation]) =>
  runCaioGovernanceOperation({ operation, workspaceId: "workspace_1", actorUserId: "user_actor", rawInput, apply });

beforeEach(() => {
  vi.clearAllMocks();
  member(WorkspaceRole.OWNER);
  dbMock.user.findUnique.mockResolvedValue({ name: "Actor Name" });
  for (const service of Object.values(services)) service.mockResolvedValue({ mandateId: "mandate_1", status: "draft", secretField: "x" });
});

describe.each(keys)("%s governance operation", (operation) => {
  const service = services[operation];
  const { access } = CAIO_GOVERNANCE_OPERATIONS[operation];

  it("applies the declared access rule to a non-owner member", async () => {
    member(WorkspaceRole.ADMIN);
    if (access === "owner") {
      await expect(run(operation)).resolves.toMatchObject({ ok: false, code: "not_owner" });
      expect(service).not.toHaveBeenCalled();
    } else {
      // A designated guardian or bound CEO need not be the workspace OWNER; the service decides.
      await expect(run(operation)).resolves.toMatchObject({ ok: true });
      expect(service).toHaveBeenCalledTimes(1);
    }
  });

  it("validates without writing unless apply is set", async () => {
    await expect(run(operation, false)).resolves.toEqual({ ok: true, value: { validated: true } });
    expect(service).not.toHaveBeenCalled();
    await expect(run(operation, false, { ...inputs[operation], injected: true }))
      .resolves.toMatchObject({ ok: false, code: "input_invalid" });
  });

  it("passes the named actor and workspace to the service and returns only a summary", async () => {
    await expect(run(operation)).resolves.toEqual({ ok: true, value: { mandateId: "mandate_1", status: "draft" } });
    expect(service.mock.calls[0][0]).toMatchObject({
      ...inputs[operation], workspaceId: "workspace_1", actorUserId: "user_actor", english: false,
    });
  });

  it("maps store rejections and unexpected failures to closed codes without leaking", async () => {
    service.mockRejectedValueOnce(new CaioMandateStoreError("private governance detail"));
    const rejected = await run(operation);
    expect(rejected).toMatchObject({ ok: false, code: "governance_rejected" });
    service.mockRejectedValueOnce(new Error("connection refused at private host"));
    const failed = await run(operation);
    expect(failed).toMatchObject({ ok: false, code: "unavailable" });
    expect(JSON.stringify([rejected, failed])).not.toMatch(/private/);
  });

  it("ships a template that parses with its schema", () => {
    const definition = CAIO_GOVERNANCE_OPERATIONS[operation];
    expect(definition.schema.safeParse(definition.template).success).toBe(true);
  });
});

describe.each(inventoryWriteKeys)("%s inventory write", (operation) => {
  const service = services[operation];

  it("is an OWNER write: validate-only by default, both pre-checks before the service", async () => {
    const definition = CAIO_GOVERNANCE_OPERATIONS[operation];
    expect(definition).toMatchObject({ access: "owner", actor: "owner" });
    expect("readOnly" in definition).toBe(false);
    await expect(run(operation, false)).resolves.toEqual({ ok: true, value: { validated: true } });
    member(WorkspaceRole.ADMIN);
    await expect(run(operation)).resolves.toMatchObject({ ok: false, code: "not_owner" });
    // An OWNER whose membership is not ACTIVE is no owner here either.
    member(WorkspaceRole.OWNER, MembershipStatus.INVITED);
    await expect(run(operation)).resolves.toMatchObject({ ok: false, code: "not_owner" });
    expect(service).not.toHaveBeenCalled();
  });

  it("refuses an unregistered field or a batch without echoing it and without calling the service", async () => {
    for (const rawInput of [
      { ...inputs[operation], workspaceId: "secret-ws" },
      { assetIds: ["secret-a", "secret-b"], expectedVersion: 3, reason: "secret reason", evidenceRefs: ["evidence:1"] },
      { ...inputs[operation], evidenceRefs: [] },
      { ...inputs[operation], expectedVersion: 0 },
    ]) {
      const refused = await run(operation, true, rawInput);
      expect(refused).toMatchObject({ ok: false, code: "input_invalid" });
      expect(JSON.stringify(refused)).not.toMatch(/secret|Owner reviewed|Owner withdrew/);
    }
    expect(service).not.toHaveBeenCalled();
  });

  it("passes the named actor, its name and the workspace, and returns only the whitelisted state", async () => {
    service.mockResolvedValueOnce({ id: "asset_1", inventoryStatus: "CONFIRMED", version: 3, assetKey: "private-key",
      evidenceRefs: ["evidence:private"] });
    await expect(run(operation)).resolves.toEqual({ ok: true, value: { id: "asset_1", inventoryStatus: "CONFIRMED", version: 3 } });
    expect(service).toHaveBeenCalledWith({
      ...inputs[operation], workspaceId: "workspace_1", actorUserId: "user_actor", actorName: "Actor Name", english: false,
    });
  });

  it.each([
    [new DataAssetCatalogTransitionError(["asset_already_confirmed"]), "already_confirmed"],
    [new DataAssetCatalogTransitionError(["asset_not_confirmed"]), "not_confirmed"],
    [new DataAssetCatalogTransitionError(["asset_not_inventoried"]), "not_inventoried"],
    [new DataAssetCatalogTransitionError(["asset_not_found"]), "not_found"],
    [new DataAssetCatalogConflictError(["asset_version_conflict"]), "version_conflict"],
    [new DataAssetCatalogTransitionError(["workspace_owner_required"]), "forbidden"],
    [new DataAssetCatalogTransitionError(["workspace_policy_access_lost"]), "forbidden"],
    [new WorkspaceServiceGovernanceError("private policy detail"), "forbidden"],
    [new Error("private sql detail"), "unavailable"],
  ] as const)("maps a refusal to a closed code (%s)", async (error, code) => {
    service.mockRejectedValueOnce(error);
    const result = await run(operation);
    expect(result).toMatchObject({ ok: false, code });
    expect(JSON.stringify(result)).not.toMatch(/private/);
  });

  it("ships a template that parses with its schema", () => {
    const definition = CAIO_GOVERNANCE_OPERATIONS[operation];
    expect(definition.schema.safeParse(definition.template).success).toBe(true);
  });
});

describe("inventory confirmation input", () => {
  it("is held to the same verdicts as the console's schema", () => {
    const valid = { assetId: "asset_1", expectedVersion: 1, reason: "Reviewed", evidenceRefs: ["evidence:1"] };
    const samples: unknown[] = [
      valid,
      { ...valid, reason: "  padded  " },
      { ...valid, expectedVersion: 2_147_483_647 },
      { ...valid, expectedVersion: 2_147_483_648 },
      { ...valid, expectedVersion: 0 },
      { ...valid, expectedVersion: 1.5 },
      { ...valid, expectedVersion: "1" },
      { ...valid, reason: "" },
      { ...valid, reason: "   " },
      { ...valid, reason: "x".repeat(1000) },
      { ...valid, reason: "x".repeat(1001) },
      { ...valid, evidenceRefs: [] },
      { ...valid, evidenceRefs: Array.from({ length: 100 }, (_, index) => `evidence:${index}`) },
      { ...valid, evidenceRefs: Array.from({ length: 101 }, (_, index) => `evidence:${index}`) },
      { ...valid, evidenceRefs: [""] },
      { ...valid, assetId: "" },
      { ...valid, assetId: "a".repeat(192) },
      { ...valid, workspaceId: "ws" },
      { assetIds: ["asset_1"], expectedVersion: 1, reason: "Reviewed", evidenceRefs: ["evidence:1"] },
      { assetId: "asset_1", expectedVersion: 1, reason: "Reviewed" },
    ];
    for (const sample of samples) {
      const cli = inventoryConfirmationSchema.safeParse(sample);
      const console = catalogInventoryConfirmationSchema.safeParse(sample);
      expect(cli.success, JSON.stringify(sample).slice(0, 80)).toBe(console.success);
      if (cli.success && console.success) expect(cli.data).toEqual(console.data);
    }
    expect(Object.keys(inventoryConfirmationSchema.shape).sort()).toEqual(Object.keys(catalogInventoryConfirmationSchema.shape).sort());
  });
});

describe("observation program renewal write", () => {
  const service = observationMock.renewEnterpriseObservationProgram;

  it("is an OWNER write: validate-only by default, both pre-checks before the service", async () => {
    const definition = CAIO_GOVERNANCE_OPERATIONS.renewObservationProgram;
    expect(definition).toMatchObject({ access: "owner", actor: "owner" });
    expect("readOnly" in definition).toBe(false);
    await expect(run("renewObservationProgram", false)).resolves.toEqual({ ok: true, value: { validated: true } });
    member(WorkspaceRole.ADMIN);
    await expect(run("renewObservationProgram")).resolves.toMatchObject({ ok: false, code: "not_owner" });
    member(WorkspaceRole.OWNER, MembershipStatus.INVITED);
    await expect(run("renewObservationProgram")).resolves.toMatchObject({ ok: false, code: "not_owner" });
    expect(service).not.toHaveBeenCalled();
  });

  it("refuses an unregistered field, a batch or a malformed instant without echoing it and without calling the service", async () => {
    for (const rawInput of [
      { ...inputs.renewObservationProgram, workspaceId: "secret-ws" },
      { ...inputs.renewObservationProgram, programId: undefined, programIds: ["secret-a", "secret-b"] },
      { ...inputs.renewObservationProgram, expiresAt: "secret next decade" },
      { ...inputs.renewObservationProgram, expectedAuthorizationVersion: 0 },
    ]) {
      const refused = await run("renewObservationProgram", true, rawInput);
      expect(refused).toMatchObject({ ok: false, code: "input_invalid" });
      expect(JSON.stringify(refused)).not.toMatch(/secret|Owner renewed/);
    }
    expect(service).not.toHaveBeenCalled();
  });

  it("passes dates, the named actor, its name and the workspace, and returns only the whitelisted state", async () => {
    service.mockResolvedValueOnce({ id: "program_1", status: "ACTIVE", authorizationVersion: 1,
      expiresAt: new Date("2036-09-22T08:00:00.000Z"), authorizationRef: "authorization:private", purpose: "private purpose" });
    await expect(run("renewObservationProgram")).resolves.toEqual({
      ok: true, value: { id: "program_1", status: "ACTIVE", expiresAt: "2036-09-22T08:00:00.000Z" },
    });
    expect(service).toHaveBeenCalledWith({
      programId: "program_1", expectedAuthorizationVersion: 1, expectedExpiresAt: new Date(LATER),
      expiresAt: new Date("2036-09-22T08:00:00.000Z"), reason: "Owner renewed",
      workspaceId: "workspace_1", actorUserId: "user_actor", actorName: "Actor Name", english: false,
    });
  });

  it.each([
    [new ObservationConflictError(["program_expiry_changed"]), "observation_conflict"],
    [new ObservationConflictError(["program_authorization_version_changed"]), "observation_conflict"],
    [new ObservationAuthorizationDeniedError(["program_expired"]), "observation_denied"],
    [new ObservationAuthorizationDeniedError(["program_not_active"]), "observation_denied"],
    [new ObservationAuthorizationDeniedError(["program_not_found"]), "observation_denied"],
    [new ObservationAuthorizationDeniedError(["workspace_owner_required"]), "observation_denied"],
    [new WorkspaceServiceGovernanceError("private policy detail"), "observation_denied"],
    [new ObservationContractError(["renewal_expiry_too_far"]), "observation_rejected"],
    [new ObservationContractError(["renewal_must_extend_expiry"]), "observation_rejected"],
    [new Error("private sql detail"), "unavailable"],
  ] as const)("maps a refusal to a closed code (%s)", async (error, code) => {
    service.mockRejectedValueOnce(error);
    const result = await run("renewObservationProgram");
    expect(result).toMatchObject({ ok: false, code });
    expect(JSON.stringify(result)).not.toMatch(/private/);
  });

  it("ships a template that parses with its schema", () => {
    const definition = CAIO_GOVERNANCE_OPERATIONS.renewObservationProgram;
    expect(definition.schema.safeParse(definition.template).success).toBe(true);
  });

  it("is held to the same verdicts as the console's schema", () => {
    const valid = inputs.renewObservationProgram;
    const samples: unknown[] = [
      valid,
      { ...valid, reason: "  padded  " },
      { ...valid, expectedExpiresAt: "2026-09-22T16:00:00+08:00" },
      { ...valid, expiresAt: "2036-09-22" },
      { ...valid, expiresAt: "next decade" },
      { ...valid, expiresAt: 2_000_000_000_000 },
      { ...valid, expectedAuthorizationVersion: 0 },
      { ...valid, expectedAuthorizationVersion: 2_147_483_648 },
      { ...valid, expectedAuthorizationVersion: 1.5 },
      { ...valid, reason: "" },
      { ...valid, reason: "x".repeat(1001) },
      { ...valid, programId: "" },
      { ...valid, programId: "p".repeat(192) },
      { ...valid, workspaceId: "ws" },
      { programId: "program_1", expectedAuthorizationVersion: 1, expiresAt: LATER, reason: "No expected expiry" },
    ];
    for (const sample of samples) {
      const cli = observationRenewalSchema.safeParse(sample);
      const console = renewObservationProgramSchema.safeParse(sample);
      expect(cli.success, JSON.stringify(sample).slice(0, 80)).toBe(console.success);
      if (cli.success && console.success) expect(cli.data).toEqual(console.data);
    }
    expect(Object.keys(observationRenewalSchema.shape).sort()).toEqual(Object.keys(renewObservationProgramSchema.shape).sort());
  });
});

describe("read-only operations", () => {
  it("are exactly the inventory confirmation read and the observation program listing", () => {
    expect(allKeys.filter(isReadOnly)).toEqual(["readAssetInventoryConfirmation", "readObservationPrograms"]);
  });
});

describe("read-only asset inventory confirmation query", () => {
  const read = catalogMock.readDataAssetInventoryConfirmation;

  it("ships a valid template", () => {
    const definition = CAIO_GOVERNANCE_OPERATIONS.readAssetInventoryConfirmation;
    expect(definition.schema.safeParse(definition.template).success).toBe(true);
  });

  it("runs without --apply for the OWNER and returns only the whitelisted state", async () => {
    read.mockResolvedValueOnce({ assetId: "asset_1", inventoryStatus: "CONFIRMED", version: 3, reason: "private" });
    await expect(run("readAssetInventoryConfirmation", false)).resolves.toEqual({
      ok: true, value: { assetId: "asset_1", inventoryStatus: "CONFIRMED", version: 3 },
    });
    expect(read).toHaveBeenCalledWith({ assetId: "asset_1", workspaceId: "workspace_1", actorUserId: "user_actor", english: false });
  });

  it("refuses a non-owner before the read and an unregistered field without echoing it", async () => {
    member(WorkspaceRole.ADMIN);
    await expect(run("readAssetInventoryConfirmation", false)).resolves.toMatchObject({ ok: false, code: "not_owner" });
    member(WorkspaceRole.OWNER);
    const smuggled = await run("readAssetInventoryConfirmation", false, { assetId: "asset_1", workspaceId: "secret-ws" });
    expect(smuggled).toMatchObject({ ok: false, code: "input_invalid" });
    expect(JSON.stringify(smuggled)).not.toContain("secret-ws");
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    [new DataAssetCatalogTransitionError(["asset_not_found"]), "not_found"],
    [new DataAssetCatalogTransitionError(["workspace_owner_required"]), "forbidden"],
    [new DataAssetCatalogTransitionError(["workspace_policy_access_lost"]), "forbidden"],
    [new DataAssetCatalogConflictError(["asset_version_conflict"]), "version_conflict"],
    [new Error("private sql detail"), "unavailable"],
  ] as const)("maps a refusal to a closed code (%s)", async (error, code) => {
    read.mockRejectedValueOnce(error);
    const result = await run("readAssetInventoryConfirmation", false);
    expect(result).toMatchObject({ ok: false, code });
    expect(JSON.stringify(result)).not.toMatch(/private/);
  });
});

describe("read-only observation program listing", () => {
  const list = observationMock.listEnterpriseObservationPrograms;

  it("ships a valid template", () => {
    const definition = CAIO_GOVERNANCE_OPERATIONS.readObservationPrograms;
    expect(definition.schema.safeParse(definition.template).success).toBe(true);
  });

  it("runs without --apply for the OWNER and returns each program's id, state, version and expiry, expired ones included", async () => {
    list.mockResolvedValueOnce({ items: [
      { programId: "program_2", status: "ACTIVE", state: "active", version: 1, expiresAt: new Date("2027-01-01T00:00:00.000Z"),
        purpose: "private purpose" },
      { programId: "program_1", status: "ACTIVE", state: "expired", version: 1, expiresAt: new Date("2026-01-01T00:00:00.000Z") },
    ], totalCount: 2, truncated: false });
    await expect(run("readObservationPrograms", false)).resolves.toEqual({
      ok: true,
      value: {
        itemCount: 2, totalCount: 2, truncated: false,
        "items.0.programId": "program_2", "items.0.status": "ACTIVE", "items.0.state": "active", "items.0.version": 1,
        "items.0.expiresAt": "2027-01-01T00:00:00.000Z",
        "items.1.programId": "program_1", "items.1.status": "ACTIVE", "items.1.state": "expired", "items.1.version": 1,
        "items.1.expiresAt": "2026-01-01T00:00:00.000Z",
      },
    });
    expect(list).toHaveBeenCalledWith({ workspaceId: "workspace_1", actorUserId: "user_actor", english: false });
  });

  it("tells the caller when the listing was cut at its row limit", async () => {
    list.mockResolvedValueOnce({ items: [{ programId: "program_9", status: "ACTIVE", state: "active", version: 1 }], totalCount: 51, truncated: true });
    await expect(run("readObservationPrograms", false)).resolves.toMatchObject({
      ok: true, value: { itemCount: 1, totalCount: 51, truncated: true },
    });
  });

  it("refuses a non-owner before the read and an unregistered field without echoing it", async () => {
    member(WorkspaceRole.ADMIN);
    await expect(run("readObservationPrograms", false)).resolves.toMatchObject({ ok: false, code: "not_owner" });
    member(WorkspaceRole.OWNER);
    const smuggled = await run("readObservationPrograms", false, { workspaceId: "secret-ws" });
    expect(smuggled).toMatchObject({ ok: false, code: "input_invalid" });
    expect(JSON.stringify(smuggled)).not.toContain("secret-ws");
    expect(list).not.toHaveBeenCalled();
  });

  it.each([
    [new ObservationAuthorizationDeniedError(["workspace_owner_required"]), "observation_denied"],
    [new ObservationConflictError(["program_expiry_changed"]), "observation_conflict"],
    [new Error("private sql detail"), "unavailable"],
  ] as const)("maps a refusal to a closed code (%s)", async (error, code) => {
    list.mockRejectedValueOnce(error);
    const result = await run("readObservationPrograms", false);
    expect(result).toMatchObject({ ok: false, code });
    expect(JSON.stringify(result)).not.toMatch(/private/);
  });
});

describe("governance access", () => {
  it("keeps registration OWNER-only and leaves CEO/guardian acts to the binding check", () => {
    expect(keys.filter((key) => CAIO_GOVERNANCE_OPERATIONS[key].access === "principal_bound").sort()).toEqual([
      "activateMandate", "recordGuardianStop", "resumeGuardianStop", "revokeMandate", "suspendMandate",
    ]);
  });

  it("treats an inactive or missing membership as not owner for registration", async () => {
    member(WorkspaceRole.OWNER, MembershipStatus.INACTIVE);
    await expect(run("registerPrincipalBinding")).resolves.toMatchObject({ ok: false, code: "not_owner" });
    dbMock.membership.findUnique.mockResolvedValue(null);
    await expect(run("createMandateDraft")).resolves.toMatchObject({ ok: false, code: "not_owner" });
    expect(governanceMock.registerCaioPrincipalBinding).not.toHaveBeenCalled();
    expect(governanceMock.createCaioMandateDraft).not.toHaveBeenCalled();
  });

  it("uses English copy for an en-US workspace", async () => {
    member(WorkspaceRole.MEMBER, MembershipStatus.ACTIVE, "en-US");
    await expect(run("registerPrincipalBinding"))
      .resolves.toMatchObject({ message: "Only the workspace owner can perform this operation." });
  });
});

describe("governance schemas", () => {
  it("rejects colon-bearing principal refs on every CEO/guardian field", () => {
    expect(registerPrincipalBindingSchema.safeParse({ ...inputs.registerPrincipalBinding, principalRef: "ceo:primary" }).success).toBe(false);
    expect(mandateTransitionSchema.safeParse({ ...inputs.activateMandate, actorCeoRef: "ceo:primary" }).success).toBe(false);
    expect(guardianStopSchema.safeParse({ ...inputs.recordGuardianStop, guardianRef: "g:1" }).success).toBe(false);
    expect(resumeGuardianStopSchema.safeParse({ ...inputs.resumeGuardianStop, actorCeoRef: "c:1" }).success).toBe(false);
  });

  it("rejects out-of-set kinds and stages and malformed instants, and keeps mandate instants as ISO strings", () => {
    expect(registerPrincipalBindingSchema.safeParse({ ...inputs.registerPrincipalBinding, principalKind: "owner" }).success).toBe(false);
    expect(createMandateDraftSchema.safeParse({ ...inputs.createMandateDraft, stage: "authorized_execute" }).success).toBe(false);
    expect(createMandateDraftSchema.safeParse({ ...inputs.createMandateDraft, validFrom: "yesterday" }).success).toBe(false);
    expect(createMandateDraftSchema.parse(inputs.createMandateDraft).validFrom).toBe(ISO);
  });
});

describe("parseCaioGovernanceCliArgs", () => {
  const base = ["--operation=activateMandate", "--workspace-id=ws", "--actor-user-id=u", "--input-file=in.json"];

  it("defaults to validation only and requires an explicit --apply", () => {
    expect(parseCaioGovernanceCliArgs(base)).toEqual({
      mode: "run", operation: "activateMandate", workspaceId: "ws", actorUserId: "u", inputFile: "in.json", apply: false, json: false,
    });
    expect(parseCaioGovernanceCliArgs([...base, "--apply"])).toMatchObject({ mode: "run", apply: true });
    expect(parseCaioGovernanceCliArgs([...base, "--json"])).toMatchObject({ mode: "run", apply: false, json: true });
  });

  it.each(["confirmCatalogInventory", "withdrawCatalogInventoryConfirmation", "renewObservationProgram"] as const)(
    "runs the OWNER write %s validate-only by default and with --apply on request, input on stdin",
    (operation) => {
      const write = [`--operation=${operation}`, "--workspace-id=ws", "--actor-user-id=u", "--input-file=/dev/stdin"];
      expect(parseCaioGovernanceCliArgs(write)).toEqual({
        mode: "run", operation, workspaceId: "ws", actorUserId: "u", inputFile: "/dev/stdin", apply: false, json: false,
      });
      expect(parseCaioGovernanceCliArgs([...write, "--apply", "--json"])).toMatchObject({ mode: "run", operation, apply: true, json: true });
    },
  );

  it("prints a template for a known operation, compact with --json", () => {
    expect(parseCaioGovernanceCliArgs(["--template=recordGuardianStop"]))
      .toEqual({ mode: "template", operation: "recordGuardianStop", json: false });
    expect(parseCaioGovernanceCliArgs(["--template=readAssetInventoryConfirmation", "--json"]))
      .toEqual({ mode: "template", operation: "readAssetInventoryConfirmation", json: true });
    expect(parseCaioGovernanceCliArgs(["--template=readObservationPrograms", "--json"]))
      .toEqual({ mode: "template", operation: "readObservationPrograms", json: true });
    expect(parseCaioGovernanceCliArgs(["--template=confirmCatalogInventory", "--json"]))
      .toEqual({ mode: "template", operation: "confirmCatalogInventory", json: true });
  });

  it("answers --help alone, offline, listing every operation and marking the read-only ones", () => {
    expect(parseCaioGovernanceCliArgs(["--help"])).toEqual({ mode: "help" });
    const usage = caioGovernanceCliUsage();
    for (const key of allKeys) expect(usage).toContain(key);
    expect(usage).toMatch(/readAssetInventoryConfirmation\s+actor=owner access=owner \(read-only\)/);
    expect(usage).toMatch(/readObservationPrograms\s+actor=owner access=owner \(read-only\)/);
    expect(usage).toMatch(/confirmCatalogInventory\s+actor=owner access=owner \(write, needs --apply\)/);
    expect(usage).toMatch(/withdrawCatalogInventoryConfirmation\s+actor=owner access=owner \(write, needs --apply\)/);
    expect(usage).toMatch(/renewObservationProgram\s+actor=owner access=owner \(write, needs --apply\)/);
    expect(usage).toContain("--input-file=/dev/stdin");
    expect(usage).toMatch(/--json/);
    // The usage text describes the real output: indented by default, one line with --json.
    expect(usage).toMatch(/default\s+output is indented multi-line JSON/);
    expect(usage).not.toMatch(/same line/);
    // The help path never reads the database.
    expect(dbMock.membership.findUnique).not.toHaveBeenCalled();
  });

  it.each(["readAssetInventoryConfirmation", "readObservationPrograms"] as const)(
    "runs the read-only query %s without --apply and refuses --apply on it",
    (operation) => {
      const read = [`--operation=${operation}`, ...base.slice(1)];
      expect(parseCaioGovernanceCliArgs(read)).toMatchObject({ mode: "run", operation, apply: false });
      expect(parseCaioGovernanceCliArgs([...read, "--apply"]))
        .toEqual({ mode: "invalid", reason: "read_only_operation_takes_no_apply" });
    },
  );

  it.each([
    [["--operation=activateMandate"], "missing_argument"],
    [[...base, "--operation=revokeMandate"], "duplicate_argument"],
    [[...base, "--apply", "--apply"], "duplicate_argument"],
    [[...base, "--force"], "unknown_argument"],
    [[...base, "--apply=true"], "unknown_argument"],
    [["--operation=grantAuthority", ...base.slice(1)], "unknown_operation"],
    [["--template=grantAuthority"], "unknown_operation"],
    [["--template=activateMandate", "--apply"], "template_takes_no_other_arguments"],
    [["--help", "--json"], "help_takes_no_other_arguments"],
    [["--help", "--help"], "duplicate_argument"],
    [[...base, "--json", "--json"], "duplicate_argument"],
  ] as const)("refuses %j with %s", (argv, reason) => {
    expect(parseCaioGovernanceCliArgs(argv)).toEqual({ mode: "invalid", reason });
  });
});
