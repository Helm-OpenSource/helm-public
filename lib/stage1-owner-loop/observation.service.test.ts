import { ActorType } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const { dbMock, auditMock, serviceGovernanceMock } = vi.hoisted(() => {
  const client = {
    membership: {
      findUnique: vi.fn(async () => ({ role: "OWNER", status: "ACTIVE" })),
    },
    enterpriseObservationProgram: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    dataAssetCatalogEntry: {
      findFirst: vi.fn(),
      updateMany: vi.fn(),
    },
    dataAssetStageReceipt: {
      findFirst: vi.fn(),
    },
    observationSource: {
      create: vi.fn(),
      findUnique: vi.fn(),
      updateMany: vi.fn(),
    },
    observationSourceRun: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      updateMany: vi.fn(),
    },
    $queryRaw: vi.fn(),
    $transaction: vi.fn(),
  };
  return {
    dbMock: client,
    auditMock: { writeAuditLog: vi.fn() },
    serviceGovernanceMock: { assertWorkspacePolicyServiceAccess: vi.fn() },
  };
});

vi.mock("@/lib/db", () => ({ db: dbMock }));
vi.mock("@/lib/audit", () => ({ writeAuditLog: auditMock.writeAuditLog }));
vi.mock("@/lib/auth/service-governance", () => ({
  assertWorkspacePolicyServiceAccess:
    serviceGovernanceMock.assertWorkspacePolicyServiceAccess,
}));

import {
  beginObservationSourceRun,
  completeObservationSourceRun,
  createEnterpriseObservationProgram,
  listEnterpriseObservationPrograms,
  OBSERVATION_PROGRAM_LISTING_LIMIT,
  ObservationConflictError,
  registerObservationSource,
  RENEWAL_MAX_HORIZON_DAYS,
  renewEnterpriseObservationProgram,
  revokeEnterpriseObservationProgram,
} from "./observation.service";

const startsAt = new Date("2026-07-01T00:00:00.000Z");
const expiresAt = new Date("2026-08-01T00:00:00.000Z");
const now = new Date("2026-07-18T00:00:00.000Z");

function program(overrides: Record<string, unknown> = {}) {
  return {
    id: "program-1",
    workspaceId: "workspace-1",
    purpose: "Observe operating facts for owner decisions",
    scopeRefs: JSON.stringify(["scope:company"]),
    dataCategories: JSON.stringify(["operations"]),
    startsAt,
    expiresAt,
    retentionDays: 30,
    authorizationRef: "authorization:owner-1",
    status: "ACTIVE",
    authorizationVersion: 1,
    runSequence: 0,
    revokedAt: null,
    revokedByRef: null,
    revocationReason: null,
    auditRefs: null,
    createdAt: startsAt,
    updatedAt: startsAt,
    ...overrides,
  };
}

function source(overrides: Record<string, unknown> = {}) {
  return {
    id: "source-1",
    workspaceId: "workspace-1",
    programId: "program-1",
    catalogEntryId: "asset-1",
    sourceKey: "crm-readonly",
    sourceKind: "crm",
    accessMode: "READ_ONLY_API",
    ownerRef: "owner-1",
    freshnessSlaMinutes: 60,
    sensitivity: "CONFIDENTIAL",
    authorizationRef: "authorization:owner-1",
    secretRef: "secret-manager:crm-readonly",
    retentionDays: 30,
    status: "ACTIVE",
    lastObservedAt: null,
    createdAt: startsAt,
    updatedAt: startsAt,
    catalogEntry: catalogAsset(),
    compatibilityReceipt: null,
    ...overrides,
  };
}

function catalogAsset(overrides: Record<string, unknown> = {}) {
  return {
    id: "asset-1",
    workspaceId: "workspace-1",
    assetKey: "crm-primary",
    sourceSystemRef: "system:crm-primary",
    displayName: "Primary CRM",
    sourceKind: "crm",
    businessDomain: "sales",
    businessOwnerRef: "role:sales-operations",
    dataShape: "STRUCTURED",
    sensitivity: "CONFIDENTIAL",
    processingDisposition: "LOCAL_ONLY",
    inventoryStatus: "INVENTORIED",
    classificationStatus: "CLASSIFIED",
    authorizationStatus: "AUTHORIZED",
    connectionStatus: "CONNECTED",
    initializationStatus: "NOT_STARTED",
    purpose: "Observe operating facts for owner decisions",
    scopeRefs: JSON.stringify(["scope:company"]),
    authorizationRef: "authorization:owner-1",
    authorizationValidFrom: startsAt,
    authorizationValidUntil: expiresAt,
    consentRefs: JSON.stringify([]),
    recommendedAccessMode: "READ_ONLY_API",
    connectorRef: "connector:crm",
    retentionDays: 30,
    freshnessSlaMinutes: 60,
    residencyRequirements: JSON.stringify(["region:cn"]),
    blindSpots: JSON.stringify([]),
    blockerCodes: JSON.stringify([]),
    riskOwnerRef: "role:security",
    nextReviewAt: expiresAt,
    observationSourceRefs: JSON.stringify(["source-1"]),
    observationRunRefs: JSON.stringify([]),
    evidenceRefs: JSON.stringify(["evidence:asset"]),
    classificationReceiptRef: "receipt-classification-1",
    authorizationReceiptRef: "receipt-authorization-1",
    connectionReceiptRef: "receipt-connection-1",
    initializationReceiptRef: null,
    version: 4,
    createdAt: startsAt,
    updatedAt: startsAt,
    ...overrides,
  };
}

function run(overrides: Record<string, unknown> = {}) {
  return {
    id: "run-1",
    workspaceId: "workspace-1",
    programId: "program-1",
    sourceId: "source-1",
    executionKey: "execution-1",
    authorizationVersion: 1,
    windowStart: new Date("2026-07-17T00:00:00.000Z"),
    windowEnd: new Date("2026-07-18T00:00:00.000Z"),
    status: "RUNNING",
    observedAt: null,
    summaryHash: null,
    completenessPercent: null,
    freshness: "UNKNOWN",
    outcome: "UNKNOWN",
    evidenceRefs: null,
    errorCodes: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("Stage 1 observation runtime", () => {
  // 夹具是绝对日期（授权窗上界 expiresAt = 2026-08-01），而被测服务用的是真实时钟：
  // 一旦真实时间越过该上界，窗口检查先于"程序未激活"检查触发，用例从 2026-08-02 起必然失败，
  // 且会卡死所有下游构建（本仓 npm test 是 control-plane source-owner-gate 的一部分）。
  // 冻结系统时钟到夹具锚点 now，使全部日期关系恒定成立——用例永久确定性，不随日历漂移。
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    vi.clearAllMocks();
    dbMock.$transaction.mockImplementation(
      (callback: (tx: typeof dbMock) => unknown) => callback(dbMock),
    );
    dbMock.$queryRaw.mockResolvedValue([{ id: "locked-row" }]);
    serviceGovernanceMock.assertWorkspacePolicyServiceAccess.mockResolvedValue(
      undefined,
    );
    auditMock.writeAuditLog.mockResolvedValue({ id: "audit-1" });
    dbMock.dataAssetStageReceipt.findFirst.mockResolvedValue({
      id: "receipt-current",
    });
    dbMock.dataAssetCatalogEntry.updateMany.mockResolvedValue({ count: 1 });
  });

  afterAll(() => {
    vi.useRealTimers();
  });

  it("refuses a program write when the membership was deactivated after the outer gate (TOCTOU)", async () => {
    dbMock.membership.findUnique.mockResolvedValueOnce({
      role: "OWNER",
      status: "INACTIVE",
    });
    const startsAt = new Date("2026-07-23T00:00:00.000Z");
    const expiresAt = new Date("2026-08-23T00:00:00.000Z");
    await expect(
      createEnterpriseObservationProgram({
        workspaceId: "workspace-1",
        purpose: "Observe operating facts for owner decisions",
        scopeRefs: ["scope:company"],
        dataCategories: ["operations"],
        startsAt,
        expiresAt,
        retentionDays: 30,
        authorizationRef: "authorization:owner-1",
        actorName: "Owner",
        actorUserId: "owner-1",
      }),
    ).rejects.toThrow(/workspace_policy_access_lost/);
    expect(dbMock.enterpriseObservationProgram.create).not.toHaveBeenCalled();
  });

  it("commits owner authorization and its audit through the same transaction client", async () => {
    dbMock.enterpriseObservationProgram.create.mockResolvedValue(program());

    await createEnterpriseObservationProgram({
      workspaceId: "workspace-1",
      purpose: "Observe operating facts for owner decisions",
      scopeRefs: ["scope:company"],
      dataCategories: ["operations"],
      startsAt,
      expiresAt,
      retentionDays: 30,
      authorizationRef: "authorization:owner-1",
      actorName: "Owner",
      actorUserId: "owner-1",
    });

    expect(dbMock.$transaction).toHaveBeenCalledTimes(1);
    expect(auditMock.writeAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actorType: ActorType.USER,
        actionType: "ENTERPRISE_OBSERVATION_AUTHORIZED",
        targetId: "program-1",
      }),
      { client: dbMock },
    );
  });

  it("propagates an authorization audit failure instead of accepting an unaudited grant", async () => {
    dbMock.enterpriseObservationProgram.create.mockResolvedValue(program());
    auditMock.writeAuditLog.mockRejectedValueOnce(
      new Error("audit unavailable"),
    );

    await expect(
      createEnterpriseObservationProgram({
        workspaceId: "workspace-1",
        purpose: "Observe operating facts for owner decisions",
        scopeRefs: ["scope:company"],
        dataCategories: ["operations"],
        startsAt,
        expiresAt,
        retentionDays: 30,
        authorizationRef: "authorization:owner-1",
        actorName: "Owner",
        actorUserId: "owner-1",
      }),
    ).rejects.toThrow("audit unavailable");

    expect(auditMock.writeAuditLog).toHaveBeenCalledWith(expect.any(Object), {
      client: dbMock,
    });
  });

  it("returns an existing execution without re-claiming authorization", async () => {
    const existing = run({ status: "SUCCEEDED", outcome: "SUCCESS" });
    dbMock.observationSource.findUnique.mockResolvedValue({
      ...source(),
      program: program(),
    });
    dbMock.observationSourceRun.findUnique.mockResolvedValue(existing);

    const result = await beginObservationSourceRun({
      workspaceId: "workspace-1",
      sourceKey: "crm-readonly",
      executionKey: "execution-1",
      windowStart: existing.windowStart,
      windowEnd: existing.windowEnd,
      now,
    });

    expect(result).toBe(existing);
    expect(
      dbMock.enterpriseObservationProgram.updateMany,
    ).not.toHaveBeenCalled();
    expect(dbMock.observationSourceRun.create).not.toHaveBeenCalled();
  });

  it("normalizes the source and execution keys before the idempotency lookup", async () => {
    const existing = run({ status: "SUCCEEDED", outcome: "SUCCESS" });
    dbMock.observationSource.findUnique.mockResolvedValue({
      ...source(),
      program: program(),
    });
    dbMock.observationSourceRun.findUnique.mockResolvedValue(existing);

    const result = await beginObservationSourceRun({
      workspaceId: "workspace-1",
      sourceKey: "  crm-readonly  ",
      executionKey: "  execution-1  ",
      windowStart: existing.windowStart,
      windowEnd: existing.windowEnd,
      now,
    });

    expect(result).toBe(existing);
    expect(dbMock.observationSource.findUnique).toHaveBeenCalledWith({
      where: {
        workspaceId_sourceKey: {
          workspaceId: "workspace-1",
          sourceKey: "crm-readonly",
        },
      },
      include: {
        program: true,
        catalogEntry: true,
        compatibilityReceipt: true,
      },
    });
    expect(dbMock.observationSourceRun.findUnique).toHaveBeenCalledWith({
      where: {
        sourceId_executionKey: {
          sourceId: "source-1",
          executionKey: "execution-1",
        },
      },
    });
  });

  // `now` is passed for the same reason every sibling case passes it: the
  // fixture's authorization window ends at a fixed instant, and a case that
  // omits it reads the wall clock instead. This one did, so it asserted the
  // revocation reason only until real time passed that instant — after which
  // it failed on `asset_authorization_window_inactive`, which is a fact about
  // the calendar, not about revocation.
  it("fails source registration when revocation wins the transactional active-program claim", async () => {
    dbMock.enterpriseObservationProgram.findFirst.mockResolvedValue(program());
    dbMock.dataAssetCatalogEntry.findFirst.mockResolvedValue(
      catalogAsset({ connectionStatus: "NOT_STARTED", connectorRef: null }),
    );
    dbMock.enterpriseObservationProgram.updateMany.mockResolvedValue({
      count: 0,
    });

    await expect(
      registerObservationSource({
        workspaceId: "workspace-1",
        programId: "program-1",
        catalogEntryId: "asset-1",
        sourceKey: "crm-readonly",
        sourceKind: "crm",
        accessMode: "read_only_api",
        ownerRef: "owner-1",
        freshnessSlaMinutes: 60,
        sensitivity: "confidential",
        authorizationRef: "authorization:owner-1",
        secretRef: "secret-manager:crm-readonly",
        retentionDays: 30,
        actorName: "Owner",
        actorUserId: "owner-1",
        now,
      }),
    ).rejects.toMatchObject({ reasons: ["program_not_active"] });

    expect(dbMock.observationSource.create).not.toHaveBeenCalled();
  });

  it("fails source registration when the current authorization receipt row is missing", async () => {
    dbMock.enterpriseObservationProgram.findFirst.mockResolvedValue(program());
    dbMock.dataAssetCatalogEntry.findFirst.mockResolvedValue(
      catalogAsset({ connectionStatus: "NOT_STARTED", connectorRef: null }),
    );
    dbMock.dataAssetStageReceipt.findFirst.mockResolvedValue(null);
    dbMock.enterpriseObservationProgram.updateMany.mockResolvedValue({
      count: 1,
    });
    dbMock.observationSource.create.mockResolvedValue(source());

    await expect(
      registerObservationSource({
        workspaceId: "workspace-1",
        programId: "program-1",
        catalogEntryId: "asset-1",
        sourceKey: "crm-readonly",
        sourceKind: "crm",
        accessMode: "read_only_api",
        ownerRef: "owner-1",
        freshnessSlaMinutes: 60,
        sensitivity: "confidential",
        authorizationRef: "authorization:owner-1",
        secretRef: "secret-manager:crm-readonly",
        retentionDays: 30,
        actorName: "Owner",
        actorUserId: "owner-1",
        now,
      }),
    ).rejects.toMatchObject({
      reasons: ["catalog_asset_authorization_receipt_missing"],
    });
    expect(dbMock.observationSource.create).not.toHaveBeenCalled();
  });

  it("fails source registration when an asset transition wins the atomic claim", async () => {
    dbMock.enterpriseObservationProgram.findFirst.mockResolvedValue(program());
    dbMock.dataAssetCatalogEntry.findFirst.mockResolvedValue(
      catalogAsset({ connectionStatus: "NOT_STARTED", connectorRef: null }),
    );
    dbMock.dataAssetCatalogEntry.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      registerObservationSource({
        workspaceId: "workspace-1",
        programId: "program-1",
        catalogEntryId: "asset-1",
        sourceKey: "crm-readonly",
        sourceKind: "crm",
        accessMode: "read_only_api",
        ownerRef: "owner-1",
        freshnessSlaMinutes: 60,
        sensitivity: "confidential",
        authorizationRef: "authorization:owner-1",
        secretRef: "secret-manager:crm-readonly",
        retentionDays: 30,
        actorName: "Owner",
        actorUserId: "owner-1",
        now,
      }),
    ).rejects.toMatchObject({ reasons: ["catalog_asset_claim_lost"] });

    expect(
      dbMock.enterpriseObservationProgram.updateMany,
    ).not.toHaveBeenCalled();
    expect(dbMock.observationSource.create).not.toHaveBeenCalled();
  });

  it("registers a catalog-bound source without copying its managed secret reference into the audit payload", async () => {
    dbMock.enterpriseObservationProgram.findFirst.mockResolvedValue(program());
    dbMock.dataAssetCatalogEntry.findFirst.mockResolvedValue(
      catalogAsset({ connectionStatus: "NOT_STARTED", connectorRef: null }),
    );
    dbMock.enterpriseObservationProgram.updateMany.mockResolvedValue({
      count: 1,
    });
    dbMock.observationSource.create.mockResolvedValue(source());

    await registerObservationSource({
      workspaceId: "workspace-1",
      programId: "program-1",
      catalogEntryId: "asset-1",
      sourceKey: "crm-readonly",
      sourceKind: "crm",
      accessMode: "read_only_api",
      ownerRef: "owner-1",
      freshnessSlaMinutes: 60,
      sensitivity: "confidential",
      authorizationRef: "authorization:owner-1",
      secretRef: "secret-manager:crm-readonly",
      retentionDays: 30,
      actorName: "Owner",
      actorUserId: "owner-1",
      now,
    });

    const [auditInput] = auditMock.writeAuditLog.mock.calls.at(-1) ?? [];
    expect(auditInput.payload).toEqual(
      expect.objectContaining({
        sourceKey: "crm-readonly",
        catalogEntryId: "asset-1",
        secretRefPresent: true,
      }),
    );
    expect(auditInput.payload).not.toHaveProperty("secretRef");
    expect(dbMock.$queryRaw).toHaveBeenCalledTimes(2);
    expect(
      dbMock.$queryRaw.mock.invocationCallOrder[1],
    ).toBeLessThan(
      dbMock.enterpriseObservationProgram.findFirst.mock
        .invocationCallOrder[0],
    );
    expect(
      dbMock.$queryRaw.mock.invocationCallOrder[0],
    ).toBeLessThan(
      dbMock.dataAssetCatalogEntry.findFirst.mock.invocationCallOrder[0],
    );
  });

  it("fails source registration when the catalog authorization has expired", async () => {
    dbMock.enterpriseObservationProgram.findFirst.mockResolvedValue(program());
    dbMock.dataAssetCatalogEntry.findFirst.mockResolvedValue(
      catalogAsset({
        connectionStatus: "NOT_STARTED",
        connectorRef: null,
        authorizationValidUntil: new Date("2026-07-17T00:00:00.000Z"),
      }),
    );

    await expect(
      registerObservationSource({
        workspaceId: "workspace-1",
        programId: "program-1",
        catalogEntryId: "asset-1",
        sourceKey: "crm-readonly",
        sourceKind: "crm",
        accessMode: "read_only_api",
        ownerRef: "owner-1",
        freshnessSlaMinutes: 60,
        sensitivity: "confidential",
        authorizationRef: "authorization:owner-1",
        secretRef: "secret-manager:crm-readonly",
        retentionDays: 30,
        actorName: "Owner",
        actorUserId: "owner-1",
        now,
      }),
    ).rejects.toMatchObject({
      reasons: ["asset_authorization_window_inactive"],
    });

    expect(dbMock.observationSource.create).not.toHaveBeenCalled();
  });

  it("fails closed when revocation wins the atomic authorization claim", async () => {
    dbMock.observationSource.findUnique.mockResolvedValue({
      ...source(),
      program: program(),
    });
    dbMock.observationSourceRun.findUnique.mockResolvedValue(null);
    dbMock.enterpriseObservationProgram.updateMany.mockResolvedValue({
      count: 0,
    });

    await expect(
      beginObservationSourceRun({
        workspaceId: "workspace-1",
        sourceKey: "crm-readonly",
        executionKey: "execution-1",
        windowStart: new Date("2026-07-17T00:00:00.000Z"),
        windowEnd: new Date("2026-07-18T00:00:00.000Z"),
        now,
      }),
    ).rejects.toMatchObject({ reasons: ["authorization_claim_lost"] });

    expect(dbMock.observationSourceRun.create).not.toHaveBeenCalled();
    expect(dbMock.$queryRaw).toHaveBeenCalledTimes(3);
    expect(
      dbMock.$queryRaw.mock.invocationCallOrder[2],
    ).toBeLessThan(
      dbMock.observationSource.findUnique.mock.invocationCallOrder[1],
    );
  });

  it("fails closed when an asset transition wins the atomic observation claim", async () => {
    dbMock.observationSource.findUnique.mockResolvedValue({
      ...source(),
      program: program(),
    });
    dbMock.observationSourceRun.findUnique.mockResolvedValue(null);
    dbMock.dataAssetCatalogEntry.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      beginObservationSourceRun({
        workspaceId: "workspace-1",
        sourceKey: "crm-readonly",
        executionKey: "asset-transition-won",
        windowStart: new Date("2026-07-17T00:00:00.000Z"),
        windowEnd: new Date("2026-07-18T00:00:00.000Z"),
        now,
      }),
    ).rejects.toMatchObject({ reasons: ["catalog_asset_claim_lost"] });

    expect(
      dbMock.enterpriseObservationProgram.updateMany,
    ).not.toHaveBeenCalled();
    expect(dbMock.observationSourceRun.create).not.toHaveBeenCalled();
  });

  it("fails closed when a catalog-bound source is no longer connected", async () => {
    dbMock.observationSource.findUnique.mockResolvedValue({
      ...source({
        catalogEntry: catalogAsset({
          connectionStatus: "REVOKED",
          connectorRef: null,
        }),
      }),
      program: program(),
    });
    dbMock.observationSourceRun.findUnique.mockResolvedValue(null);

    await expect(
      beginObservationSourceRun({
        workspaceId: "workspace-1",
        sourceKey: "crm-readonly",
        executionKey: "execution-2",
        windowStart: new Date("2026-07-17T00:00:00.000Z"),
        windowEnd: new Date("2026-07-18T00:00:00.000Z"),
        now,
      }),
    ).rejects.toMatchObject({
      reasons: ["catalog_asset_not_connected"],
    });

    expect(
      dbMock.enterpriseObservationProgram.updateMany,
    ).not.toHaveBeenCalled();
    expect(dbMock.observationSourceRun.create).not.toHaveBeenCalled();
  });

  it("fails closed when the catalog connection receipt row is missing", async () => {
    dbMock.observationSource.findUnique.mockResolvedValue({
      ...source(),
      program: program(),
    });
    dbMock.observationSourceRun.findUnique.mockResolvedValue(null);
    dbMock.dataAssetStageReceipt.findFirst.mockResolvedValueOnce({
      id: "receipt-authorization-1",
    });
    dbMock.dataAssetStageReceipt.findFirst.mockResolvedValueOnce(null);
    dbMock.enterpriseObservationProgram.updateMany.mockResolvedValue({
      count: 1,
    });
    dbMock.observationSourceRun.create.mockResolvedValue(
      run({ executionKey: "missing-connection-receipt" }),
    );

    await expect(
      beginObservationSourceRun({
        workspaceId: "workspace-1",
        sourceKey: "crm-readonly",
        executionKey: "missing-connection-receipt",
        windowStart: new Date("2026-07-17T00:00:00.000Z"),
        windowEnd: new Date("2026-07-18T00:00:00.000Z"),
        now,
      }),
    ).rejects.toMatchObject({
      reasons: ["catalog_asset_connection_receipt_missing"],
    });
    expect(
      dbMock.enterpriseObservationProgram.updateMany,
    ).not.toHaveBeenCalled();
    expect(dbMock.observationSourceRun.create).not.toHaveBeenCalled();
  });

  it("allows a pre-catalog source only through an unexpired compatibility receipt", async () => {
    dbMock.observationSource.findUnique.mockResolvedValue({
      ...source({
        catalogEntryId: null,
        catalogEntry: null,
        compatibilityReceipt: {
          id: "compat-1",
          workspaceId: "workspace-1",
          observationSourceId: "source-1",
          migrationRef: "migration:20260723120000_caio_data_asset_catalog",
          capturedAt: startsAt,
          actorRef: "migration:caio-data-asset-catalog",
          evidenceRefs: JSON.stringify([
            "evidence:migration:pre-catalog-source-snapshot",
          ]),
          nextReviewAt: expiresAt,
          sourceFingerprint:
            "sha256:a9da46f8bf0b83f0382806bac6504aa17a73310e3f8ef7e6e27fe1a2049337c9",
          restrictions: JSON.stringify([
            "read_only_only",
            "no_capability_expansion",
            "catalog_backfill_required",
          ]),
          createdAt: startsAt,
        },
      }),
      program: program(),
    });
    dbMock.observationSourceRun.findUnique.mockResolvedValue(null);
    dbMock.enterpriseObservationProgram.updateMany.mockResolvedValue({
      count: 1,
    });
    dbMock.observationSourceRun.create.mockResolvedValue(
      run({ executionKey: "legacy-window" }),
    );

    const result = await beginObservationSourceRun({
      workspaceId: "workspace-1",
      sourceKey: "crm-readonly",
      executionKey: "legacy-window",
      windowStart: new Date("2026-07-17T00:00:00.000Z"),
      windowEnd: new Date("2026-07-18T00:00:00.000Z"),
      now,
    });

    expect(result.executionKey).toBe("legacy-window");
  });

  it("blocks a pre-catalog source after its compatibility review deadline", async () => {
    dbMock.observationSource.findUnique.mockResolvedValue({
      ...source({
        catalogEntryId: null,
        catalogEntry: null,
        compatibilityReceipt: {
          id: "compat-1",
          workspaceId: "workspace-1",
          observationSourceId: "source-1",
          migrationRef: "migration:20260723120000_caio_data_asset_catalog",
          capturedAt: startsAt,
          actorRef: "migration:caio-data-asset-catalog",
          evidenceRefs: JSON.stringify([
            "evidence:migration:pre-catalog-source-snapshot",
          ]),
          nextReviewAt: new Date("2026-07-17T00:00:00.000Z"),
          sourceFingerprint:
            "sha256:a9da46f8bf0b83f0382806bac6504aa17a73310e3f8ef7e6e27fe1a2049337c9",
          restrictions: JSON.stringify([
            "read_only_only",
            "no_capability_expansion",
            "catalog_backfill_required",
          ]),
          createdAt: startsAt,
        },
      }),
      program: program(),
    });
    dbMock.observationSourceRun.findUnique.mockResolvedValue(null);

    await expect(
      beginObservationSourceRun({
        workspaceId: "workspace-1",
        sourceKey: "crm-readonly",
        executionKey: "legacy-window",
        windowStart: new Date("2026-07-17T00:00:00.000Z"),
        windowEnd: new Date("2026-07-18T00:00:00.000Z"),
        now,
      }),
    ).rejects.toMatchObject({
      reasons: ["legacy_source_compatibility_review_overdue"],
    });
  });

  it("revokes active sources and runs once without duplicating the audit", async () => {
    dbMock.enterpriseObservationProgram.updateMany.mockResolvedValueOnce({
      count: 1,
    });
    dbMock.enterpriseObservationProgram.findFirst.mockResolvedValue(
      program({
        status: "REVOKED",
        revokedAt: now,
        revokedByRef: "owner-1",
        revocationReason: "Scope withdrawn",
      }),
    );
    dbMock.observationSource.updateMany.mockResolvedValue({ count: 1 });
    dbMock.observationSourceRun.updateMany.mockResolvedValue({ count: 1 });

    const input = {
      workspaceId: "workspace-1",
      programId: "program-1",
      reason: "Scope withdrawn",
      actorName: "Owner",
      actorUserId: "owner-1",
    };
    await revokeEnterpriseObservationProgram(input);

    expect(
      dbMock.$queryRaw.mock.invocationCallOrder[0],
    ).toBeLessThan(
      dbMock.enterpriseObservationProgram.updateMany.mock
        .invocationCallOrder[0],
    );
    expect(dbMock.observationSource.updateMany).toHaveBeenCalledTimes(1);
    expect(dbMock.observationSourceRun.updateMany).toHaveBeenCalledTimes(1);
    expect(auditMock.writeAuditLog).toHaveBeenCalledTimes(1);

    dbMock.enterpriseObservationProgram.updateMany.mockResolvedValueOnce({
      count: 0,
    });
    await revokeEnterpriseObservationProgram(input);

    expect(dbMock.observationSource.updateMany).toHaveBeenCalledTimes(1);
    expect(dbMock.observationSourceRun.updateMany).toHaveBeenCalledTimes(1);
    expect(auditMock.writeAuditLog).toHaveBeenCalledTimes(1);
  });

  describe("program renewal", () => {
    // Within the ten-year horizon cap (3660 days from `now`).
    const renewedExpiry = new Date("2036-07-01T00:00:00.000Z");
    const renewal = (overrides: Record<string, unknown> = {}) => ({
      workspaceId: "workspace-1",
      programId: "program-1",
      expectedAuthorizationVersion: 1,
      expectedExpiresAt: expiresAt,
      expiresAt: renewedExpiry,
      reason: "Business authorization renewed",
      actorName: "Owner",
      actorUserId: "owner-1",
      now,
      ...overrides,
    });
    const expectNoWrite = () => {
      expect(dbMock.enterpriseObservationProgram.update).not.toHaveBeenCalled();
      expect(dbMock.enterpriseObservationProgram.updateMany).not.toHaveBeenCalled();
      expect(dbMock.observationSource.updateMany).not.toHaveBeenCalled();
      expect(dbMock.observationSourceRun.updateMany).not.toHaveBeenCalled();
      expect(auditMock.writeAuditLog).not.toHaveBeenCalled();
    };

    it("extends only the expiry in place, after locking the row, with one audit on the same client", async () => {
      dbMock.enterpriseObservationProgram.findFirst.mockResolvedValue(program());
      dbMock.enterpriseObservationProgram.update.mockResolvedValue(
        program({ expiresAt: renewedExpiry }),
      );

      const renewed = await renewEnterpriseObservationProgram(renewal());

      expect(renewed).toMatchObject({ id: "program-1", authorizationVersion: 1, expiresAt: renewedExpiry });
      expect(dbMock.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        dbMock.membership.findUnique.mock.invocationCallOrder[0],
      );
      expect(dbMock.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        dbMock.enterpriseObservationProgram.findFirst.mock.invocationCallOrder[0],
      );
      expect(dbMock.enterpriseObservationProgram.update).toHaveBeenCalledWith({
        where: { id: "program-1", workspaceId: "workspace-1" },
        data: { expiresAt: renewedExpiry },
      });
      // Sources, runs and the authorization version are untouched.
      expect(dbMock.enterpriseObservationProgram.updateMany).not.toHaveBeenCalled();
      expect(dbMock.observationSource.updateMany).not.toHaveBeenCalled();
      expect(dbMock.observationSourceRun.updateMany).not.toHaveBeenCalled();
      expect(auditMock.writeAuditLog).toHaveBeenCalledTimes(1);
      expect(auditMock.writeAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          actorType: ActorType.USER,
          userId: "owner-1",
          actionType: "ENTERPRISE_OBSERVATION_RENEWED",
          targetId: "program-1",
          payload: expect.objectContaining({
            // The free-form reason may carry personal data: only its length is audited.
            reasonLength: "Business authorization renewed".length,
            authorizationVersion: 1,
            previousExpiresAt: expiresAt,
            expiresAt: renewedExpiry,
            longHorizon: true,
          }),
        }),
        { client: dbMock },
      );
    });

    it("keeps the free-form reason out of the audit and marks only renewals over a year ahead as long horizon", async () => {
      dbMock.enterpriseObservationProgram.findFirst.mockResolvedValue(program());
      dbMock.enterpriseObservationProgram.update.mockImplementation(({ data }) => Promise.resolve(program(data)));
      const oneYear = new Date(now.getTime() + 365 * 86_400_000);
      for (const [target, longHorizon] of [
        [new Date("2026-09-01T00:00:00.000Z"), false],
        [oneYear, false],
        [new Date(oneYear.getTime() + 1), true],
      ] as const) {
        auditMock.writeAuditLog.mockClear();
        await renewEnterpriseObservationProgram(renewal({ expiresAt: target }));
        const payload = auditMock.writeAuditLog.mock.calls[0][0].payload as Record<string, unknown>;
        expect(payload.longHorizon).toBe(longHorizon);
        for (const key of ["reason", "reasonSha256"]) expect(payload).not.toHaveProperty(key);
        expect(JSON.stringify(payload)).not.toContain("Business authorization renewed");
      }
    });

    it("refuses an expired program, including one expiring exactly now: a lapsed authorization needs a new program", async () => {
      for (const at of [new Date("2026-09-01T00:00:00.000Z"), expiresAt]) {
        dbMock.enterpriseObservationProgram.findFirst.mockResolvedValueOnce(program());
        await expect(renewEnterpriseObservationProgram(renewal({ now: at }))).rejects.toMatchObject({
          reasons: ["program_expired"],
        });
      }
      // One millisecond before expiry it is still renewable.
      dbMock.enterpriseObservationProgram.findFirst.mockResolvedValueOnce(program());
      dbMock.enterpriseObservationProgram.update.mockResolvedValueOnce(program({ expiresAt: renewedExpiry }));
      await expect(renewEnterpriseObservationProgram(renewal({ now: new Date(expiresAt.getTime() - 1) })))
        .resolves.toMatchObject({ expiresAt: renewedExpiry });
    });

    it("without an explicit time judges expiry by database time read after the row lock, again on every retry", async () => {
      const statements: string[] = [];
      let databaseNow = new Date(expiresAt.getTime() - 1);
      dbMock.$queryRaw.mockImplementation((strings: TemplateStringsArray) => {
        const statement = strings.join("?");
        statements.push(statement.includes("UTC_TIMESTAMP(3)") ? "clock" : statement.includes("FOR UPDATE") ? "lock" : "other");
        return Promise.resolve(statement.includes("UTC_TIMESTAMP(3)") ? [{ now: databaseNow }] : [{ id: "locked-row" }]);
      });
      dbMock.enterpriseObservationProgram.findFirst.mockResolvedValue(program());
      // The first attempt loses a write conflict; the program expires before the second one holds the lock.
      dbMock.enterpriseObservationProgram.update.mockImplementationOnce(() => {
        databaseNow = expiresAt;
        return Promise.reject(Object.assign(new Error("write conflict"), { code: "P2034" }));
      });
      vi.useRealTimers();

      await expect(renewEnterpriseObservationProgram(renewal({ now: undefined }))).rejects.toMatchObject({
        reasons: ["program_expired"],
      });
      expect(statements).toEqual(["lock", "clock", "lock", "clock"]);
      expect(auditMock.writeAuditLog).not.toHaveBeenCalled();
    });

    it("lets a renewal reach ten calendar years ahead from any day, leap days included", async () => {
      // Ten calendar years hold at most three leap days, so they span at most 3653 days. Every start day of a
      // full four-year leap cycle is checked, and one ten-year renewal that crosses three leap days runs.
      const day = 86_400_000;
      const tenYearsFrom = (from: Date) => {
        const to = new Date(from);
        to.setUTCFullYear(to.getUTCFullYear() + 10);
        return to;
      };
      let longest = 0;
      for (let at = Date.UTC(2024, 0, 1); at < Date.UTC(2028, 0, 1); at += day) {
        longest = Math.max(longest, (tenYearsFrom(new Date(at)).getTime() - at) / day);
      }
      expect(longest).toBe(3653);
      expect(longest).toBeLessThanOrEqual(RENEWAL_MAX_HORIZON_DAYS);

      const decade = tenYearsFrom(now); // 2036-07-18, past the leap days of 2028, 2032 and 2036.
      expect((decade.getTime() - now.getTime()) / day).toBe(3653);
      dbMock.enterpriseObservationProgram.findFirst.mockResolvedValueOnce(program());
      dbMock.enterpriseObservationProgram.update.mockResolvedValueOnce(program({ expiresAt: decade }));
      await expect(renewEnterpriseObservationProgram(renewal({ expiresAt: decade }))).resolves.toMatchObject({ expiresAt: decade });
    });

    it("caps the renewed expiry at 3660 days from now, inclusive", async () => {
      const cap = new Date(now.getTime() + RENEWAL_MAX_HORIZON_DAYS * 86_400_000);
      dbMock.enterpriseObservationProgram.findFirst.mockResolvedValueOnce(program());
      await expect(renewEnterpriseObservationProgram(renewal({ expiresAt: new Date(cap.getTime() + 1) })))
        .rejects.toMatchObject({ reasons: ["renewal_expiry_too_far"] });
      expectNoWrite();
      dbMock.enterpriseObservationProgram.findFirst.mockResolvedValueOnce(program());
      dbMock.enterpriseObservationProgram.update.mockResolvedValueOnce(program({ expiresAt: cap }));
      await expect(renewEnterpriseObservationProgram(renewal({ expiresAt: cap }))).resolves.toMatchObject({ expiresAt: cap });
    });

    it("refuses anyone but an ACTIVE workspace owner, re-checked inside the transaction", async () => {
      dbMock.enterpriseObservationProgram.findFirst.mockResolvedValue(program());
      dbMock.membership.findUnique.mockResolvedValueOnce({ role: "ADMIN", status: "ACTIVE" });
      await expect(renewEnterpriseObservationProgram(renewal())).rejects.toMatchObject({
        reasons: ["workspace_owner_required"],
      });
      dbMock.membership.findUnique.mockResolvedValueOnce({ role: "OWNER", status: "INACTIVE" });
      await expect(renewEnterpriseObservationProgram(renewal())).rejects.toMatchObject({
        reasons: ["workspace_policy_access_lost"],
      });
      dbMock.membership.findUnique.mockResolvedValueOnce(null);
      await expect(renewEnterpriseObservationProgram(renewal())).rejects.toMatchObject({
        reasons: ["workspace_policy_access_lost"],
      });
      await expect(renewEnterpriseObservationProgram(renewal({ actorUserId: " " }))).rejects.toThrow(
        /一把手/,
      );
      expectNoWrite();
    });

    it("refuses a missing, revoked or changed program and any expiry that does not move later", async () => {
      const cases: Array<[Record<string, unknown> | null, Record<string, unknown>, string]> = [
        [null, {}, "program_not_found"],
        [{ status: "REVOKED", revokedAt: now, revokedByRef: "owner-1", revocationReason: "Withdrawn" }, {}, "program_not_active"],
        [{ status: "DRAFT" }, {}, "program_not_active"],
        [{ authorizationVersion: 2 }, {}, "program_authorization_version_changed"],
        [{ expiresAt: new Date("2026-09-01T00:00:00.000Z") }, {}, "program_expiry_changed"],
        [{}, { expiresAt }, "renewal_must_extend_expiry"],
        [{}, { expiresAt: new Date("2026-07-20T00:00:00.000Z") }, "renewal_must_extend_expiry"],
      ];
      for (const [stored, overrides, reason] of cases) {
        dbMock.enterpriseObservationProgram.findFirst.mockResolvedValueOnce(stored === null ? null : program(stored));
        await expect(renewEnterpriseObservationProgram(renewal(overrides))).rejects.toMatchObject({ reasons: [reason] });
      }
      dbMock.$queryRaw.mockResolvedValueOnce([]);
      await expect(renewEnterpriseObservationProgram(renewal())).rejects.toMatchObject({ reasons: ["program_not_found"] });
      expectNoWrite();
    });

    it("validates the request before opening a transaction", async () => {
      for (const [overrides, reasons] of [
        [{ reason: "  " }, ["renewal_reason_required"]],
        [{ expectedAuthorizationVersion: 0 }, ["expected_authorization_version_invalid"]],
        [{ expectedAuthorizationVersion: 1.5 }, ["expected_authorization_version_invalid"]],
        [{ expiresAt: new Date(Number.NaN) }, ["authorization_window_invalid"]],
      ] as const) {
        await expect(renewEnterpriseObservationProgram(renewal(overrides))).rejects.toMatchObject({ reasons });
      }
      expect(dbMock.$transaction).not.toHaveBeenCalled();
      expectNoWrite();
    });

    it("refuses a repeated renewal read from the old expiry, even with the same target, as a conflict", async () => {
      dbMock.enterpriseObservationProgram.findFirst.mockResolvedValue(
        program({ expiresAt: renewedExpiry }),
      );

      const refusal = renewEnterpriseObservationProgram(renewal());
      await expect(refusal).rejects.toBeInstanceOf(ObservationConflictError);
      await expect(refusal).rejects.toMatchObject({ reasons: ["program_expiry_changed"] });
      dbMock.enterpriseObservationProgram.findFirst.mockResolvedValueOnce(program({ authorizationVersion: 2 }));
      await expect(renewEnterpriseObservationProgram(renewal())).rejects.toBeInstanceOf(ObservationConflictError);
      expectNoWrite();
    });
  });

  it("keeps a terminal source receipt immutable and does not emit a second audit", async () => {
    const running = run();
    const completed = run({
      status: "SUCCEEDED",
      observedAt: now,
      summaryHash: "sha256:summary",
      completenessPercent: 100,
      freshness: "FRESH",
      outcome: "SUCCESS",
      evidenceRefs: JSON.stringify(["evidence:crm-snapshot"]),
    });
    dbMock.observationSourceRun.findFirst.mockResolvedValue(running);
    dbMock.observationSourceRun.updateMany.mockResolvedValueOnce({ count: 1 });
    dbMock.observationSource.updateMany.mockResolvedValue({ count: 1 });
    dbMock.observationSourceRun.findUniqueOrThrow.mockResolvedValue(completed);

    const input = {
      workspaceId: "workspace-1",
      runId: "run-1",
      observedAt: now,
      summaryHash: "sha256:summary",
      completenessPercent: 100,
      freshness: "fresh" as const,
      outcome: "success" as const,
      evidenceRefs: ["evidence:crm-snapshot"],
      errorCodes: [],
    };
    const first = await completeObservationSourceRun(input);
    expect(first).toBe(completed);
    expect(auditMock.writeAuditLog).toHaveBeenCalledTimes(1);

    dbMock.observationSourceRun.updateMany.mockResolvedValueOnce({ count: 0 });
    dbMock.observationSourceRun.findUnique.mockResolvedValue(completed);
    const second = await completeObservationSourceRun(input);

    expect(second).toBe(completed);
    expect(dbMock.observationSource.updateMany).toHaveBeenCalledTimes(1);
    expect(auditMock.writeAuditLog).toHaveBeenCalledTimes(1);
  });
});

describe("read-only observation program listing", () => {
  const listingNow = new Date("2026-07-18T00:00:00.000Z");

  // A transaction client of its own, so a test can tell the in-transaction
  // re-check apart from anything read outside the transaction.
  function transactionClient(membership: { role: string; status: string } | null) {
    return {
      membership: { findUnique: vi.fn(async () => membership) },
      enterpriseObservationProgram: { findMany: vi.fn(), count: vi.fn() },
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    serviceGovernanceMock.assertWorkspacePolicyServiceAccess.mockResolvedValue(undefined);
    // Outside the transaction the actor still reads as an ACTIVE OWNER.
    dbMock.membership.findUnique.mockResolvedValue({ role: "OWNER", status: "ACTIVE" });
  });

  it("refuses an ACTIVE non-owner inside the read transaction, after the outer gate passed, and reads no program", async () => {
    const tx = transactionClient({ role: "ADMIN", status: "ACTIVE" });
    dbMock.$transaction.mockImplementationOnce((callback: (client: typeof tx) => unknown) => callback(tx));

    await expect(
      listEnterpriseObservationPrograms({ workspaceId: "workspace-1", actorUserId: "owner-1", now: listingNow }),
    ).rejects.toThrow(/workspace_owner_required/);
    expect(serviceGovernanceMock.assertWorkspacePolicyServiceAccess).toHaveBeenCalledTimes(1);
    expect(tx.membership.findUnique).toHaveBeenCalledWith({
      where: { workspaceId_userId: { workspaceId: "workspace-1", userId: "owner-1" } },
      select: { role: true, status: true },
    });
    expect(tx.enterpriseObservationProgram.findMany).not.toHaveBeenCalled();
    expect(tx.enterpriseObservationProgram.count).not.toHaveBeenCalled();
  });

  it("refuses a membership deactivated or removed before the read transaction", async () => {
    for (const membership of [{ role: "OWNER", status: "INACTIVE" }, null]) {
      const tx = transactionClient(membership);
      dbMock.$transaction.mockImplementationOnce((callback: (client: typeof tx) => unknown) => callback(tx));
      await expect(
        listEnterpriseObservationPrograms({ workspaceId: "workspace-1", actorUserId: "owner-1", now: listingNow }),
      ).rejects.toThrow(/workspace_policy_access_lost/);
      expect(tx.enterpriseObservationProgram.findMany).not.toHaveBeenCalled();
      expect(tx.enterpriseObservationProgram.count).not.toHaveBeenCalled();
    }
  });

  it("lists latest expiry first, as the owner readout does, and reports the total and the truncation", async () => {
    const tx = transactionClient({ role: "OWNER", status: "ACTIVE" });
    dbMock.$transaction.mockImplementationOnce((callback: (client: typeof tx) => unknown) => callback(tx));
    tx.enterpriseObservationProgram.findMany.mockResolvedValue([
      { id: "program-2", status: "ACTIVE", authorizationVersion: 2, startsAt, expiresAt },
      { id: "program-1", status: "REVOKED", authorizationVersion: 1, startsAt, expiresAt: new Date("2026-07-10T00:00:00.000Z") },
    ]);
    tx.enterpriseObservationProgram.count.mockResolvedValue(OBSERVATION_PROGRAM_LISTING_LIMIT + 3);

    const result = await listEnterpriseObservationPrograms({ workspaceId: "workspace-1", actorUserId: "owner-1", now: listingNow });

    expect(tx.enterpriseObservationProgram.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { workspaceId: "workspace-1" },
      orderBy: [{ expiresAt: "desc" }, { id: "asc" }],
      take: OBSERVATION_PROGRAM_LISTING_LIMIT,
    }));
    expect(tx.enterpriseObservationProgram.count).toHaveBeenCalledWith({ where: { workspaceId: "workspace-1" } });
    // The rows and the total come from one snapshot, whatever the server's default isolation level.
    expect(dbMock.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "RepeatableRead" });
    expect(result).toEqual({
      items: [
        { programId: "program-2", status: "ACTIVE", state: "active", version: 2, expiresAt },
        { programId: "program-1", status: "REVOKED", state: "revoked", version: 1, expiresAt: new Date("2026-07-10T00:00:00.000Z") },
      ],
      totalCount: OBSERVATION_PROGRAM_LISTING_LIMIT + 3,
      truncated: true,
    });
  });

  it("is not truncated when every program fits", async () => {
    const tx = transactionClient({ role: "OWNER", status: "ACTIVE" });
    dbMock.$transaction.mockImplementationOnce((callback: (client: typeof tx) => unknown) => callback(tx));
    tx.enterpriseObservationProgram.findMany.mockResolvedValue([
      { id: "program-1", status: "ACTIVE", authorizationVersion: 1, startsAt, expiresAt },
    ]);
    tx.enterpriseObservationProgram.count.mockResolvedValue(1);

    await expect(
      listEnterpriseObservationPrograms({ workspaceId: "workspace-1", actorUserId: "owner-1", now: listingNow }),
    ).resolves.toMatchObject({ totalCount: 1, truncated: false });
  });
});
