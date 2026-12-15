import { randomUUID } from "node:crypto";
import { SourceType, WorkspaceRole } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/api/commitments/[id]/terminal-status/route";
import * as audit from "@/lib/audit";
import { enablePrivateMemoryStatusProcess, memoryStatusDatabase } from "@/lib/memory/status-write-database";
import { db } from "@/lib/db";
import {
  addBusinessMember, businessRequest, claimBusinessAccessToken, createBusinessWorkspace, databaseNow, decideFixtureBusinessConfirmation,
  enableBusinessActionChannel, type FixtureMember,
} from "./business-action.mysql-test-fixtures";

const routes = ["commitments/[id]/terminal-status:GET", "commitments/[id]/terminal-status:POST"];
const scopes = ["platform.commitment.status-read", "platform.commitment.change-status"];
const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
const id = "commitment-" + randomUUID();
const path = "https://site.example.test/api/commitments/" + id + "/terminal-status";
const context = { params: Promise.resolve({ id }) };
const get = (token: string | null, query = "") => GET(businessRequest(path + query, token), context);
const post = (token: string, body: Record<string, unknown>, phase = "") => POST(new Request(path + phase, {
  method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: JSON.stringify(body),
}), context);

async function confirmed(token: string, body: Record<string, unknown>) {
  const prepared = await post(token, body, "?phase=prepare");
  expect(prepared.status).toBe(200);
  const { confirmationRef } = (await prepared.json()).data;
  await decideFixtureBusinessConfirmation(token, confirmationRef);
  return { ...body, confirmationRef };
}

(databaseUrl ? describe.sequential : describe.skip)("workspace commitment status writes against MySQL", () => {
  let workspaceId: string, member: FixtureMember, token: string, readOnly: string, peer: string, connectionId: string;
  const otherManagers: string[] = [];
  const snapshot = async () => {
    const result = await get(token);
    expect(result.status).toBe(200);
    return (await result.json()).data;
  };
  const operation = async (status: string) => ({
    operationKey: randomUUID(), status, expectedRevision: (await snapshot()).revision,
  });
  beforeAll(async () => {
    if (!databaseUrl || databaseUrl !== process.env.DATABASE_URL || !["localhost", "127.0.0.1"].includes(new URL(databaseUrl).hostname)) {
      throw new Error("Use an isolated MySQL fixture.");
    }
    enableBusinessActionChannel(routes);
    vi.stubEnv("HELM_MEMORY_STATUS_WEBSITE_DB_USER", decodeURIComponent(new URL(databaseUrl).username));
    enablePrivateMemoryStatusProcess();
    if (!memoryStatusDatabase()) throw new Error("Use the dedicated status-write fixture identity.");
    const now = await databaseNow();
    workspaceId = await createBusinessWorkspace(id, scopes);
    const other = await createBusinessWorkspace(id + "-other", scopes);
    const add = (name: string, role: WorkspaceRole, scope = workspaceId) =>
      addBusinessMember(scope, name + "-" + id + "@example.test", role, now);
    member = await add("manager", WorkspaceRole.ADMIN);
    const approver = await add("owner", WorkspaceRole.OWNER);
    const outsider = await add("other-owner", WorkspaceRole.OWNER, other);
    const otherApprover = await add("other-admin", WorkspaceRole.ADMIN, other);
    ({ accessToken: token, connectionId } = await claimBusinessAccessToken(member, approver, scopes, now));
    const operator = await add("operator", WorkspaceRole.OPERATOR);
    const reviewer = await add("reviewer", WorkspaceRole.REVIEWER);
    otherManagers.push((await claimBusinessAccessToken(approver, member, scopes, now)).accessToken,
      (await claimBusinessAccessToken(operator, approver, scopes, now)).accessToken,
      (await claimBusinessAccessToken(reviewer, approver, scopes, now)).accessToken);
    readOnly = (await claimBusinessAccessToken(member, approver, [scopes[0]], now)).accessToken;
    peer = (await claimBusinessAccessToken(outsider, otherApprover, scopes, now)).accessToken;
    await db.commitment.create({ data: { id, workspaceId, title: "Synthetic private title", commitmentText: "Synthetic private text",
      sourceType: SourceType.USER_EDIT, sourceId: "fixture", statusNote: "Synthetic private note" } });
  });

  afterAll(async () => { await memoryStatusDatabase()?.$disconnect(); vi.unstubAllEnvs(); await db.$disconnect(); });

  it("keeps authority separate from the old browser route and returns only the approved fields", async () => {
    expect((await get(null)).status).toBe(404);
    expect((await get(peer)).status).toBe(404);
    expect(await snapshot()).toEqual({ commitmentId: id, status: "OPEN", overdue: false, fulfilledAt: null,
      revision: expect.stringMatching(/^[a-f0-9]{64}$/u) });
    const input = await operation("OVERDUE");
    expect((await post(readOnly, input)).status).toBe(403);
    expect((await post(token, { ...input, status: "RESOLVED" })).status).toBe(400);
    expect((await post(token, { ...input, confirmed: true })).status).toBe(400);
    enableBusinessActionChannel([routes[0]]);
    expect((await post(token, input)).status).toBe(404);
    enableBusinessActionChannel(routes);
  });

  it("retains native overdue, fulfilled and reopening semantics and checks the original connection", async () => {
    const input = await operation("OVERDUE");
    const first = await post(token, await confirmed(token, input));
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(firstBody.data).toMatchObject({ commitmentId: id, status: "OVERDUE", overdue: true, fulfilledAt: null });
    expect((await post(token, { ...input, operationKey: randomUUID() })).status).toBe(409);
    const fulfilled = await post(token, await confirmed(token, await operation("FULFILLED")));
    expect(fulfilled.status).toBe(200);
    expect((await fulfilled.json()).data).toMatchObject({ status: "FULFILLED", overdue: false, fulfilledAt: expect.any(String) });
    expect((await post(token, await confirmed(token, await operation("OPEN")))).status).toBe(200);
    expect(await db.commitment.findUniqueOrThrow({ where: { id } })).toMatchObject({
      status: "OPEN", overdueFlag: false, fulfilledAt: null, statusNote: "Synthetic private note",
    });
    expect(await (await get(token, "?operationKey=" + input.operationKey)).json()).toEqual(firstBody);
    expect(await (await post(token, input)).json()).toEqual(firstBody);
    expect((await get(readOnly, "?operationKey=" + input.operationKey)).status).toBe(404);
    expect((await post(token, { ...input, statusNote: "changed" })).status).toBe(409);
    expect(await db.deltaEvent.findMany({ where: { objectId: id }, select: { eventType: true } }))
      .toEqual(expect.arrayContaining([{ eventType: "commitment_overdue" }, { eventType: "commitment_fulfilled" },
        { eventType: "commitment_status_updated" }]));
    expect(await db.commitmentStatusWriteReceipt.count({ where: { workspaceId } })).toBe(3);
  });

  it("uses the same internal website roles for writes and each original receipt", async () => {
    for (const manager of otherManagers) {
      const input = await operation("IN_PROGRESS");
      expect((await post(manager, await confirmed(manager, input))).status).toBe(200);
      const receipt = await get(manager, "?operationKey=" + input.operationKey);
      expect(receipt.status).toBe(200);
      expect((await receipt.json()).data).toMatchObject({ status: "IN_PROGRESS", evolution: "pending_verification" });
      expect((await get(token, "?operationKey=" + input.operationKey)).status).toBe(404);
    }
    expect((await post(token, await confirmed(token, await operation("OPEN")))).status).toBe(200);
  });

  it("rolls back the real transaction on audit interruption and denies a current role or device removal", async () => {
    const input = await operation("CANCELED");
    const command = await confirmed(token, input);
    const original = audit.writeAuditLog;
    const witness = vi.spyOn(audit, "writeAuditLog").mockImplementation((event, options) =>
      event.actionType === "COMMITMENT_STATUS_UPDATED" ? Promise.reject(new Error("Fixture audit interruption")) : original(event, options));
    try {
      expect((await post(token, command)).status).toBe(503);
    } finally {
      witness.mockRestore();
    }
    expect((await snapshot()).status).toBe("OPEN");
    expect((await get(token, "?operationKey=" + input.operationKey)).status).toBe(404);
    await db.membership.update({ where: { id: member.membershipId }, data: { role: WorkspaceRole.MEMBER } });
    expect((await post(token, input)).status).toBe(403);
    await db.membership.update({ where: { id: member.membershipId }, data: { role: WorkspaceRole.ADMIN } });
    await db.aiDeviceGrant.update({ where: { connectionId }, data: { revokedAt: await databaseNow() } });
    expect((await get(token)).status).toBe(401);
  });
});
