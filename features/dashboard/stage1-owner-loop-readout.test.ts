import { describe, expect, it } from "vitest";
import {
  buildStage1OwnerLoopReadout,
  type Stage1DecisionRow,
} from "@/features/dashboard/stage1-owner-loop-readout";

const now = new Date("2026-07-18T12:00:00.000Z");

function decision(
  overrides: Partial<Stage1DecisionRow> = {},
): Stage1DecisionRow {
  return {
    id: "decision-1",
    decisionKey: "decision:inventory-risk",
    businessQuestion: "Should the owner intervene in the inventory risk?",
    status: "EVIDENCE_READY",
    riskLevel: "medium",
    ownerRef: null,
    validUntil: new Date("2026-07-19T12:00:00.000Z"),
    updatedAt: now,
    workPacketClaim: null,
    ...overrides,
  };
}

function build(
  overrides: Partial<Parameters<typeof buildStage1OwnerLoopReadout>[0]> = {},
) {
  return buildStage1OwnerLoopReadout({
    now,
    programs: [],
    sources: [],
    decisions: [],
    decisionStatusCounts: [],
    supervisionSignals: [],
    supervisionCounts: [],
    workPacketReceipts: [],
    currentG0Context: null,
    operatingQuestionHead: null,
    questionSelectionHead: null,
    ...overrides,
  });
}

describe("Stage 1 owner-loop dashboard readout", () => {
  it("keeps an empty workspace honest instead of implying readiness", () => {
    const readout = build();

    expect(readout.posture).toBe("not_configured");
    expect(readout.boundary).toBe("review_first");
    expect(readout.observation.totalSources).toBe(0);
    expect(readout.decisions.total).toBe(0);
  });

  it("classifies active source freshness against each source SLA", () => {
    const readout = build({
      programs: [
        {
          id: "program-active",
          authorizationVersion: 1,
          status: "ACTIVE",
          startsAt: new Date("2026-07-18T00:00:00.000Z"),
          expiresAt: new Date("2026-07-19T00:00:00.000Z"),
        },
        {
          id: "program-expired",
          authorizationVersion: 1,
          status: "ACTIVE",
          startsAt: new Date("2026-06-01T00:00:00.000Z"),
          expiresAt: new Date("2026-07-01T00:00:00.000Z"),
        },
        {
          id: "program-revoked",
          authorizationVersion: 2,
          status: "REVOKED",
          startsAt: new Date("2026-06-01T00:00:00.000Z"),
          expiresAt: new Date("2026-08-01T00:00:00.000Z"),
        },
      ],
      sources: [
        {
          id: "fresh",
          sourceKey: "crm",
          sourceKind: "crm",
          status: "ACTIVE",
          freshnessSlaMinutes: 60,
          lastObservedAt: new Date("2026-07-18T11:30:00.000Z"),
          updatedAt: now,
        },
        {
          id: "stale",
          sourceKey: "finance",
          sourceKind: "finance",
          status: "ACTIVE",
          freshnessSlaMinutes: 30,
          lastObservedAt: new Date("2026-07-18T10:00:00.000Z"),
          updatedAt: now,
        },
        {
          id: "failed",
          sourceKey: "oa",
          sourceKind: "oa",
          status: "ERROR",
          freshnessSlaMinutes: 30,
          lastObservedAt: null,
          updatedAt: now,
        },
      ],
    });

    // Expired and revoked programs stay readable, with the id, version and expiry a renewal echoes back.
    expect(readout.observation.programs).toEqual([
      { id: "program-revoked", status: "REVOKED", state: "revoked", authorizationVersion: 2,
        startsAt: "2026-06-01T00:00:00.000Z", expiresAt: "2026-08-01T00:00:00.000Z" },
      { id: "program-active", status: "ACTIVE", state: "active", authorizationVersion: 1,
        startsAt: "2026-07-18T00:00:00.000Z", expiresAt: "2026-07-19T00:00:00.000Z" },
      { id: "program-expired", status: "ACTIVE", state: "expired", authorizationVersion: 1,
        startsAt: "2026-06-01T00:00:00.000Z", expiresAt: "2026-07-01T00:00:00.000Z" },
    ]);
    expect(readout.observation).toMatchObject({
      activePrograms: 1,
      totalSources: 3,
      healthy: 1,
      stale: 1,
      failing: 1,
      unknown: 0,
    });
    expect(readout.posture).toBe("attention_required");
  });

  it("projects decision follow-through from the canonical action and receipt", () => {
    const readout = build({
      decisions: [
        decision(),
        decision({
          id: "decision-2",
          decisionKey: "decision:follow-through",
          status: "OWNER_CONFIRMED",
          workPacketClaim: {
            actionItem: {
              status: "EXECUTED",
              dueDate: new Date("2026-07-18T16:00:00.000Z"),
              executionReceipt: {
                verificationState: "VERIFIED",
                qualityScore: 92,
              },
            },
          },
        }),
      ],
      decisionStatusCounts: [
        { status: "EVIDENCE_READY", _count: { _all: 1 } },
        { status: "OWNER_CONFIRMED", _count: { _all: 1 } },
      ],
      workPacketReceipts: [
        {
          decisionRecord: { status: "OWNER_CONFIRMED" },
          actionItem: {
            status: "EXECUTED",
            executionReceipt: {
              verificationState: "VERIFIED",
              qualityScore: 92,
            },
          },
        },
      ],
    });

    expect(readout.decisions.items.map((item) => item.projection)).toEqual([
      "EVIDENCE_READY",
      "VERIFIED",
    ]);
    expect(readout.decisions.pendingOwner).toBe(1);
    expect(readout.decisions.inFollowThrough).toBe(1);
    expect(readout.receipts).toMatchObject({
      workPackets: 1,
      verified: 1,
      selfReported: 0,
      missing: 0,
      averageVerifiedQuality: 92,
    });
    expect(readout.posture).toBe("owner_review_required");
  });

  it("treats an executed work packet without a receipt as an attention item", () => {
    const executedWithoutReceipt = decision({
      status: "OWNER_CONFIRMED",
      workPacketClaim: {
        actionItem: {
          status: "EXECUTED",
          dueDate: null,
          executionReceipt: null,
        },
      },
    });
    const readout = build({
      decisions: [executedWithoutReceipt],
      decisionStatusCounts: [
        { status: "OWNER_CONFIRMED", _count: { _all: 1 } },
      ],
      workPacketReceipts: [
        {
          decisionRecord: { status: "OWNER_CONFIRMED" },
          actionItem: { status: "EXECUTED", executionReceipt: null },
        },
      ],
    });

    expect(readout.decisions.items[0]).toMatchObject({
      projection: "RECEIPT_MISSING",
      needsAttention: true,
    });
    expect(readout.receipts.missing).toBe(1);
    expect(readout.posture).toBe("attention_required");
  });

  it("does not miss elevated risk when legacy data uses uppercase values", () => {
    const readout = build({
      decisions: [decision({ riskLevel: "CRITICAL", status: "DRAFT" })],
      decisionStatusCounts: [{ status: "DRAFT", _count: { _all: 1 } }],
    });

    expect(readout.decisions.items[0]?.needsAttention).toBe(true);
  });

  it("counts only unresolved supervision signals as active attention", () => {
    const readout = build({
      supervisionSignals: [
        {
          id: "signal-1",
          signalKey: "signal:cash-risk",
          observedFact: "Cash balance crossed the owner threshold.",
          severity: "critical",
          status: "open",
          recommendedRoute: "owner_review",
          deadlineOrSla: null,
          createdAt: now,
        },
      ],
      supervisionCounts: [
        { status: "open", severity: "critical", _count: { _all: 1 } },
        { status: "resolved", severity: "critical", _count: { _all: 4 } },
      ],
    });

    expect(readout.supervision).toMatchObject({
      open: 1,
      critical: 1,
      warning: 0,
    });
    expect(readout.posture).toBe("attention_required");
  });

  it("shows evaluated production results and resolved supervision without inflating attention", () => {
    const readout = build({
      decisions: [
        decision({
          status: "EVALUATED",
          workPacketClaim: {
            actionItem: {
              status: "EXECUTED",
              dueDate: null,
              executionReceipt: {
                verificationState: "VERIFIED",
                qualityScore: 96,
              },
            },
          },
        }),
      ],
      decisionStatusCounts: [
        { status: "EVALUATED", _count: { _all: 1 } },
      ],
      supervisionSignals: [
        {
          id: "signal-terminal-1",
          signalKey: "stage1-terminal-result:decision-1",
          observedFact:
            "An independently verified execution receipt is paired with an explicit successful business outcome.",
          severity: "info",
          status: "resolved",
          recommendedRoute: "watch",
          deadlineOrSla: null,
          createdAt: now,
        },
      ],
      supervisionCounts: [
        { status: "resolved", severity: "info", _count: { _all: 1 } },
      ],
      workPacketReceipts: [
        {
          decisionRecord: { status: "EVALUATED" },
          actionItem: {
            status: "EXECUTED",
            executionReceipt: {
              verificationState: "VERIFIED",
              qualityScore: 96,
            },
          },
        },
      ],
    });

    expect(readout.decisions.items[0]?.projection).toBe("EVALUATED");
    expect(readout.decisions.evaluated).toBe(1);
    expect(readout.supervision).toMatchObject({
      open: 0,
      critical: 0,
      warning: 0,
      items: [
        expect.objectContaining({
          signalKey: "stage1-terminal-result:decision-1",
          status: "resolved",
          recommendedRoute: "watch",
        }),
      ],
    });
    expect(readout.posture).toBe("learning_ready");
  });

  it("summarizes QoderWork connection, review, quarantine, conflict, and freshness state", () => {
    const readout = build({
      externalAgentConnections: [
        {
          expiresAt: new Date("2026-08-18T00:00:00.000Z"),
          revokedAt: null,
          lastConnectedAt: new Date("2026-07-18T11:00:00.000Z"),
          lastFailureCode: null,
        },
      ],
      externalCandidates: [
        { rawMetadata: JSON.stringify({ disposition: "review_required" }), occurredAt: new Date("2026-07-18T10:00:00.000Z") },
        { rawMetadata: JSON.stringify({ disposition: "quarantine" }), occurredAt: new Date("2026-07-18T09:00:00.000Z") },
      ],
      externalCandidateAudits: [{ payload: JSON.stringify({ warnings: ["CONFLICT"] }) }],
    });

    expect(readout.qoderwork).toMatchObject({
      activeConnections: 1,
      candidates: 2,
      reviewRequired: 1,
      quarantined: 1,
      conflicts: 1,
      latestEvidenceAt: "2026-07-18T10:00:00.000Z",
    });
  });
});
