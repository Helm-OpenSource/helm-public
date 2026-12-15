import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { SourceType, WorkspaceRole } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { POST as resolve } from "@/app/api/blockers/[id]/terminal-resolve/route";
import { GET as readStatus, POST as change } from "@/app/api/blockers/[id]/terminal-status/route";
import { db } from "@/lib/db";
import * as audit from "@/lib/audit";
import * as analytics from "@/lib/analytics";
import * as evolution from "@/lib/evolution/pattern-detection.service";
import { refreshBlockerReceiptEvolution } from "@/lib/memory/blocker-receipt-evolution";
import { enablePrivateMemoryStatusProcess, memoryStatusDatabase } from "@/lib/memory/status-write-database";
import {
  addBusinessMember, businessRequest, claimBusinessAccessToken, createBusinessWorkspace, databaseNow, decideFixtureBusinessConfirmation,
  enableBusinessActionChannel, type FixtureMember,
} from "./business-action.mysql-test-fixtures";

const routes = ["blockers/[id]/terminal-status:GET", "blockers/[id]/terminal-status:POST", "blockers/[id]/terminal-resolve:POST"];
const scopes = ["platform.blocker.status-read", "platform.blocker.change-status", "platform.blocker.resolve"];
const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
const origin = "https://site.example.test";
const prefix = randomUUID();
const objectId = "blocker-" + prefix;
const path = origin + "/api/blockers/" + objectId + "/terminal-status";
const context = (id = objectId) => ({ params: Promise.resolve({ id }) });
const get = (token: string | null, query = "", id = objectId) =>
  readStatus(businessRequest(path + query, token), context(id));

function post(token: string, body: Record<string, unknown>, handler = change, id = objectId, phase?: string) {
  const scopedPath = path.replace(objectId, id);
  const target = handler === resolve ? scopedPath.replace("terminal-status", "terminal-resolve") : scopedPath;
  return handler(new Request(phase ? target + "?phase=" + phase : target, { method: "POST", headers: { Authorization: "Bearer " + token,
    "Content-Type": "application/json" }, body: JSON.stringify(body) }), context(id));
}
async function prepare(token: string, body: Record<string, unknown>, handler = change) {
  const prepared = await post(token, body, handler, objectId, "prepare");
  expect(prepared.status).toBe(200);
  const { confirmationRef } = (await prepared.json()).data;
  return { confirmationRef: confirmationRef as string };
}

async function confirmed(token: string, body: Record<string, unknown>, handler = change) {
  const ticket = await prepare(token, body, handler);
  await decideFixtureBusinessConfirmation(token, ticket.confirmationRef);
  return { ...body, ...ticket };
}

const fresh = async (token: string) => {
  const result = await get(token);
  expect(result.status).toBe(200);
  return { operationKey: randomUUID(), expectedRevision: (await result.json()).data.revision };
};

(databaseUrl ? describe.sequential : describe.skip)("workspace blocker writes against MySQL", () => {
  let workspaceId: string, member: FixtureMember, token: string, alternate: string, withoutResolve: string,
    visitor: string, reviewer: string, owner: string, forbiddenMember: string, foreign: string, connectionId: string;

  beforeAll(async () => {
    if (!databaseUrl || databaseUrl !== process.env.DATABASE_URL || !["localhost", "127.0.0.1"].includes(new URL(databaseUrl).hostname)) {
      throw new Error("Use an isolated MySQL fixture.");
    }
    enableBusinessActionChannel(routes);
    vi.stubEnv("HELM_MEMORY_STATUS_WEBSITE_DB_USER", decodeURIComponent(new URL(databaseUrl).username));
    enablePrivateMemoryStatusProcess();
    if (!memoryStatusDatabase()) throw new Error("Use the dedicated status-write fixture identity.");
    const now = await databaseNow();
    workspaceId = await createBusinessWorkspace("blocker-" + prefix, scopes);
    const other = await createBusinessWorkspace("other-" + prefix, scopes);
    const add = (label: string, role: WorkspaceRole, scope = workspaceId) =>
      addBusinessMember(scope, label + "-" + prefix + "@example.test", role, now);
    member = await add("manager", WorkspaceRole.ADMIN);
    const approver = await add("owner", WorkspaceRole.OWNER);
    const operator = await add("operator", WorkspaceRole.OPERATOR);
    const reviewingMember = await add("reviewer", WorkspaceRole.REVIEWER);
    const ordinary = await add("member", WorkspaceRole.MEMBER);
    const peer = await add("peer", WorkspaceRole.OWNER, other);
    const peerApprover = await add("peer-approver", WorkspaceRole.ADMIN, other);
    ({ accessToken: token, connectionId } = await claimBusinessAccessToken(member, approver, scopes, now));
    alternate = (await claimBusinessAccessToken(member, approver, scopes, now)).accessToken;
    withoutResolve = (await claimBusinessAccessToken(member, approver, scopes.slice(0, 2), now)).accessToken;
    owner = (await claimBusinessAccessToken(approver, member, scopes, now)).accessToken;
    reviewer = (await claimBusinessAccessToken(reviewingMember, approver, scopes, now)).accessToken;
    forbiddenMember = (await claimBusinessAccessToken(ordinary, approver, scopes, now)).accessToken;
    visitor = (await claimBusinessAccessToken(operator, approver, scopes, now)).accessToken;
    foreign = (await claimBusinessAccessToken(peer, peerApprover, scopes, now)).accessToken;
    await db.blocker.create({ data: { workspaceId, id: objectId, title: "synthetic title", blockerText: "synthetic description",
      blockerType: "fixture", sourceType: SourceType.USER_EDIT, sourceId: "fixture", resolutionNote: "synthetic private note" } });
  });

  afterAll(async () => { await memoryStatusDatabase()?.$disconnect(); vi.unstubAllEnvs(); await db.$disconnect(); });

  it("limits the separate scopes and current roles and closes absent or foreign objects", async () => {
    expect((await get(null)).status).toBe(404);
    expect((await get(forbiddenMember)).status).toBe(403);
    for (const permitted of [token, visitor, reviewer, owner]) expect((await get(permitted)).status).toBe(200);
    const missingIdentity = process.env.HELM_MEMORY_STATUS_DATABASE_URL;
    vi.stubEnv("HELM_MEMORY_STATUS_DATABASE_URL", process.env.DATABASE_URL);
    expect((await get(token)).status).toBe(503);
    vi.stubEnv("HELM_MEMORY_STATUS_DATABASE_URL", missingIdentity);
    for (const id of [objectId, "missing"]) {
      const result = await get(foreign, "", id);
      expect([result.status, await result.text()]).toEqual([404, ""]);
    }
    const update = await fresh(token);
    expect((await post(withoutResolve, update, resolve)).status).toBe(403);
    expect((await post(token, { ...update, status: "RESOLVED" })).status).toBe(400);
    expect((await post(token, { ...update, status: "MONITORING", confirmed: true })).status).toBe(400);
    enableBusinessActionChannel([]);
    expect((await post(token, { ...update, status: "MONITORING" })).status).toBe(404);
    enableBusinessActionChannel(routes);
    expect(await db.blockerStatusWriteReceipt.count({ where: { workspaceId } })).toBe(0);
  });

  it("requires the website decision and binds the ticket to the connection, action and intent", async () => {
    const input = { ...(await fresh(token)), status: "MONITORING" };
    const check = (body: Record<string, unknown>, phase: string, bearer = token, handler = change) =>
      post(bearer, body, handler, objectId, phase);
    const missing = await post(token, input);
    expect(missing.status).toBe(409);
    expect(await missing.json()).toEqual({ error: { code: "confirmation_required" } });
    const ticket = await prepare(token, input);
    expect(await prepare(token, input)).toEqual(ticket);
    expect((await check(ticket, "status", alternate)).status).toBe(404);
    expect((await check(ticket, "cancel", token, resolve)).status).toBe(404);
    const anotherBlocker = await db.blocker.create({ data: { workspaceId, title: "Other fixture",
      blockerText: "Other fixture", blockerType: "fixture", sourceType: SourceType.USER_EDIT, sourceId: "wrong-target" } });
    for (const phase of ["status", "cancel"]) {
      expect((await post(token, ticket, change, anotherBlocker.id, phase)).status).toBe(404);
    }
    expect((await post(token, { ...input, ...ticket })).status).toBe(409);
    expect((await check(ticket, "cancel")).status).toBe(200);
    expect((await (await check(ticket, "status")).json()).data.state).toBe("cancelled");
    expect((await post(token, { ...input, ...ticket })).status).toBe(409);

    const another = { ...input, operationKey: randomUUID() };
    const approved = await confirmed(token, another);
    const mismatched = await post(token, { ...approved, resolutionNote: "different" });
    expect(await mismatched.json()).toEqual({ error: { code: "binding_mismatch" } });
    expect((await (await check({ confirmationRef: approved.confirmationRef }, "status")).json()).data.state).toBe("confirmed");

    const rejected = await prepare(token, { ...input, operationKey: randomUUID() });
    await decideFixtureBusinessConfirmation(token, rejected.confirmationRef, "reject");
    expect((await (await check(rejected, "status")).json()).data.state).toBe("rejected");

    const expiredInput = { ...input, operationKey: randomUUID() };
    const expired = await prepare(token, expiredInput);
    await db.businessActionConfirmation.update({
      where: { id: expired.confirmationRef }, data: { expiresAt: new Date(0) },
    });
    const expiredResult = await post(token, { ...expiredInput, ...expired });
    expect(expiredResult.status).toBe(410);
    expect(await expiredResult.json()).toEqual({ error: { code: "confirmation_expired" } });
    expect(await db.blockerStatusWriteReceipt.count({ where: { workspaceId } })).toBe(0);
  });

  it("limits concurrent preparation across distinct targets for the same connection", async () => {
    const records = await Promise.all(Array.from({ length: 6 }, (_, index) => db.blocker.create({
      data: { workspaceId, title: "Concurrent fixture", blockerText: "Concurrent fixture",
        blockerType: "fixture", sourceType: SourceType.USER_EDIT, sourceId: "pending-limit-" + index },
    })));
    const commands = await Promise.all(records.map(async record => {
      const current = (await (await get(alternate, "", record.id)).json()).data;
      return { operationKey: randomUUID(), expectedRevision: current.revision, status: "MONITORING" };
    }));
    const prepared = await Promise.all(records.map((record, index) =>
      post(alternate, commands[index], change, record.id, "prepare")));
    expect(prepared.map(result => result.status).sort()).toEqual([200, 200, 200, 200, 200, 429]);
  });

  it("serializes competing operations and replays the original result without writing again", async () => {
    const input = { ...(await fresh(token)), status: "MONITORING" };
    const first = await confirmed(token, input);
    const second = await confirmed(token, { ...input, operationKey: randomUUID(), status: "IGNORED" });
    const answers = await Promise.all([post(token, first), post(token, second)]);
    expect(answers.map(answer => answer.status).sort()).toEqual([200, 409]);
    const winner = await answers.find(answer => answer.status === 200)!.json();
    const key = winner.data.operationKey;
    const replay = { ...input, status: winner.data.status, operationKey: key };
    const original = await (await get(token, "?operationKey=" + key)).json();
    expect(original).toEqual(winner);
    expect(await (await post(token, replay)).json()).toEqual(winner);
    expect((await post(token, { ...replay, resolutionNote: "changed" })).status).toBe(409);
    expect((await get(alternate, "?operationKey=" + key)).status).toBe(404);
    expect((await post(alternate, replay)).status).toBe(404);
    const another = await db.blocker.create({ data: { workspaceId, title: "other synthetic blocker",
      blockerText: "other synthetic description", blockerType: "fixture", sourceType: SourceType.USER_EDIT, sourceId: "other-fixture" } });
    expect((await post(token, replay, change, another.id)).status).toBe(409);
    expect((await get(token, "?operationKey=" + key, another.id)).status).toBe(404);
    expect(await db.blockerStatusWriteReceipt.count({ where: { workspaceId } })).toBe(1);
    expect(await db.deltaEvent.count({ where: { objectId: objectId } })).toBe(1);
    expect(await db.eventLog.count({ where: { targetId: objectId, eventName: "blocker_status_updated" } })).toBe(1);
    expect(await db.auditLog.count({ where: { targetId: objectId, actionType: "BLOCKER_STATUS_UPDATED" } })).toBe(1);
    expect(JSON.stringify(original)).not.toMatch(/synthetic|fixture|connectionId/);
  });

  it("rolls back the status, source delta and receipt when the audit write fails", async () => {
    const input = { ...(await fresh(token)), status: "OPEN" };
    const command = await confirmed(token, input);
    const before = await db.blocker.findUniqueOrThrow({ where: { id: objectId } });
    const writeAudit = audit.writeAuditLog;
    const failure = vi.spyOn(audit, "writeAuditLog").mockImplementation((event, options) => {
      if (event.actionType === "BLOCKER_STATUS_UPDATED") return Promise.reject(new Error("Fixture audit interruption"));
      return writeAudit(event, options);
    });
    try {
      expect((await post(token, command)).status).toBe(503);
    } finally {
      failure.mockRestore();
    }
    expect(await db.blocker.findUniqueOrThrow({ where: { id: objectId } })).toEqual(before);
    expect((await db.businessActionConfirmation.findUniqueOrThrow({
      where: { id: command.confirmationRef },
    })).status).toBe("confirmed");
    expect((await get(token, "?operationKey=" + input.operationKey)).status).toBe(404);
    expect(await db.deltaEvent.count({ where: { objectId } })).toBe(1);
  });

  it("invokes evolution only by independent claim and never repeats a partially applied attempt", async () => {
    const input = { ...(await fresh(token)), status: "MONITORING" };
    const attempt = vi.spyOn(evolution, "refreshEvolutionState").mockImplementation(async () => {
      await db.eventLog.create({ data: { workspaceId, eventName: "fixture_partial_evolution",
        eventCategory: "fixture", targetId: objectId } });
      throw new Error("Fixture failure after one derived write");
    });
    try {
      const written = await post(token, await confirmed(token, input));
      expect(written.status).toBe(200);
      const receipt = await written.json();
      expect(receipt.data.evolution).toBe("pending_verification");
      expect(await (await get(token, "?operationKey=" + input.operationKey)).json()).toEqual(receipt);
      expect(await (await post(token, input)).json()).toEqual(receipt);
      expect(attempt).not.toHaveBeenCalled();
      const committed = await db.blockerStatusWriteReceipt.findFirstOrThrow({
        where: { workspaceId, revision: receipt.data.revision }, select: { id: true },
      });
      expect(await refreshBlockerReceiptEvolution(committed.id)).toBe("pending_verification");
      expect(await refreshBlockerReceiptEvolution(committed.id)).toBe("pending_verification");
      expect(attempt).toHaveBeenCalledTimes(1);
      expect(await db.eventLog.count({ where: { workspaceId, eventName: "fixture_partial_evolution", targetId: objectId } })).toBe(1);
    } finally {
      attempt.mockRestore();
    }
  });

  it("treats failure of the final evolution event as pending verification", async () => {
    const input = { ...(await fresh(token)), status: "IGNORED" };
    const log = analytics.logEvent;
    const completion = vi.fn();
    const event = vi.spyOn(analytics, "logEvent").mockImplementation((data, options) => {
      if (data.eventName !== "evolution_state_refreshed") return log(data, options);
      completion(options);
      return Promise.reject(new Error("Fixture final event write failed"));
    });
    try {
      const written = await post(token, await confirmed(token, input));
      expect(written.status).toBe(200);
      const receipt = (await written.json()).data;
      expect(receipt.evolution).toBe("pending_verification");
      expect(completion).not.toHaveBeenCalled();
      const committed = await db.blockerStatusWriteReceipt.findFirstOrThrow({
        where: { workspaceId, revision: receipt.revision }, select: { id: true },
      });
      expect(await refreshBlockerReceiptEvolution(committed.id)).toBe("pending_verification");
      expect((await (await get(token, "?operationKey=" + input.operationKey)).json()).data.evolution).toBe("pending_verification");
      expect((await post(token, input)).status).toBe(200);
      expect(completion).toHaveBeenCalledExactlyOnceWith({ strict: true });
    } finally {
      event.mockRestore();
    }
  });

  it("runs a separate loopback process without website credentials and dispatches only the status API", async () => {
    const env = { ...process.env };
    delete env.DATABASE_URL;
    delete env.MEMBER_MCP_DATABASE_URL;
    const child = spawn(process.execPath, ["--conditions=react-server", "--import", "tsx", "scripts/run-memory-status-service.ts", "0"],
      { env, stdio: ["ignore", "pipe", "pipe"] });
    const closed = once(child, "close");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const port = await new Promise<number>((resolve, reject) => {
        let output = "";
        let diagnostics = "";
        timer = setTimeout(() => reject(new Error("Private service did not start")), 5000);
        child.stderr.on("data", chunk => { diagnostics = (diagnostics + String(chunk)).slice(-1200); });
        child.once("exit", code => reject(new Error(`Private service exited (${code}): ${diagnostics}`)));
        child.stdout.on("data", chunk => {
          output += String(chunk);
          const line = output.split("\n").find(value => value.startsWith('{"port":'));
          if (line) resolve(JSON.parse(line).port);
        });
      });
      const base = "http://127.0.0.1:" + port;
      const headers = { Authorization: "Bearer " + reviewer, "Content-Type": "application/json" };
      expect((await fetch(base + "/api/blockers", { headers })).status).toBe(404);
      const route = base + new URL(path).pathname;
      const current = await (await fetch(route, { headers })).json();
      const input = { status: "OPEN", operationKey: randomUUID(), expectedRevision: current.data.revision };
      const prepared = await fetch(route + "?phase=prepare", { method: "POST", headers, body: JSON.stringify(input) });
      expect(prepared.status).toBe(200);
      const { confirmationRef } = (await prepared.json()).data;
      await decideFixtureBusinessConfirmation(reviewer, confirmationRef);
      const update = await fetch(route, { method: "POST", headers, body: JSON.stringify({ ...input, confirmationRef }) });
      expect(update.status).toBe(200);
      const receipt = await update.json();
      expect(await (await fetch(route + "?operationKey=" + input.operationKey, { headers })).json()).toEqual(receipt);
      expect(receipt.data.evolution).toBe("pending_verification");
      expect((await fetch(route, { headers: { ...headers, Cookie: "fixture=browser" } })).status).toBe(403);
    } finally {
      if (timer) clearTimeout(timer);
      child.kill("SIGTERM");
      await closed;
    }
  });

  it("permits native writes by every existing internal manager role", async () => {
    for (const manager of [token, visitor, reviewer, owner]) {
      const input = { ...(await fresh(manager)), status: "MONITORING" };
      expect((await post(manager, await confirmed(manager, input))).status).toBe(200);
      expect((await get(manager, "?operationKey=" + input.operationKey)).status).toBe(200);
    }
    expect((await post(forbiddenMember, { ...(await fresh(token)), status: "OPEN" })).status).toBe(403);
  });

  it("preserves resolve and reopen behavior and closes reads after effective revocation", async () => {
    const input = await fresh(token);
    const resolved = await post(token, await confirmed(token, input, resolve), resolve);
    expect(resolved.status).toBe(200);
    expect((await resolved.json()).data).toMatchObject({ status: "RESOLVED", resolvedAt: expect.any(String) });
    const reopened = await confirmed(token, { ...(await fresh(token)), status: "OPEN" });
    expect((await post(token, reopened)).status).toBe(200);
    const blocker = await db.blocker.findUniqueOrThrow({ where: { id: objectId } });
    expect(blocker).toMatchObject({ status: "OPEN", resolvedAt: null, resolutionNote: "synthetic private note" });
    await db.membership.update({ where: { id: member.membershipId }, data: { role: WorkspaceRole.MEMBER } });
    expect((await get(token, "?operationKey=" + input.operationKey)).status).toBe(403);
    await db.membership.update({ where: { id: member.membershipId }, data: { role: WorkspaceRole.ADMIN } });
    await db.aiDeviceGrant.update({ where: { connectionId }, data: { revokedAt: await databaseNow() } });
    expect((await get(token, "?operationKey=" + input.operationKey)).status).toBe(401);
  });
});
