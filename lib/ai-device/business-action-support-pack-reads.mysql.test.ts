import { ActorType, MembershipStatus, WorkspaceRole } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/audit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/audit")>();
  return { ...actual, writeAuditLog: vi.fn(actual.writeAuditLog) };
});
vi.mock("@/lib/auth/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/session")>();
  return { ...actual, getCurrentWorkspaceSession: vi.fn() };
});

import { GET as exportPack } from "@/app/api/settings/org-admin/support-pack/route";
import { GET as getGuide } from "@/app/api/settings/org-admin/support-pack/guide/route";
import { GET as getReceipt } from "@/app/api/settings/org-admin/support-pack/receipt/route";
import { writeAuditLog } from "@/lib/audit";
import { ORGANIZATION_SUPPORT_PACK_EXPORTED as exportAction } from "@/lib/auth/org-admin-governance";
import {
  ORG_ADMIN_SUPPORT_PACK_PATH as path,
  ORG_ADMIN_SUPPORT_PACK_RECEIPT_HEADER as header,
} from "@/lib/auth/org-admin-support-pack-download";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import { db } from "@/lib/db";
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
const guideScope = "platform.support-pack.export-guide";
const receiptScope = "platform.support-pack.export-receipt";
const scopes = [guideScope, receiptScope];
const routeKeys = ["settings/org-admin/support-pack/guide:GET", "settings/org-admin/support-pack/receipt:GET"];
const url = `https://site.example.test${path}`;
const guide = (token: string | null, headers?: Record<string, string>) =>
  getGuide(businessRequest(`${url}/guide`, token, headers));
const receipt = (token: string, query: string) =>
  getReceipt(businessRequest(`${url}/receipt?${query}`, token));

async function webExport(member: FixtureMember) {
  const membership = await db.membership.findUniqueOrThrow({
    where: { id: member.membershipId },
    include: {
      user: { omit: { passwordHash: true } },
      workspace: { include: { billingAccount: true, trialState: true, workerEntitlements: true } },
    },
  });
  const { user, workspace } = membership;
  vi.mocked(getCurrentWorkspaceSession).mockResolvedValueOnce({
    authSessionId: "fixture-session", user, workspace, membership, accessState: "ACTIVE",
  });
  const response = await exportPack(new Request(url));
  expect(response.status).toBe(200);
  return response.headers.get(header)!;
}

(databaseUrl ? describe.sequential : describe.skip)("support pack guide and receipt on the operator business channel", () => {
  const tag = `support-pack-${process.pid.toString(36)}-${Date.now().toString(36)}`;
  let first: FixtureMember;
  let peer: FixtureMember;
  let other: FixtureMember;
  let admin: FixtureMember;
  let member: FixtureMember;
  const tokens: Record<string, string> = {};
  const connections: Record<string, string> = {};
  let ownRef: string;
  let peerRef: string;
  let otherRef: string;
  let adminRef: string;

  beforeAll(async () => {
    if (databaseUrl !== process.env.DATABASE_URL) throw new Error("Use the isolated fixture database.");
    enableBusinessActionChannel(routeKeys);
    const now = await databaseNow();
    const home = await createBusinessWorkspace(`${tag}-first`, scopes);
    const second = await createBusinessWorkspace(`${tag}-second`, scopes);
    const email = (name: string) => `${tag}-${name}@example.test`;
    first = await addBusinessMember(home, email("first"), WorkspaceRole.OWNER, now);
    admin = await addBusinessMember(home, email("admin"), WorkspaceRole.ADMIN, now);
    peer = await addBusinessMember(home, email("peer"), WorkspaceRole.BILLING_ADMIN, now);
    other = await addBusinessMember(second, email("first"), WorkspaceRole.OWNER, now);
    member = await addBusinessMember(home, email("member"), WorkspaceRole.MEMBER, now);
    tokens.first = (await claimBusinessAccessToken(first, admin, scopes, now)).accessToken;
    ({ accessToken: tokens.admin, connectionId: connections.admin } = await claimBusinessAccessToken(admin, first, scopes, now));
    tokens.peer = (await claimBusinessAccessToken(peer, admin, scopes, now)).accessToken;
    tokens.member = (await claimBusinessAccessToken(member, admin, scopes, now)).accessToken;
    const guideMember = await addBusinessMember(home, email("guide"), WorkspaceRole.ADMIN, now);
    const receiptMember = await addBusinessMember(home, email("receipt"), WorkspaceRole.ADMIN, now);
    ({ accessToken: tokens.guide, connectionId: connections.guide } = await claimBusinessAccessToken(guideMember, admin, [guideScope], now));
    tokens.receipt = (await claimBusinessAccessToken(receiptMember, admin, [receiptScope], now)).accessToken;
    [ownRef, peerRef, otherRef, adminRef] = await Promise.all([
      webExport(first), webExport(peer), webExport(other), webExport(admin),
    ]);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.$disconnect();
  });

  it("returns the fixed settings path and verifies the exact persisted row without writing export audits", async () => {
    const count = () => db.auditLog.count({ where: { workspaceId: first.workspaceId, actionType: exportAction } });
    const before = await count();
    for (const token of [tokens.first, tokens.admin, tokens.peer, tokens.guide]) {
      const response = await guide(token);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      await expect(response.json()).resolves.toEqual({ settingsPath: "/settings?tab=permissions" });
    }
    const checks = [
      [tokens.first, ownRef], [tokens.first, ownRef], [tokens.peer, peerRef], [tokens.admin, adminRef],
    ];
    for (const [token, ref] of checks) {
      const row = await db.auditLog.findUniqueOrThrow({ where: { id: ref } });
      const response = await receipt(token, `receiptRef=${ref}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      await expect(response.json()).resolves.toEqual({
        receiptRef: ref, registered: true, registeredAt: row.createdAt.toISOString(),
      });
    }
    expect(await count()).toBe(before);
  });

  it("answers missing, cross-person, cross-workspace and near matches alike", async () => {
    const scoped = {
      workspaceId: first.workspaceId, userId: first.actor.userId, actor: "Fixture",
      actorType: ActorType.USER, actionType: exportAction, targetType: "Workspace", targetId: first.workspaceId,
      summary: "Synthetic audit", payload: { hidden: "synthetic-audit-payload" },
    };
    const wrong = await Promise.all([
      writeAuditLog({ ...scoped, actionType: "OTHER_ACTION" }),
      writeAuditLog({ ...scoped, actionType: exportAction.toLowerCase() }),
      writeAuditLog({ ...scoped, actorType: ActorType.SYSTEM }),
      writeAuditLog({ ...scoped, targetType: "Other" }),
      writeAuditLog({ ...scoped, targetType: "workspace" }),
      writeAuditLog({ ...scoped, targetId: other.workspaceId }),
    ]);
    for (const ref of ["made-up-reference", ownRef.toUpperCase(), peerRef, otherRef, ...wrong.map(row => row.id)]) {
      const response = await receipt(tokens.first, `receiptRef=${ref}`);
      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toEqual({ error: { code: "receipt_not_found" } });
    }
  });

  it("audits each successful read before answering, with fixed fields no receipt lookup can return", async () => {
    const readAudits = async (connectionId: string) => (await db.auditLog.findMany({
      where: { workspaceId: first.workspaceId, actionType: "BUSINESS_ACTION_READ_SUCCEEDED", targetId: connectionId },
      select: { id: true, userId: true, actorType: true, targetType: true, summary: true, payload: true,
        sourcePage: true, relatedObjectType: true, relatedObjectId: true },
    })).map(({ payload, ...row }) => ({ ...row, payload: JSON.parse(payload ?? "null") as unknown }));
    const row = (userId: string, route: string, capability: string) => ({
      userId, actorType: "USER", targetType: "MemberAgentConnection", summary: "业务操作终端读取",
      payload: { route, capability }, sourcePage: null, relatedObjectType: null, relatedObjectId: null,
    });
    const added = async (connectionId: string, before: { id: string }[]) => (await readAudits(connectionId))
      .filter(({ id }) => !before.some(seen => seen.id === id));
    const guideMember = (await db.memberAgentConnection.findUniqueOrThrow({
      where: { id: connections.guide }, select: { userId: true },
    })).userId;

    const guideBefore = await readAudits(connections.guide);
    const read = await guide(tokens.guide);
    expect([read.status, read.headers.get("cache-control"), await read.json()])
      .toEqual([200, "no-store", { settingsPath: "/settings?tab=permissions" }]);
    expect((await added(connections.guide, guideBefore)).map(({ id: _id, ...rest }) => rest))
      .toEqual([row(guideMember, routeKeys[0]!, guideScope)]);

    const adminBefore = await readAudits(connections.admin);
    const exportsBefore = await db.auditLog.count({ where: { workspaceId: first.workspaceId, actionType: exportAction } });
    const found = await receipt(tokens.admin, `receiptRef=${adminRef}`);
    expect(found.status).toBe(200);
    expect((await found.json()).receiptRef).toBe(adminRef);
    const [readRow] = await added(connections.admin, adminBefore);
    expect(readRow && { ...readRow, id: undefined }).toEqual({ ...row(admin.actor.userId, routeKeys[1]!, receiptScope), id: undefined });
    expect(JSON.stringify(readRow)).not.toContain(adminRef);
    // A read audit row is no export receipt, and a missing or malformed reference records no read.
    for (const query of [`receiptRef=${readRow!.id}`, "receiptRef=made-up-reference"]) {
      const missing = await receipt(tokens.admin, query);
      expect([missing.status, await missing.json()]).toEqual([404, { error: { code: "receipt_not_found" } }]);
    }
    expect((await receipt(tokens.admin, "receiptRef=")).status).toBe(400);
    expect(await added(connections.admin, adminBefore)).toEqual([readRow]);
    expect(await db.auditLog.count({ where: { workspaceId: first.workspaceId, actionType: exportAction } })).toBe(exportsBefore);

    // Without its audit row a read answers the closed 503 and carries no data.
    for (const call of [() => guide(tokens.guide), () => receipt(tokens.admin, `receiptRef=${adminRef}`)]) {
      vi.mocked(writeAuditLog).mockRejectedValueOnce(new Error("Fixture audit failure"));
      const unaudited = await call();
      expect([unaudited.status, unaudited.headers.get("cache-control"), await unaudited.text()])
        .toEqual([503, "no-store", JSON.stringify({ error: { code: "temporarily_unavailable" } })]);
    }
    expect(await added(connections.guide, guideBefore)).toHaveLength(1);
    expect(await added(connections.admin, adminBefore)).toEqual([readRow]);
  });

  it("requires the exact route scope, a current role and a terminal context", async () => {
    expect((await guide(null)).status).toBe(404);
    expect((await guide(tokens.first, { cookie: "fixture=1" })).status).toBe(403);
    expect((await guide(tokens.receipt)).status).toBe(403);
    expect((await receipt(tokens.guide, `receiptRef=${ownRef}`)).status).toBe(403);
    expect((await guide(tokens.member)).status).toBe(403);
    expect((await receipt(tokens.member, `receiptRef=${ownRef}`)).status).toBe(403);
    await db.membership.update({
      where: { id: first.membershipId }, data: { role: WorkspaceRole.MEMBER },
    });
    expect((await guide(tokens.first)).status).toBe(403);
    expect((await receipt(tokens.first, `receiptRef=${ownRef}`)).status).toBe(403);
    await db.membership.update({
      where: { id: first.membershipId }, data: { status: MembershipStatus.INACTIVE },
    });
    expect((await receipt(tokens.first, `receiptRef=${ownRef}`)).status).toBe(401);
    expect(vi.mocked(getCurrentWorkspaceSession)).toHaveBeenCalledTimes(4);
  });

  it("distinguishes an unlisted route and invalid input from a missing receipt", async () => {
    for (const query of ["", "receiptRef=", "receiptRef=a&receiptRef=b", "receiptRef=a&other=b"]) {
      const invalid = await receipt(tokens.receipt, query);
      expect(invalid.status).toBe(400);
      await expect(invalid.json()).resolves.toEqual({ error: { code: "invalid_input" } });
    }
    vi.stubEnv("HELM_BUSINESS_ACTION_ROUTES", routeKeys[0]);
    const response = await receipt(tokens.receipt, `receiptRef=${ownRef}`);
    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe("");
  });
});
