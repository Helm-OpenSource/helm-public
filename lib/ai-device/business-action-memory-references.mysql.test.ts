import { SourceType, WorkspaceRole } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/session", async (original) => {
  const actual = await original<typeof import("@/lib/auth/session")>();
  return { ...actual, getCurrentWorkspace: vi.fn(actual.getCurrentWorkspace) };
});

import { GET as listBlockerRefs } from "@/app/api/blockers/references/route";
import { GET as listCommitmentRefs } from "@/app/api/commitments/references/route";
import { GET as legacyBlockers } from "@/app/api/blockers/route";
import { GET as legacyCommitments } from "@/app/api/commitments/route";
import { getCurrentWorkspace } from "@/lib/auth/session";
import { db } from "@/lib/db";
import {
  addBusinessMember, businessRequest, claimBusinessAccessToken, createBusinessWorkspace, databaseNow,
  enableBusinessActionChannel, type FixtureMember,
} from "./business-action.mysql-test-fixtures";

const keys = ["blockers/references:GET", "commitments/references:GET", "blockers:GET", "commitments:GET"];
const newScopes = ["platform.blocker.references", "platform.commitment.references"];
const legacyScopes = ["platform.blocker.list", "platform.commitment.list"];
const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
const origin = "https://site.example.test";
const kinds = [
  { route: "blockers", get: listBlockerRefs, legacy: legacyBlockers, scope: newScopes[0] },
  { route: "commitments", get: listCommitmentRefs, legacy: legacyCommitments, scope: newScopes[1] },
] as const;

(databaseUrl ? describe.sequential : describe.skip)("workspace memory reference pages against MySQL", () => {
  let workspaceId: string, otherWorkspace: string, member: FixtureMember;
  let scoped: string, old: string, visitor: string, other: string, connectionId: string;
  let fixedTime: Date, past: Date, future: Date;
  const prefix = process.pid.toString(36);
  const id = (kind: string, n: number) => kind + "-" + prefix + "-" + String(n).padStart(3, "0");
  const get = (item: typeof kinds[number], token: string | null, query = "") =>
    item.get(businessRequest(origin + "/api/" + item.route + "/references" + query, token));

  beforeAll(async () => {
    if (!databaseUrl || process.env.DATABASE_URL !== databaseUrl) throw new Error("Use the isolated fixture database.");
    const url = new URL(databaseUrl);
    if (url.protocol !== "mysql:" || !["localhost", "127.0.0.1"].includes(url.hostname)) {
      throw new Error("Use a local MySQL fixture.");
    }
    enableBusinessActionChannel(keys);
    fixedTime = await databaseNow();
    past = new Date(fixedTime.getTime() - 24 * 60 * 60 * 1000);
    future = new Date(fixedTime.getTime() + 24 * 60 * 60 * 1000);
    workspaceId = await createBusinessWorkspace("memory-refs-" + prefix, [...newScopes, ...legacyScopes]);
    otherWorkspace = await createBusinessWorkspace("memory-refs-empty-" + prefix, newScopes);
    const add = (label: string, role: WorkspaceRole, where: string = workspaceId) =>
      addBusinessMember(where, label + "-" + prefix + "@example.test", role, fixedTime);
    member = await add("manager", WorkspaceRole.ADMIN);
    const approver = await add("owner", WorkspaceRole.OWNER);
    const operator = await add("operator", WorkspaceRole.OPERATOR);
    const peer = await add("other-owner", WorkspaceRole.OWNER, otherWorkspace);
    const peerApprover = await add("other-approver", WorkspaceRole.ADMIN, otherWorkspace);
    const verified = await claimBusinessAccessToken(member, approver, newScopes, fixedTime);
    scoped = verified.accessToken;
    connectionId = verified.connectionId;
    old = (await claimBusinessAccessToken(member, approver, legacyScopes, fixedTime)).accessToken;
    visitor = (await claimBusinessAccessToken(operator, approver, newScopes, fixedTime)).accessToken;
    other = (await claimBusinessAccessToken(peer, peerApprover, newScopes, fixedTime)).accessToken;
    const fixture = { workspaceId, title: "Synthetic private title", sourceType: SourceType.USER_EDIT,
      sourceId: "synthetic-private-source", updatedAt: fixedTime };
    await db.blocker.createMany({ data: Array.from({ length: 52 }, (_, n) => ({
      ...fixture, id: id("blocker", n), blockerType: "synthetic-private-type", blockerText: "Synthetic private blocker",
      severity: n === 0 ? 100 : 20, status: "OPEN",
    })) });
    await db.commitment.createMany({ data: Array.from({ length: 52 }, (_, n) => ({
      ...fixture, id: id("commitment", n), commitmentText: "Synthetic private commitment",
      dueDate: n === 0 ? past : n === 1 ? future : null, status: "OPEN",
    })) });
  });

  afterAll(async () => { vi.unstubAllEnvs(); await db.$disconnect(); });

  it("keeps approved terminal routes disjoint and leaves the existing website result intact", async () => {
    const workspace = await db.workspace.findUniqueOrThrow({ where: { id: workspaceId } });
    for (const item of kinds) {
      const url = origin + "/api/" + item.route;
      for (const [handler, token, path] of [
        [item.legacy, scoped, url], [item.get, old, url + "/references"],
      ] as const) {
        const response = await handler(businessRequest(path, token));
        expect([response.status, await response.json()]).toEqual([403, { error: { code: "route_not_allowed" } }]);
      }
      expect((await get(item, visitor)).status).toBe(403);
      expect((await get(item, null)).status).toBe(404);
      vi.mocked(getCurrentWorkspace).mockResolvedValue(workspace);
      const browser = await item.legacy(new Request(url + "?query=Synthetic"));
      expect(browser.status).toBe(200);
      expect(JSON.stringify(await browser.json())).toContain("Synthetic private title");
      // The list keeps its own capability; its terminal answer carries no title.
      const legacy = await item.legacy(businessRequest(url, old));
      expect(legacy.status).toBe(200);
      const listed = JSON.stringify(await legacy.json());
      expect(listed).toContain(id(item.route === "blockers" ? "blocker" : "commitment", 51));
      for (const text of ["Synthetic private", "synthetic-private"]) expect(listed).not.toContain(text);

      enableBusinessActionChannel(["blockers:GET", "commitments:GET"]);
      const off = await get(item, scoped);
      expect([off.status, await off.text()]).toEqual([404, ""]);
      enableBusinessActionChannel(keys);
    }
  });

  it("returns only references and stable pages, and hides out-of-scope cursors", async () => {
    const [blockers, commitments] = kinds;
    const b = await (await get(blockers, scoped)).json();
    expect(b).toEqual({ success: true, data: {
      rows: [0, ...Array.from({ length: 49 }, (_, n) => 51 - n)].map(n => ({
        blockerRef: id("blocker", n), status: "OPEN", updatedAt: fixedTime.toISOString(),
      })), nextCursor: id("blocker", 3),
    } });
    const bLast = await (await get(blockers, scoped, "?cursor=" + b.data.nextCursor)).json();
    expect(bLast.data).toEqual({ rows: [2, 1].map(n => ({
      blockerRef: id("blocker", n), status: "OPEN", updatedAt: fixedTime.toISOString(),
    })), nextCursor: null });

    const c = await (await get(commitments, scoped)).json();
    expect(c).toEqual({ success: true, data: {
      rows: Array.from({ length: 50 }, (_, n) => ({
        commitmentRef: id("commitment", 51 - n), status: "OPEN", dueAt: null, updatedAt: fixedTime.toISOString(),
      })), nextCursor: id("commitment", 2),
    } });
    const cLast = await (await get(commitments, scoped, "?cursor=" + c.data.nextCursor)).json();
    expect(cLast.data).toEqual({ rows: [
      { commitmentRef: id("commitment", 0), status: "OVERDUE", dueAt: past.toISOString(), updatedAt: fixedTime.toISOString() },
      { commitmentRef: id("commitment", 1), status: "OPEN", dueAt: future.toISOString(), updatedAt: fixedTime.toISOString() },
    ], nextCursor: null });
    for (const item of kinds) {
      const empty = await get(item, other);
      expect([empty.status, empty.headers.get("cache-control"), await empty.json()]).toEqual([
        200, "no-store", { success: true, data: { rows: [], nextCursor: null } },
      ]);
      for (const cursor of [id(item.route === "blockers" ? "blocker" : "commitment", 0), "missing-anchor"]) {
        const hidden = await get(item, other, "?cursor=" + cursor);
        expect([hidden.status, await hidden.text()]).toEqual([404, ""]);
      }
      for (const args of ["?cursor=one&cursor=two", "?cursor=", "?status=OPEN", "?query=private", "?workspaceId=foreign"]) {
        const invalid = await get(item, scoped, args);
        expect([invalid.status, await invalid.json()]).toEqual([400, { error: { code: "invalid_input" } }]);
      }
    }

    const audit = await db.auditLog.findMany({ where: { targetId: connectionId, actionType: "BUSINESS_ACTION_READ_SUCCEEDED" },
      select: { userId: true, workspaceId: true, payload: true } });
    expect(audit).toHaveLength(4);
    for (const event of audit) {
      expect(event.workspaceId).toBe(workspaceId);
      expect(event.userId).toBe(member.actor.userId);
      expect(kinds.map(item => ({ route: item.route + "/references:GET", capability: item.scope })))
        .toContainEqual(JSON.parse(event.payload!));
    }
    expect(await db.blocker.count({ where: { workspaceId } })).toBe(52);
    expect(await db.commitment.count({ where: { workspaceId, status: "OPEN" } })).toBe(52);
  });

  it("checks current roles and device revocation on every page", async () => {
    await db.membership.update({ where: { id: member.membershipId }, data: { role: WorkspaceRole.MEMBER } });
    for (const item of kinds) expect((await get(item, scoped)).status).toBe(403);
    await db.membership.update({ where: { id: member.membershipId }, data: { role: WorkspaceRole.ADMIN } });
    await db.aiDeviceGrant.update({ where: { connectionId }, data: { revokedAt: await databaseNow() } });
    for (const item of kinds) expect((await get(item, scoped)).status).toBe(401);
  });
});
