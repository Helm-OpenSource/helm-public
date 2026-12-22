import "server-only";

import { ExternalSyncProvider, Prisma, WorkspaceRole } from "@prisma/client";
import { db } from "@/lib/db";
import {
  buildStage1OwnerLoopReadout,
  type Stage1OwnerLoopReadout,
} from "@/features/dashboard/stage1-owner-loop-readout";
import { loadCurrentAcceptedCaioInitializationContextForRead } from "@/lib/stage1-owner-loop/caio-initialization-gate-store.service";

const OWNER_LOOP_READ_TRANSACTION_OPTIONS = {
  isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
  maxWait: 10_000,
  timeout: 30_000,
} as const;

const OPEN_SUPERVISION_SIGNAL_STATUSES = [
  "open",
  "acknowledged",
  "routed",
] as const;

const SUPERVISION_SIGNAL_SELECT = {
  id: true,
  signalKey: true,
  observedFact: true,
  severity: true,
  status: true,
  recommendedRoute: true,
  deadlineOrSla: true,
  createdAt: true,
} satisfies Prisma.SupervisionSignalRecordSelect;

const SUPERVISION_SIGNAL_ORDER = [
  { createdAt: "desc" },
  { id: "asc" },
] as const;

export async function getWorkspaceStage1OwnerLoopReadout(input: {
  workspaceId: string;
  membershipRole: WorkspaceRole;
  now?: Date;
}): Promise<Stage1OwnerLoopReadout | null> {
  // This is the CEO-facing aggregate. Returning null before touching the
  // database keeps it unavailable to non-owners even if a caller wires it into
  // another surface accidentally.
  if (input.membershipRole !== WorkspaceRole.OWNER) return null;
  const now = input.now ?? new Date();

  let readModelRows: Awaited<ReturnType<typeof loadOwnerLoopRows>>;
  try {
    readModelRows = await db.$transaction(
      (tx) => loadOwnerLoopRows(tx, input.workspaceId, now),
      OWNER_LOOP_READ_TRANSACTION_OPTIONS,
    );
  } catch (error) {
    if (!isMissingOwnerLoopSchema(error)) throw error;
    console.warn("stage1-owner-loop-query: additive schema unavailable");
    return null;
  }

  return buildStage1OwnerLoopReadout({
    now,
    ...readModelRows,
  });
}

async function loadOwnerLoopRows(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  now: Date,
) {
  const [
    programs,
    sources,
    decisions,
    decisionStatusCounts,
    supervisionSignals,
    supervisionCounts,
    workPacketReceipts,
    currentG0Context,
    operatingQuestionHead,
    questionSelectionHead,
    externalAgentConnections,
    externalCandidates,
    externalCandidateAudits,
  ] = await Promise.all([
    tx.enterpriseObservationProgram.findMany({
      where: { workspaceId },
      select: { id: true, authorizationVersion: true, status: true, startsAt: true, expiresAt: true },
    }),
    tx.observationSource.findMany({
      where: { workspaceId },
      select: {
        id: true,
        sourceKey: true,
        sourceKind: true,
        status: true,
        freshnessSlaMinutes: true,
        lastObservedAt: true,
        updatedAt: true,
      },
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
    }),
    tx.decisionRecord.findMany({
      where: { workspaceId },
      select: {
        id: true,
        decisionKey: true,
        businessQuestion: true,
        status: true,
        riskLevel: true,
        ownerRef: true,
        validUntil: true,
        updatedAt: true,
        workPacketClaim: {
          select: {
            actionItem: {
              select: {
                status: true,
                dueDate: true,
                executionReceipt: {
                  select: {
                    verificationState: true,
                    qualityScore: true,
                  },
                },
              },
            },
          },
        },
      },
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      take: 5,
    }),
    tx.decisionRecord.groupBy({
      by: ["status"],
      where: { workspaceId },
      _count: { _all: true },
    }),
    loadPrioritizedSupervisionSignals(tx, workspaceId),
    tx.supervisionSignalRecord.groupBy({
      by: ["status", "severity"],
      where: { workspaceId },
      _count: { _all: true },
    }),
    tx.decisionWorkPacketClaim.findMany({
      where: { workspaceId },
      select: {
        decisionRecord: { select: { status: true } },
        actionItem: {
          select: {
            status: true,
            executionReceipt: {
              select: { verificationState: true, qualityScore: true },
            },
          },
        },
      },
    }),
    loadCurrentAcceptedCaioInitializationContextForRead(tx, {
      workspaceId,
      at: now,
    }),
    tx.caioOperatingQuestionPortfolioHead.findUnique({
      where: { workspaceId },
      include: {
        currentGenerationReceipt: true,
        currentPortfolio: true,
      },
    }),
    tx.caioQuestionSelectionHead.findUnique({
      where: { workspaceId },
      include: {
        currentReceipt: {
          include: {
            decisionBindings: {
              include: {
                implementationPlan: true,
              },
              orderBy: { questionId: "asc" },
            },
          },
        },
      },
    }),
    tx.externalAgentConnection.findMany({
      where: { workspaceId, providerId: "qoderwork_cn" },
      select: {
        expiresAt: true,
        revokedAt: true,
        lastConnectedAt: true,
        lastFailureCode: true,
      },
      orderBy: { updatedAt: "desc" },
    }),
    tx.externalMemoryRecord.findMany({
      where: { workspaceId, provider: ExternalSyncProvider.QODERWORK },
      select: { rawMetadata: true, occurredAt: true },
      orderBy: { occurredAt: "desc" },
      take: 100,
    }),
    tx.auditLog.findMany({
      where: {
        workspaceId,
        actionType: {
          in: ["QODERWORK_PROPOSAL_REJECTED", "QODERWORK_IDEMPOTENCY_CONFLICT"],
        },
      },
      select: { payload: true },
      orderBy: { createdAt: "desc" },
      take: 100,
    }),
  ]);

  return {
    programs,
    sources,
    decisions,
    decisionStatusCounts,
    supervisionSignals,
    supervisionCounts,
    workPacketReceipts,
    currentG0Context,
    operatingQuestionHead,
    questionSelectionHead,
    externalAgentConnections,
    externalCandidates,
    externalCandidateAudits,
  };
}

async function loadPrioritizedSupervisionSignals(
  tx: Prisma.TransactionClient,
  workspaceId: string,
) {
  const unresolvedCritical = await tx.supervisionSignalRecord.findMany({
    where: {
      workspaceId,
      status: { in: [...OPEN_SUPERVISION_SIGNAL_STATUSES] },
      severity: "critical",
    },
    select: SUPERVISION_SIGNAL_SELECT,
    orderBy: [...SUPERVISION_SIGNAL_ORDER],
    take: 5,
  });

  const unresolvedSlots = Math.max(0, 5 - unresolvedCritical.length);
  const unresolvedRemaining =
    unresolvedSlots === 0
      ? []
      : await tx.supervisionSignalRecord.findMany({
          where: {
            workspaceId,
            status: { in: [...OPEN_SUPERVISION_SIGNAL_STATUSES] },
            severity: { not: "critical" },
          },
          select: SUPERVISION_SIGNAL_SELECT,
          orderBy: [...SUPERVISION_SIGNAL_ORDER],
          take: unresolvedSlots,
        });

  const resolvedSlots = Math.max(
    0,
    5 - unresolvedCritical.length - unresolvedRemaining.length,
  );
  const resolvedRemaining =
    resolvedSlots === 0
      ? []
      : await tx.supervisionSignalRecord.findMany({
          where: {
            workspaceId,
            status: { notIn: [...OPEN_SUPERVISION_SIGNAL_STATUSES] },
          },
          select: SUPERVISION_SIGNAL_SELECT,
          orderBy: [...SUPERVISION_SIGNAL_ORDER],
          take: resolvedSlots,
        });

  return [
    ...unresolvedCritical,
    ...unresolvedRemaining,
    ...resolvedRemaining,
  ];
}

function isMissingOwnerLoopSchema(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "P2021",
  );
}
