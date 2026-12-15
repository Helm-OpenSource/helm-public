import { WorkspaceRole } from "@prisma/client";
import { startOfDay } from "date-fns";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Routes and pages resolve the signed-in member through these; the test answers
// with the records of whichever fixture member is "signed in".
vi.mock("@/lib/auth/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/session")>();
  return {
    ...actual,
    requireCurrentUser: vi.fn(),
    getCurrentWorkspace: vi.fn(),
    getCurrentMembership: vi.fn(),
    getCurrentWorkspaceSession: vi.fn(),
  };
});

import { GET as captureResultsRoute } from "@/app/api/conversation-capture/[sessionId]/results/route";
import { GET as captureSessionRoute } from "@/app/api/conversation-capture/[sessionId]/route";
import { GET as llmLogsRoute } from "@/app/api/llm/logs/route";
import { getAnalyticsOverview } from "@/features/analytics/queries";
import { getDiagnosticsData } from "@/features/diagnostics/queries";
import { getCurrentMembership, getCurrentWorkspace, getCurrentWorkspaceSession, requireCurrentUser } from "@/lib/auth/session";
import { getCaptureSessionDetails, getRecentCaptureSessions } from "@/lib/conversation-capture/capture-session.service";
import { db } from "@/lib/db";

/**
 * Owners and workspace admins see all capture records and model call logs.
 * Other members see only the capture sessions they started.
 *
 * Shares the gateway job's isolated database, like api-user-fields.mysql.test.ts.
 */
const databaseUrl = process.env.CAIO_ACCESS_GATEWAY_DATABASE_URL;
const mysql = databaseUrl ? describe.sequential : describe.skip;
const suffix = `${process.pid.toString(36)}-${Date.now().toString(36)}`;
const ADMIN_ROLES: WorkspaceRole[] = [WorkspaceRole.OWNER, WorkspaceRole.ADMIN];
const ROLES = Object.values(WorkspaceRole);
// All synthetic.
const logInput = `fixture-call-input-${suffix}`;
const memberEmail = (role: string) => `activity-${role.toLowerCase()}-${suffix}@example.test`;

mysql("who reads call logs and capture sessions", () => {
  let workspaceId: string;
  const people = new Map<WorkspaceRole, { userId: string; membershipId: string }>();
  let ownSessionId: string;
  let billingSessionId: string;
  let unattributedSessionId: string;
  let signedIn: WorkspaceRole;

  beforeAll(async () => {
    const databaseName = new URL(databaseUrl!).pathname.replace(/^\/+/u, "");
    if (process.env.DATABASE_URL !== databaseUrl || !databaseName.startsWith("helm_caio_gw_")) {
      throw new Error("Use the isolated helm_caio_gw_ fixture database.");
    }
    workspaceId = (await db.workspace.create({ data: { name: `Fixture ${suffix}`, slug: `activity-${suffix}` } })).id;
    for (const role of ROLES) {
      const user = await db.user.create({ data: { name: `Fixture ${role}`, email: memberEmail(role) } });
      const membership = await db.membership.create({ data: { workspaceId, userId: user.id, role, status: "ACTIVE" } });
      people.set(role, { userId: user.id, membershipId: membership.id });
    }
    const member = people.get(WorkspaceRole.MEMBER)!;
    await db.lLMCallLog.create({ data: {
      workspaceId, userId: member.userId, provider: "fixture", model: "fixture-model", taskType: "fixture_task",
      promptVersion: "v1", inputSummary: logInput,
    } });
    // Usage snapshots are dated by day; the analytics window ends at the start of today.
    await db.dailyUsageSnapshot.create({ data: { workspaceId, userId: member.userId, date: startOfDay(new Date()), loginCount: 1 } });
    ownSessionId = (await db.captureSession.create({ data: { workspaceId, userId: member.userId, title: "Member capture" } })).id;
    billingSessionId = (await db.captureSession.create({ data: { workspaceId, userId: people.get(WorkspaceRole.BILLING_ADMIN)!.userId, title: "Billing capture" } })).id;
    unattributedSessionId = (await db.captureSession.create({ data: { workspaceId, title: "Unattributed capture" } })).id;

    const session = async () => {
      const person = people.get(signedIn)!;
      const membership = await db.membership.findUniqueOrThrow({
        where: { id: person.membershipId },
        include: { user: { omit: { passwordHash: true } }, workspace: { include: { billingAccount: true, trialState: true, workerEntitlements: true } } },
      });
      return { authSessionId: "fixture", user: membership.user, membership, workspace: membership.workspace, accessState: "ACTIVE" };
    };
    vi.mocked(getCurrentWorkspaceSession).mockImplementation(session as never);
    vi.mocked(getCurrentMembership).mockImplementation(async () => (await session()).membership as never);
    vi.mocked(getCurrentWorkspace).mockImplementation(async () => (await session()).workspace as never);
    vi.mocked(requireCurrentUser).mockImplementation(async () => (await session()).user as never);
  });
  afterAll(async () => {
    await db.$disconnect();
  });

  const viewer = (role: WorkspaceRole) => ({ userId: people.get(role)!.userId, role });

  it.each(ROLES)("lists model call logs only for admins (%s)", async (role) => {
    signedIn = role;
    const response = await llmLogsRoute(new Request("https://site.example.test/api/llm/logs"));
    const text = await response.text();
    if (ADMIN_ROLES.includes(role)) {
      expect(response.status).toBe(200);
      expect(JSON.parse(text).data.recentLogs).toHaveLength(1);
    } else {
      expect(response.status).toBe(403);
      expect(text).not.toContain(logInput);
    }
  });

  it.each(ROLES)("limits analytics member emails and recent model calls by their separate permissions (%s)", async (role) => {
    const analytics = await getAnalyticsOverview(workspaceId, role);
    const member = people.get(WorkspaceRole.MEMBER)!;
    const text = JSON.stringify(analytics);
    const showMemberEmail = ADMIN_ROLES.includes(role) || role === WorkspaceRole.BILLING_ADMIN;
    expect.soft(analytics.userUsage.map((usage) => usage.user.email)).toEqual([showMemberEmail ? memberEmail(WorkspaceRole.MEMBER) : null]);
    if (ADMIN_ROLES.includes(role)) {
      expect.soft(analytics.llmOverview.recentLogs?.map((log) => log.user)).toEqual([{ id: member.userId, name: "Fixture MEMBER" }]);
    } else {
      expect.soft(analytics.llmOverview.recentLogs).toBeNull();
      expect.soft(text).not.toContain(logInput);
    }
    expect.soft(analytics.llmOverview.totalCalls).toBe(1);
  });

  it("keeps recent calls off the diagnostics page, which shows totals only", async () => {
    const diagnostics = await getDiagnosticsData(workspaceId);
    expect.soft(diagnostics.llmOverview.totalCalls).toBe(1);
    expect.soft(diagnostics.llmOverview.recentLogs).toBeNull();
    expect.soft(JSON.stringify(diagnostics)).not.toContain(logInput);
  });

  it.each(ROLES)("lets %s read the capture sessions its role allows", async (role) => {
    signedIn = role;
    const admin = ADMIN_ROLES.includes(role);
    const visible = admin ? [ownSessionId, billingSessionId, unattributedSessionId]
      : role === WorkspaceRole.MEMBER ? [ownSessionId] : role === WorkspaceRole.BILLING_ADMIN ? [billingSessionId] : [];
    expect.soft((await getRecentCaptureSessions(workspaceId, viewer(role))).map((s) => s.id).sort()).toEqual([...visible].sort());
    for (const sessionId of [ownSessionId, billingSessionId, unattributedSessionId]) {
      const allowed = visible.includes(sessionId);
      expect.soft((await getCaptureSessionDetails(workspaceId, sessionId, viewer(role)))?.id ?? null).toBe(allowed ? sessionId : null);
      for (const route of [captureSessionRoute, captureResultsRoute]) {
        const response = await route(new Request(`https://site.example.test/api/conversation-capture/${sessionId}`), {
          params: Promise.resolve({ sessionId }),
        });
        expect.soft(response.status, `${role} ${sessionId}`).toBe(allowed ? 200 : 404);
        if (!allowed) expect.soft(await response.text()).not.toMatch(/Member capture|Billing capture|Unattributed capture/u);
      }
    }
  });
});
