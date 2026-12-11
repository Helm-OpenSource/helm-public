import { MembershipStatus, WorkspaceRole } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Call counters around the real classifier and audit writer, for the two cases
// that need a classification taken a moment earlier or a failing audit write.
vi.mock("./business-action-device", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./business-action-device")>();
  return { ...actual, classifyBusinessActionAccessToken: vi.fn(actual.classifyBusinessActionAccessToken) };
});
vi.mock("@/lib/audit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/audit")>();
  return { ...actual, writeAuditLog: vi.fn(actual.writeAuditLog) };
});

import { writeAuditLog } from "@/lib/audit";
import { db } from "@/lib/db";
import { revokeMemberAgentConnection } from "@/lib/member-mcp/connection-service";
import { refuseBusinessActionRole, resolveBusinessActionCaller } from "./business-action-caller";
import { mintBusinessActionSecret } from "./business-action-contract";
import { classifyBusinessActionAccessToken } from "./business-action-device";
import {
  addBusinessMember,
  businessRequest,
  claimBusinessAccessToken,
  createBusinessWorkspace,
  databaseNow,
  enableBusinessActionChannel,
  type FixtureMember,
} from "./business-action.mysql-test-fixtures";

const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
const mysql = databaseUrl ? describe.sequential : describe.skip;
const suffix = `${process.pid.toString(36)}-${Date.now().toString(36)}`;
const read = "fixture.record.read";
const write = "fixture.record-change.submit";
const table = { "fixture/records:GET": read, "fixture/records:POST": write };
const route = "fixture/records:GET";
const url = "https://site.example.test/api/fixture/records";

mysql("business action route entry against MySQL", () => {
  let now: Date;
  let operator: FixtureMember;
  let admin: FixtureMember;

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== databaseUrl) throw new Error("Use the isolated fixture database.");
    enableBusinessActionChannel([route]);
    now = await databaseNow();
    const workspaceId = await createBusinessWorkspace(`business-entry-${suffix}`, [read, write]);
    operator = await addBusinessMember(workspaceId, `business-entry-operator-${suffix}@example.test`, WorkspaceRole.OPERATOR, now);
    admin = await addBusinessMember(workspaceId, `business-entry-admin-${suffix}@example.test`, WorkspaceRole.ADMIN, now);
  });
  beforeEach(() => {
    vi.mocked(classifyBusinessActionAccessToken).mockClear();
    vi.mocked(writeAuditLog).mockClear();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.$disconnect();
  });

  const resolve = (token: string) => resolveBusinessActionCaller(businessRequest(url, token), route, { table });
  const refusals = (connectionId: string) => db.auditLog.findMany({
    where: { targetId: connectionId, actionType: "BUSINESS_ACTION_CALL_REFUSED" }, select: { workspaceId: true, userId: true, payload: true },
  });
  async function outward(caller: Awaited<ReturnType<typeof resolve>>) {
    if (caller.kind !== "refused") throw new Error(`Expected a refusal, got ${caller.kind}`);
    return { status: caller.response.status, body: await caller.response.text() };
  }
  const signIn = { status: 401, body: JSON.stringify({ error: { code: "sign_in_required" } }) };
  const notAllowed = { status: 403, body: JSON.stringify({ error: { code: "route_not_allowed" } }) };

  it("hands over the member's records and reads the role at the moment of each call", async () => {
    const { accessToken, connectionId } = await claimBusinessAccessToken(operator, admin, [read], now);
    const first = await resolve(accessToken);
    expect(first).toMatchObject({
      kind: "business_action", connectionId, capability: read,
      user: { id: operator.actor.userId }, workspace: { id: operator.workspaceId },
      membership: { id: operator.membershipId, role: WorkspaceRole.OPERATOR, status: MembershipStatus.ACTIVE },
    });
    // Handlers name the caller by ID and name; the entry loads nothing more of the user.
    expect(first.kind === "business_action" && Object.keys(first.user).sort()).toEqual(["id", "name"]);
    await db.membership.update({ where: { id: operator.membershipId }, data: { role: WorkspaceRole.ADMIN } });
    try {
      expect(await resolve(accessToken)).toMatchObject({ kind: "business_action", membership: { role: WorkspaceRole.ADMIN } });
    } finally {
      await db.membership.update({ where: { id: operator.membershipId }, data: { role: WorkspaceRole.OPERATOR } });
    }
    expect(await refusals(connectionId)).toEqual([]);
    await revokeMemberAgentConnection({ workspaceId: operator.workspaceId, connectionId, actor: operator.actor, now });
  });

  it("refuses a connection without the route's capability with exactly one audit row", async () => {
    // A write-only connection: capabilities are exact, a write does not imply its read.
    const { accessToken, connectionId } = await claimBusinessAccessToken(operator, admin, [write], now);
    expect(await outward(await resolve(accessToken))).toEqual(notAllowed);
    const rows = await refusals(connectionId);
    expect(rows).toEqual([{ workspaceId: operator.workspaceId, userId: operator.actor.userId, payload: expect.any(String) }]);
    expect(JSON.parse(rows[0]?.payload ?? "null")).toEqual({ route, capability: read, code: "scope_missing" });
    expect(rows[0]?.payload).not.toContain(accessToken);
    await revokeMemberAgentConnection({ workspaceId: operator.workspaceId, connectionId, actor: operator.actor, now });
  });

  it("refuses unidentified callers with no audit row", async () => {
    const unknown = mintBusinessActionSecret("access").value;
    expect(await outward(await resolve(unknown))).toEqual(signIn);

    const expired = await claimBusinessAccessToken(operator, admin, [read], now);
    await db.aiDeviceGrant.update({ where: { connectionId: expired.connectionId }, data: { accessExpiresAt: new Date(now.getTime() - 1000) } });
    expect(await outward(await resolve(expired.accessToken))).toEqual(signIn);

    const revoked = await claimBusinessAccessToken(operator, admin, [read], now);
    await revokeMemberAgentConnection({ workspaceId: operator.workspaceId, connectionId: revoked.connectionId, actor: operator.actor, now });
    expect(await outward(await resolve(revoked.accessToken))).toEqual(signIn);

    const departed = await claimBusinessAccessToken(operator, admin, [read], now);
    await db.membership.update({ where: { id: operator.membershipId }, data: { status: MembershipStatus.INACTIVE } });
    try {
      expect(await outward(await resolve(departed.accessToken))).toEqual(signIn);
    } finally {
      await db.membership.update({ where: { id: operator.membershipId }, data: { status: MembershipStatus.ACTIVE } });
    }

    for (const connectionId of [expired.connectionId, revoked.connectionId, departed.connectionId]) {
      expect(await refusals(connectionId)).toEqual([]);
    }
    for (const connectionId of [expired.connectionId, departed.connectionId]) {
      await revokeMemberAgentConnection({ workspaceId: operator.workspaceId, connectionId, actor: operator.actor, now });
    }
  });

  it("refuses with one audit row when the membership is gone between classification and the read", async () => {
    const { accessToken, connectionId } = await claimBusinessAccessToken(operator, admin, [read], now);
    const classifiedEarlier = await classifyBusinessActionAccessToken(accessToken);
    expect(classifiedEarlier).toMatchObject({ ok: true });
    await db.membership.update({ where: { id: operator.membershipId }, data: { status: MembershipStatus.INACTIVE } });
    try {
      vi.mocked(classifyBusinessActionAccessToken).mockResolvedValueOnce(classifiedEarlier);
      expect(await outward(await resolve(accessToken))).toEqual(signIn);
    } finally {
      await db.membership.update({ where: { id: operator.membershipId }, data: { status: MembershipStatus.ACTIVE } });
    }
    const rows = await refusals(connectionId);
    expect(rows.map((row) => JSON.parse(row.payload ?? "null"))).toEqual([{ route, capability: read, code: "standing_lost" }]);
    await revokeMemberAgentConnection({ workspaceId: operator.workspaceId, connectionId, actor: operator.actor, now });
  });

  it("keeps the refusal when its audit row cannot be written", async () => {
    const { accessToken, connectionId } = await claimBusinessAccessToken(operator, admin, [write], now);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      vi.mocked(writeAuditLog).mockRejectedValueOnce(Object.assign(new Error("fixture audit failure"), { code: "P1001" }));
      expect(await outward(await resolve(accessToken))).toEqual(notAllowed);
      expect(warn).toHaveBeenCalledWith("[business-action]", JSON.stringify({ event: "refusal_audit_failed", route, error: "Error:P1001" }));
    } finally {
      warn.mockRestore();
    }
    expect(await refusals(connectionId)).toEqual([]);
    await revokeMemberAgentConnection({ workspaceId: operator.workspaceId, connectionId, actor: operator.actor, now });
  });

  it("refuses for a route's own role check with one audit row, and keeps that refusal when the row cannot be written", async () => {
    const { accessToken, connectionId } = await claimBusinessAccessToken(operator, admin, [read], now);
    const caller = await resolve(accessToken);
    if (caller.kind !== "business_action") throw new Error(`Expected a business action caller, got ${caller.kind}`);
    expect(await outward({ kind: "refused", response: await refuseBusinessActionRole(caller) })).toEqual(notAllowed);
    const rows = await refusals(connectionId);
    expect(rows).toEqual([{ workspaceId: operator.workspaceId, userId: operator.actor.userId, payload: expect.any(String) }]);
    expect(JSON.parse(rows[0]?.payload ?? "null")).toEqual({ route, capability: read, code: "role_refused" });

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      vi.mocked(writeAuditLog).mockRejectedValueOnce(Object.assign(new Error("fixture audit failure"), { code: "P1001" }));
      expect(await outward({ kind: "refused", response: await refuseBusinessActionRole(caller) })).toEqual(notAllowed);
      expect(warn).toHaveBeenCalledWith("[business-action]", JSON.stringify({ event: "refusal_audit_failed", route, error: "Error:P1001" }));
    } finally {
      warn.mockRestore();
    }
    expect(await refusals(connectionId)).toHaveLength(1);
    await revokeMemberAgentConnection({ workspaceId: operator.workspaceId, connectionId, actor: operator.actor, now });
  });
});
