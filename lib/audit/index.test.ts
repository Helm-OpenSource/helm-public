import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getAuditWriteFailureSummary,
  insertAuditLog,
  recordAuditWriteFailure,
  redactAuditWriteFailureMessage,
  resetAuditWriteFailureSummaryForTesting,
  writeAuditLog,
} from "@/lib/audit";
import { ActorType, type Prisma } from "@prisma/client";
import { runWithAuditTraceContext } from "@/lib/audit/trace-context";

vi.mock("@/lib/db", () => ({
  db: {
    auditLog: {
      create: vi.fn(),
    },
  },
}));

const auditInput = {
  workspaceId: "workspace-1",
  actor: "Fixture actor",
  actorType: ActorType.USER,
  actionType: "FIXTURE_ACTION",
  targetType: "Fixture",
  targetId: "fixture-1",
  summary: "Applied fixture action",
};

function auditClient() {
  const row = { id: "audit-1" };
  const create = vi.fn().mockResolvedValue(row);
  const createMany = vi.fn().mockResolvedValue({ count: 1 });
  const client = { auditLog: { create, createMany } } as unknown as Prisma.TransactionClient;
  return { client, row, create, createMany };
}

describe("audit insertion", () => {
  it("inserts one row without reading it and gives the legacy create the same payload and trace", async () => {
    const { client, row, create, createMany } = auditClient();
    const input = {
      ...auditInput,
      userId: "user-1",
      sourcePage: "/fixture",
      relatedObjectType: "FixtureParent",
      relatedObjectId: "parent-1",
      payload: { outcome: "applied", steps: [1, null] },
      trace: { traceId: "explicit-trace" },
    };

    await runWithAuditTraceContext({
      traceId: "ambient-trace",
      requestId: "ambient-request",
      parentEventId: "ambient-parent",
    }, async () => {
      await expect(insertAuditLog(input, { client })).resolves.toBeUndefined();
      expect(create).not.toHaveBeenCalled();
      expect(createMany).toHaveBeenCalledExactlyOnceWith({ data: [{
        ...auditInput,
        userId: "user-1",
        sourcePage: "/fixture",
        relatedObjectType: "FixtureParent",
        relatedObjectId: "parent-1",
        payload: '{\n  "outcome": "applied",\n  "steps": [\n    1,\n    null\n  ]\n}',
        traceId: "explicit-trace",
        requestId: "ambient-request",
        parentEventId: "ambient-parent",
      }] });

      await expect(writeAuditLog(input, { client })).resolves.toBe(row);
      expect(create).toHaveBeenCalledOnce();
      expect(create.mock.calls[0]?.[0]).toStrictEqual({ data: createMany.mock.calls[0]?.[0].data[0] });
      expect(createMany).toHaveBeenCalledOnce();
    });
  });

  it("preserves the legacy omission of nullable fields without a request trace", async () => {
    const { client, create, createMany } = auditClient();
    const input = { ...auditInput, userId: null, payload: null, sourcePage: null,
      relatedObjectType: null, relatedObjectId: null, trace: null };

    await insertAuditLog(input, { client });
    await writeAuditLog(input, { client });

    expect(createMany.mock.calls).toStrictEqual([[{ data: [{
      ...auditInput,
      userId: undefined,
      payload: undefined,
      sourcePage: undefined,
      relatedObjectType: undefined,
      relatedObjectId: undefined,
      traceId: undefined,
      requestId: undefined,
      parentEventId: undefined,
    }] }]]);
    expect(create.mock.calls).toStrictEqual([[{ data: createMany.mock.calls[0]?.[0].data[0] }]]);
  });

  it.each([0, 2])("rejects an insert reporting %i rows without reading or retrying", async (count) => {
    const { client, create, createMany } = auditClient();
    createMany.mockResolvedValueOnce({ count });

    await expect(insertAuditLog(auditInput, { client })).rejects.toThrow("audit_insert_count_invalid");
    expect(createMany).toHaveBeenCalledOnce();
    expect(create).not.toHaveBeenCalled();
  });

  it("propagates the original insert error without a fallback write", async () => {
    const { client, create, createMany } = auditClient();
    const failure = new Error("Fixture insert failed");
    createMany.mockRejectedValueOnce(failure);

    await expect(insertAuditLog(auditInput, { client })).rejects.toBe(failure);
    expect(createMany).toHaveBeenCalledOnce();
    expect(create).not.toHaveBeenCalled();
  });
});

describe("audit write failure observability", () => {
  afterEach(() => {
    resetAuditWriteFailureSummaryForTesting();
  });

  it("redacts secrets before exposing audit write failure messages", () => {
    const message =
      "Prisma failed for mysql://root:secret@db.example:3306/helm with access_token=tokensecret123456 and Authorization: Bearer bearersecret123456";

    const redacted = redactAuditWriteFailureMessage(message);

    expect(redacted).not.toContain("root:secret");
    expect(redacted).not.toContain("tokensecret123456");
    expect(redacted).not.toContain("bearersecret123456");
    expect(redacted).toContain("mysql://[redacted]@");
    expect(redacted).toContain("[redacted]");
  });

  it("stores redacted records in the health-facing failure summary", () => {
    const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      recordAuditWriteFailure({
        attempted: {
          workspaceId: "workspace-1",
          userId: "user-1",
          actor: "user@example.com",
          actorType: ActorType.USER,
          actionType: "AUTH_SESSION_CREATED",
          targetType: "AuthSession",
          targetId: "session-1",
          summary: "Created auth session",
        },
        error: new Error("write failed with password=secret-value"),
      });
    } finally {
      stderrWrite.mockRestore();
    }

    const summary = getAuditWriteFailureSummary();

    expect(summary.totalCount).toBe(1);
    expect(summary.recent[0]).toMatchObject({
      workspaceId: "workspace-1",
      userId: "user-1",
      actionType: "AUTH_SESSION_CREATED",
      targetType: "AuthSession",
      targetId: "session-1",
      errorName: "Error",
    });
    expect(summary.recent[0]?.errorMessage).not.toContain("secret-value");
    expect(summary.recent[0]?.errorMessage).toContain("[redacted]");
  });
});
