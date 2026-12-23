import { WorkspaceRole } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { cacheMock, sessionMock, catalogMock, observationMock, gateMock, questionMock } = vi.hoisted(() => ({
  gateMock: {
    recordCaioInitializationAssessment: vi.fn(),
    acceptCaioInitializationGate: vi.fn(),
    revokeCaioInitializationGate: vi.fn(),
    getCaioInitializationGateStatus: vi.fn(),
  },
  questionMock: {
    selectCaioOperatingQuestions: vi.fn(),
    bindCurrentCaioQuestionSelectionToDecisionRecords: vi.fn(),
  },
  catalogMock: {
    createDataAssetCatalogEntry: vi.fn(),
    recordDataAssetClassificationReceipt: vi.fn(),
    recordDataAssetAuthorizationReceipt: vi.fn(),
    recordDataAssetConnectionReceipt: vi.fn(),
    recordDataAssetInitializationReceipt: vi.fn(),
    confirmDataAssetInventory: vi.fn(),
    withdrawDataAssetInventoryConfirmation: vi.fn(),
  },
  observationMock: {
    createEnterpriseObservationProgram: vi.fn(),
    registerObservationSource: vi.fn(),
    renewEnterpriseObservationProgram: vi.fn(),
  },
  cacheMock: { revalidatePath: vi.fn() },
  sessionMock: { getCurrentWorkspaceSession: vi.fn() },
}));

vi.mock("next/cache", () => ({ revalidatePath: cacheMock.revalidatePath }));
vi.mock("@/lib/auth/session", () => ({
  getCurrentWorkspaceSession: sessionMock.getCurrentWorkspaceSession,
  getCurrentCaioOperatorSession: sessionMock.getCurrentWorkspaceSession,
}));

vi.mock("@/lib/stage1-owner-loop/data-asset-catalog.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/stage1-owner-loop/data-asset-catalog.service")>()),
  ...catalogMock,
}));
vi.mock("@/lib/stage1-owner-loop/observation.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/stage1-owner-loop/observation.service")>()),
  ...observationMock,
}));

vi.mock("@/lib/stage1-owner-loop/caio-initialization-gate-store.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/stage1-owner-loop/caio-initialization-gate-store.service")>()),
  ...gateMock,
}));

vi.mock("@/lib/stage1-owner-loop/caio-operating-question-store.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/stage1-owner-loop/caio-operating-question-store.service")>()),
  ...questionMock,
}));

import { CaioInitializationGateStoreError } from "@/lib/stage1-owner-loop/caio-initialization-gate-store.service";
import { CaioOperatingQuestionStoreError } from "@/lib/stage1-owner-loop/caio-operating-question-store.service";
import { DataAssetCatalogConflictError } from "@/lib/stage1-owner-loop/data-asset-catalog.service";
import { ObservationAuthorizationDeniedError } from "@/lib/stage1-owner-loop/observation.service";

import {
  acceptInitializationGateAction,
  bindQuestionSelectionAction,
  recordInitializationAssessmentAction,
  selectOperatingQuestionsAction,
  revokeInitializationGateAction,
  createCatalogEntryAction,
  createObservationProgramAction,
  recordCatalogAuthorizationAction,
  recordCatalogClassificationAction,
  recordCatalogConnectionAction,
  recordCatalogInitializationAction,
  registerObservationSourceAction,
  confirmCatalogInventoryAction,
  withdrawCatalogInventoryConfirmationAction,
  renewObservationProgramAction,
} from "./actions";
import { summarizeOperationResult } from "./run-owner-operation";

function session(role: WorkspaceRole = WorkspaceRole.OWNER, defaultLocale = "zh-CN") {
  return {
    user: { id: "user_owner", name: "Owner Name" },
    membership: { role },
    workspace: { id: "workspace_1", defaultLocale },
  };
}

const ISO = "2026-09-15T08:00:00.000Z";
const LATER = "2026-09-22T08:00:00.000Z";

type Case = Readonly<{
  name: string;
  action: (input: unknown) => Promise<unknown>;
  service: ReturnType<typeof vi.fn>;
  input: Record<string, unknown>;
  /** owner: OWNER pre-check; principal_bound: the service authorizes by the CEO binding. */
  access: "owner" | "principal_bound";
  rejection: readonly [Error, string];
  /** Input fields the schema converts before the service (ISO string → Date). */
  dateFields?: readonly string[];
  /** Summary the action returns for the default service result, when the action reshapes it. */
  summary?: Record<string, unknown>;
}>;

const stageBase = { assetId: "asset_1", receiptId: "receipt_1", idempotencyKey: "idem_1", expectedVersion: 1, evidenceRefs: ["evidence:1"] };
const catalogConflict = [new DataAssetCatalogConflictError(["private_conflict"]), "catalog_conflict"] as const;

const catalogCases: readonly Case[] = [
  { name: "createCatalogEntry", access: "owner", action: createCatalogEntryAction, service: catalogMock.createDataAssetCatalogEntry,
    rejection: catalogConflict, dateFields: ["nextReviewAt"],
    input: { assetKey: "activity", sourceSystemRef: "system:core-db", displayName: "Activity", sourceKind: "relational_database",
      businessDomain: "operations", businessOwnerRef: "owner:operations", purpose: "Observe aggregates", scopeRefs: ["scope:workspace"],
      recommendedAccessMode: "read_only_replica", retentionDays: 90, freshnessSlaMinutes: 10, residencyRequirements: ["domestic"],
      blindSpots: [], blockerCodes: [], riskOwnerRef: null, nextReviewAt: LATER, evidenceRefs: ["evidence:1"] } },
  { name: "recordCatalogClassification", access: "owner", action: recordCatalogClassificationAction,
    service: catalogMock.recordDataAssetClassificationReceipt, rejection: catalogConflict,
    input: { ...stageBase, dataShape: "structured", sensitivity: "confidential", processingDisposition: "local_only", technicalFeasibility: "feasible" } },
  { name: "recordCatalogAuthorization", access: "owner", action: recordCatalogAuthorizationAction,
    service: catalogMock.recordDataAssetAuthorizationReceipt, rejection: catalogConflict, dateFields: ["validFrom", "validUntil"],
    input: { ...stageBase, authorizationStatus: "authorized", authorizationRef: "authorization:1", scopeRefs: ["scope:workspace"],
      consentRefs: [], validFrom: ISO, validUntil: LATER, reasonCodes: ["owner_approved"] } },
  { name: "recordCatalogConnection", access: "owner", action: recordCatalogConnectionAction,
    service: catalogMock.recordDataAssetConnectionReceipt, rejection: catalogConflict,
    input: { ...stageBase, connectionStatus: "connected", accessMode: "read_only_replica", connectorRef: "connector:1", secretRef: null,
      authorizationReceiptRef: "receipt:auth-1", observationSourceRef: null, reasonCodes: [] } },
  { name: "recordCatalogInitialization", access: "owner", action: recordCatalogInitializationAction,
    service: catalogMock.recordDataAssetInitializationReceipt, rejection: catalogConflict,
    input: { ...stageBase, initializationStatus: "initialized", connectionReceiptRef: "receipt:conn-1", observationRunRefs: ["run:1"],
      schemaMappingRefs: [], companyMemoryRefs: [], temporalContextSnapshotRef: null, reasonCodes: [] } },
  { name: "createObservationProgram", access: "owner", action: createObservationProgramAction,
    service: observationMock.createEnterpriseObservationProgram, dateFields: ["startsAt", "expiresAt"],
    rejection: [new ObservationAuthorizationDeniedError(["private_denied"]), "observation_denied"],
    input: { purpose: "Observe operations", scopeRefs: ["scope:workspace"], dataCategories: ["operations_aggregate"],
      startsAt: ISO, expiresAt: LATER, retentionDays: 90, authorizationRef: "authorization:1" } },
  { name: "registerObservationSource", access: "owner", action: registerObservationSourceAction,
    service: observationMock.registerObservationSource,
    rejection: [new ObservationAuthorizationDeniedError(["private_denied"]), "observation_denied"],
    input: { programId: "program_1", catalogEntryId: "asset_1", sourceKey: "activity", sourceKind: "relational_database",
      accessMode: "read_only_replica", ownerRef: "owner:operations", freshnessSlaMinutes: 10, sensitivity: "confidential",
      authorizationRef: "authorization:1", secretRef: "managed-ref:activity", retentionDays: 90 } },
  { name: "confirmCatalogInventory", access: "owner", action: confirmCatalogInventoryAction,
    service: catalogMock.confirmDataAssetInventory, rejection: catalogConflict,
    input: { assetId: "asset_1", expectedVersion: 3, reason: "Owner reviewed the inventory", evidenceRefs: ["evidence:1"] } },
  { name: "withdrawCatalogInventoryConfirmation", access: "owner", action: withdrawCatalogInventoryConfirmationAction,
    service: catalogMock.withdrawDataAssetInventoryConfirmation, rejection: catalogConflict,
    input: { assetId: "asset_1", expectedVersion: 3, reason: "Owner withdrew the confirmation", evidenceRefs: ["evidence:1"] } },
  { name: "renewObservationProgram", access: "owner", action: renewObservationProgramAction,
    service: observationMock.renewEnterpriseObservationProgram, dateFields: ["expectedExpiresAt", "expiresAt"],
    rejection: [new ObservationAuthorizationDeniedError(["private_denied"]), "observation_denied"],
    input: { programId: "program_1", expectedAuthorizationVersion: 1, expectedExpiresAt: LATER,
      expiresAt: "2036-09-22T08:00:00.000Z", reason: "Owner renewed the observation authorization" } },
];

const gateRejection = [new CaioInitializationGateStoreError("private gate detail"), "initialization_rejected"] as const;

const gateCases: readonly Case[] = [
  { name: "recordInitializationAssessment", access: "owner", action: recordInitializationAssessmentAction,
    service: gateMock.recordCaioInitializationAssessment, rejection: gateRejection,
    input: { mandateRecordId: "mandate_1", evaluationKey: "g0-2026-09-15" } },
  { name: "acceptInitializationGate", access: "principal_bound", action: acceptInitializationGateAction,
    service: gateMock.acceptCaioInitializationGate, rejection: gateRejection,
    input: { assessmentId: "assessment_1", ceoPrincipalRef: "ceo-primary", idempotencyKey: "accept_1",
      inventoryConfirmationRef: "inventory:1", customerAcceptanceRef: "acceptance:1", acceptedExceptionRefs: [],
      reasonCodes: ["ready"], evidenceRefs: ["evidence:g0-1"] } },
  { name: "revokeInitializationGate", access: "principal_bound", action: revokeInitializationGateAction,
    service: gateMock.revokeCaioInitializationGate, rejection: gateRejection,
    input: { ceoPrincipalRef: "ceo-primary", idempotencyKey: "revoke_1", reasonCodes: ["withdrawn"], evidenceRefs: ["evidence:r-1"] } },
];

const selectionRejection = [new CaioOperatingQuestionStoreError("private selection detail", ["private_reason"]), "selection_rejected"] as const;
const selectionItem = {
  questionId: "question-1", questionOverride: null, goal: "Validate one operating priority",
  successMetrics: [{ metricKey: "metric-1", target: "Improve the governed baseline" }], priority: 1,
  implementationScopeRefs: ["scope:review-only"], ownerRef: null, reviewerRef: null, startsAt: null, endsAt: null,
  prohibitedActions: ["external_side_effect"],
};

const selectionCases: readonly Case[] = [
  { name: "selectOperatingQuestions", access: "principal_bound", action: selectOperatingQuestionsAction,
    service: questionMock.selectCaioOperatingQuestions, rejection: selectionRejection,
    input: { expectedPortfolioId: "portfolio_1", ceoPrincipalRef: "ceo-primary", idempotencyKey: "select_1",
      selections: [selectionItem], reasonCodes: ["highest_leverage"], evidenceRefs: ["evidence:portfolio-1"] } },
  { name: "bindQuestionSelection", access: "principal_bound", action: bindQuestionSelectionAction,
    service: questionMock.bindCurrentCaioQuestionSelectionToDecisionRecords, rejection: selectionRejection,
    summary: { "receipt.receiptId": "record_1", replayed: false },
    input: { expectedSelectionReceiptId: "selection_receipt_1", ceoPrincipalRef: "ceo-primary" } },
];

const allCases: readonly Case[] = [...catalogCases, ...gateCases, ...selectionCases];

beforeEach(() => {
  vi.clearAllMocks();
  sessionMock.getCurrentWorkspaceSession.mockResolvedValue(session());
  gateMock.getCaioInitializationGateStatus.mockResolvedValue({ status: "accepted", receipt: null, staleReasons: [] });
  for (const { service } of allCases) service.mockResolvedValue({ id: "record_1", status: "draft", secretField: "x" });
  questionMock.bindCurrentCaioQuestionSelectionToDecisionRecords.mockResolvedValue({
    selectionReceipt: { receiptId: "record_1", selectionsJson: "private" }, bindings: [{ bindingId: "b1", replayed: false }],
  });
});

describe("summarizeOperationResult", () => {
  it("keeps only whitelisted scalar identity and state fields", () => {
    expect(summarizeOperationResult({ id: "a", status: "active", version: 3, payloadJson: "{}", nested: { id: "b" } }))
      .toEqual({ id: "a", status: "active", version: 3 });
    expect(summarizeOperationResult(undefined)).toEqual({});
    expect(summarizeOperationResult("text")).toEqual({});
  });

  it("surfaces the identifiers operators need from the real service result shapes", () => {
    expect(summarizeOperationResult({ mandateId: "m1", status: "draft", grantBasisRefs: ["x"], authorityEffect: "none" }))
      .toEqual({ mandateId: "m1", status: "draft" });
    expect(summarizeOperationResult({ stop: { stopId: "s1", reason: "private reason" }, mandate: { mandateId: "m1", status: "suspended" } }))
      .toEqual({ "stop.stopId": "s1", "mandate.mandateId": "m1", "mandate.status": "suspended" });
    expect(summarizeOperationResult({ assessment: { assessmentId: "a1", basisHash: "h" }, diagnostics: ["private"], replayed: false }))
      .toEqual({ "assessment.assessmentId": "a1", replayed: false });
    expect(summarizeOperationResult({ entry: { assetId: "as1", version: 2, purpose: "private" }, receipt: { receiptId: "r1" }, replayed: true }))
      .toEqual({ "entry.assetId": "as1", "entry.version": 2, "receipt.receiptId": "r1", replayed: true });
    expect(summarizeOperationResult({ programId: "p1", sourceId: "src1", status: "active" }))
      .toEqual({ programId: "p1", sourceId: "src1", status: "active" });
  });

  it("returns a renewed program's expiry as an ISO string, and summarizes each listed row with the same whitelist", () => {
    expect(summarizeOperationResult({ id: "p1", status: "ACTIVE", expiresAt: new Date("2027-01-01T00:00:00.000Z"), purpose: "private" }))
      .toEqual({ id: "p1", status: "ACTIVE", expiresAt: "2027-01-01T00:00:00.000Z" });
    expect(summarizeOperationResult({ expiresAt: new Date(Number.NaN) })).toEqual({});
    expect(summarizeOperationResult({ items: [{ programId: "p1", state: "expired", reason: "private" }, "skip", null] }))
      .toEqual({ itemCount: 3, totalCount: 3, truncated: false, "items.0.programId": "p1", "items.0.state": "expired" });
    const many = summarizeOperationResult({ items: Array.from({ length: 60 }, (_, index) => ({ programId: `p${index}` })) });
    expect(many.itemCount).toBe(50);
    expect(many).not.toHaveProperty("items.50.programId");
    // Cut by the summary itself: the rows left out are still counted and flagged.
    expect(many).toMatchObject({ totalCount: 60, truncated: true });
  });

  it("lets expiresAt out as the only timestamp, in rows, wrappers and at the top, and drops every other Date", () => {
    const expiry = new Date("2027-01-01T00:00:00.000Z");
    const other = new Date("2026-01-01T00:00:00.000Z");
    expect(summarizeOperationResult({
      programId: "p1", expiresAt: expiry, startsAt: other, createdAt: other, revokedAt: other,
      // A whitelisted name carrying a Date that is not expiresAt stays out too.
      id: other, status: other,
    })).toEqual({ programId: "p1", expiresAt: "2027-01-01T00:00:00.000Z" });
    expect(summarizeOperationResult({ program: { id: "p1", expiresAt: expiry, startsAt: other } }))
      .toEqual({ "program.id": "p1", "program.expiresAt": "2027-01-01T00:00:00.000Z" });
    expect(summarizeOperationResult({ items: [{ programId: "p1", expiresAt: expiry, startsAt: other }, { programId: "p2", expiresAt: new Date(Number.NaN) }] }))
      .toEqual({
        itemCount: 2, totalCount: 2, truncated: false,
        "items.0.programId": "p1", "items.0.expiresAt": "2027-01-01T00:00:00.000Z",
        "items.1.programId": "p2",
      });
    // A string or null expiresAt passes as the scalar it is.
    expect(summarizeOperationResult({ expiresAt: null })).toEqual({ expiresAt: null });
  });

  it("carries the service's total and truncation next to a listing", () => {
    const rows = [{ programId: "p1" }, { programId: "p2" }];
    expect(summarizeOperationResult({ items: rows, totalCount: 75, truncated: true }))
      .toMatchObject({ itemCount: 2, totalCount: 75, truncated: true });
    expect(summarizeOperationResult({ items: rows, totalCount: 2, truncated: false }))
      .toMatchObject({ itemCount: 2, totalCount: 2, truncated: false });
    // A total the service did not report, or one smaller than the rows it sent, is not trusted.
    for (const totalCount of [undefined, 1, -1, 2.5, "75", Number.NaN]) {
      expect(summarizeOperationResult({ items: rows, totalCount })).toMatchObject({ itemCount: 2, totalCount: 2, truncated: false });
    }
    // A total above the rows marks truncation even without the service flag.
    expect(summarizeOperationResult({ items: rows, totalCount: 3 })).toMatchObject({ totalCount: 3, truncated: true });
    // The service's own truncation flag is kept when its total is missing or unusable.
    for (const totalCount of [undefined, 1, 2.5, "9"]) {
      expect(summarizeOperationResult({ items: rows, totalCount, truncated: true }))
        .toMatchObject({ itemCount: 2, totalCount: 2, truncated: true });
    }
    // Results without a listing carry none of the three keys.
    expect(summarizeOperationResult({ programId: "p1", totalCount: 9, truncated: true })).toEqual({ programId: "p1" });
  });
});

describe.each(allCases)("$name action", ({ action, service, input, access, rejection, dateFields, summary }) => {
  it.each([WorkspaceRole.ADMIN, WorkspaceRole.MEMBER])("applies the declared access rule for %s", async (role) => {
    sessionMock.getCurrentWorkspaceSession.mockResolvedValue(session(role));
    if (access === "owner") {
      await expect(action(input)).resolves.toMatchObject({ ok: false, code: "not_owner" });
      expect(service).not.toHaveBeenCalled();
      expect(cacheMock.revalidatePath).not.toHaveBeenCalled();
    } else {
      // A bound CEO need not be the workspace OWNER; the service decides.
      await expect(action(input)).resolves.toMatchObject({ ok: true });
      expect(service).toHaveBeenCalledTimes(1);
      expect(service.mock.calls[0][0]).toMatchObject({ actorUserId: "user_owner" });
    }
  });

  it("refuses malformed input without calling the service", async () => {
    await expect(action({ ...input, injected: true })).resolves.toMatchObject({ ok: false, code: "input_invalid" });
    await expect(action(null)).resolves.toMatchObject({ ok: false, code: "input_invalid" });
    expect(service).not.toHaveBeenCalled();
  });

  it("injects session identity, never trusts the client for it, and returns a summary", async () => {
    const result = await action(input);
    expect(result).toEqual({ ok: true, value: summary ?? { id: "record_1", status: "draft" } });
    expect(service).toHaveBeenCalledTimes(1);
    const args = service.mock.calls[0][0];
    expect(args).toMatchObject({ workspaceId: "workspace_1", actorUserId: "user_owner", english: false });
    for (const [key, value] of Object.entries(input)) {
      if (dateFields?.includes(key)) {
        expect(args[key]).toBeInstanceOf(Date);
        expect((args[key] as Date).toISOString()).toBe(value);
      } else {
        expect(args[key]).toEqual(value);
      }
    }
    expect(cacheMock.revalidatePath).toHaveBeenCalledWith("/caio");
    expect(cacheMock.revalidatePath).toHaveBeenCalledWith("/caio/operator");
  });

  it("maps service rejections to a closed code without leaking the service message", async () => {
    const [error, code] = rejection;
    service.mockRejectedValue(error);
    const result = await action(input);
    expect(result).toMatchObject({ ok: false, code });
    expect(JSON.stringify(result)).not.toMatch(/private/);
    expect(cacheMock.revalidatePath).not.toHaveBeenCalled();
  });

  it("maps unexpected failures to unavailable", async () => {
    service.mockRejectedValue(new Error("connection refused at private host"));
    const result = await action(input);
    expect(result).toMatchObject({ ok: false, code: "unavailable" });
    expect(JSON.stringify(result)).not.toContain("private host");
  });
});

describe("session-derived actor name", () => {
  it.each([
    [createObservationProgramAction, observationMock.createEnterpriseObservationProgram, "createObservationProgram"],
    [registerObservationSourceAction, observationMock.registerObservationSource, "registerObservationSource"],
    [confirmCatalogInventoryAction, catalogMock.confirmDataAssetInventory, "confirmCatalogInventory"],
    [withdrawCatalogInventoryConfirmationAction, catalogMock.withdrawDataAssetInventoryConfirmation, "withdrawCatalogInventoryConfirmation"],
    [renewObservationProgramAction, observationMock.renewEnterpriseObservationProgram, "renewObservationProgram"],
    [createCatalogEntryAction, catalogMock.createDataAssetCatalogEntry, "createCatalogEntry"],
  ] as const)("passes actorName from the session (%#)", async (action, service, name) => {
    // Looked up by name, not position, so adding cases elsewhere in the list cannot shift them.
    const entry = catalogCases.find((candidate) => candidate.name === name);
    if (!entry) throw new Error(`missing case ${name}`);
    await action(entry.input);
    expect(service.mock.calls[0][0]).toMatchObject({ actorName: "Owner Name" });
  });
});

describe("access classification", () => {
  it("keeps registration OWNER-only and leaves CEO acts to the service's binding check", () => {
    expect(allCases.filter((c) => c.access === "principal_bound").map((c) => c.name).sort()).toEqual([
      "acceptInitializationGate", "bindQuestionSelection", "revokeInitializationGate", "selectOperatingQuestions",
    ]);
  });
});

describe("CEO question selection", () => {
  it.each(["not_accepted", "stale", "revoked"] as const)("fails closed when the current G0 is %s", async (status) => {
    gateMock.getCaioInitializationGateStatus.mockResolvedValue({ status, receipt: null, staleReasons: ["private_stale_reason"] });
    for (const { action, service, input } of selectionCases) {
      const result = await action(input);
      expect(result).toMatchObject({ ok: false, code: "g0_not_accepted" });
      expect(JSON.stringify(result)).not.toContain("private");
      expect(service).not.toHaveBeenCalled();
    }
    expect(gateMock.getCaioInitializationGateStatus).toHaveBeenCalledWith({
      workspaceId: "workspace_1", actorUserId: "user_owner", english: false,
    });
    expect(cacheMock.revalidatePath).not.toHaveBeenCalled();
  });

  it("maps a concurrent selection conflict to a retryable code", async () => {
    questionMock.selectCaioOperatingQuestions.mockRejectedValue(
      new CaioOperatingQuestionStoreError("private", ["question_selection_concurrent_conflict"]),
    );
    await expect(selectOperatingQuestionsAction(selectionCases[0].input)).resolves.toMatchObject({ ok: false, code: "selection_conflict" });
  });

  it("returns only the selection receipt id and replay flag from the binding", async () => {
    questionMock.bindCurrentCaioQuestionSelectionToDecisionRecords.mockResolvedValue({
      selectionReceipt: { receiptId: "selection_receipt_1", selections: ["private"] },
      bindings: [{ bindingId: "b1", decisionRecordId: "private-decision", replayed: true }, { bindingId: "b2", replayed: true }],
    });
    await expect(bindQuestionSelectionAction(selectionCases[1].input)).resolves.toEqual({
      ok: true, value: { "receipt.receiptId": "selection_receipt_1", replayed: true },
    });
  });
});

describe("G0 acceptance idempotency", () => {
  it("passes the client idempotency key through and returns the service's replay result unchanged", async () => {
    gateMock.acceptCaioInitializationGate.mockResolvedValue({ receiptId: "receipt_g0", status: "accepted", outcome: "replayed" });
    const first = await acceptInitializationGateAction(gateCases[1].input);
    const second = await acceptInitializationGateAction(gateCases[1].input);
    expect(first).toEqual(second);
    expect(first).toEqual({ ok: true, value: { receiptId: "receipt_g0", status: "accepted", outcome: "replayed" } });
    for (const call of gateMock.acceptCaioInitializationGate.mock.calls) expect(call[0].idempotencyKey).toBe("accept_1");
  });
});

describe("locale", () => {
  it("returns English copy for an en-US workspace", async () => {
    sessionMock.getCurrentWorkspaceSession.mockResolvedValue(session(WorkspaceRole.MEMBER, "en-US"));
    const result = await createCatalogEntryAction(catalogCases[0].input);
    expect(result).toMatchObject({ ok: false, message: "Only the workspace owner can perform this operation." });
  });
});
