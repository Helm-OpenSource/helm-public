import { WorkspaceRole } from "@prisma/client";
import { startOfDay } from "date-fns";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The routes resolve the signed-in member through these; the test answers with
// the fixture member's own records, as a signed-in browser would get them.
vi.mock("@/lib/auth/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/session")>();
  return { ...actual, requireCurrentUser: vi.fn(), getCurrentWorkspace: vi.fn(), getCurrentWorkspaceSession: vi.fn() };
});

import { GET as captureResultsRoute } from "@/app/api/conversation-capture/[sessionId]/results/route";
import { GET as captureSessionRoute } from "@/app/api/conversation-capture/[sessionId]/route";
import { GET as llmLogsRoute } from "@/app/api/llm/logs/route";
import { getCurrentWorkspace, getCurrentWorkspaceSession, requireCurrentUser } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { getAnalyticsOverview } from "@/features/analytics/queries";
import { getDiagnosticsData } from "@/features/diagnostics/queries";
import { getApprovalTasksData } from "@/features/approvals/queries";
import { getMemoryData } from "@/features/memory/queries";

/**
 * Read routes answer with the people they mention by ID and name only, and so
 * does page data handed to client components: no other field of a user or a
 * contact record.
 *
 * Reuses the CAIO gateway's isolated-database job, as the auth code suite does,
 * and so its `helm_caio_gw_` database prefix.
 */
const databaseUrl = process.env.CAIO_ACCESS_GATEWAY_DATABASE_URL;
const mysql = databaseUrl ? describe.sequential : describe.skip;
const suffix = `${process.pid.toString(36)}-${Date.now().toString(36)}`;
// Values only a full record would carry. All synthetic.
const secrets = {
  passwordHash: `fixture-password-hash-${suffix}`,
  userEmail: `api-user-fields-${suffix}@example.test`,
  userPhone: `fixture-user-phone-${suffix}`,
  contactEmail: `api-user-fields-contact-${suffix}@example.test`,
  contactPhone: `fixture-contact-phone-${suffix}`,
  contactNotes: `fixture-contact-notes-${suffix}`,
};

mysql("people in read route answers", () => {
  let workspaceId: string;
  let userId: string;
  let contactId: string;
  let captureSessionId: string;

  beforeAll(async () => {
    const databaseName = new URL(databaseUrl!).pathname.replace(/^\/+/u, "");
    if (process.env.DATABASE_URL !== databaseUrl || !databaseName.startsWith("helm_caio_gw_")) {
      throw new Error("Use the isolated helm_caio_gw_ fixture database.");
    }
    const workspace = await db.workspace.create({ data: { name: `Fixture ${suffix}`, slug: `api-user-fields-${suffix}` } });
    workspaceId = workspace.id;
    const user = await db.user.create({ data: {
      name: "Fixture Member", email: secrets.userEmail, phone: secrets.userPhone, passwordHash: secrets.passwordHash,
    } });
    userId = user.id;
    // An admin reads every record these views list (see activity-record-access.mysql.test.ts).
    const membership = await db.membership.create({ data: { workspaceId, userId, role: WorkspaceRole.ADMIN, status: "ACTIVE" } });
    const contact = await db.contact.create({ data: {
      workspaceId, name: "Fixture Contact", email: secrets.contactEmail, phone: secrets.contactPhone, notes: secrets.contactNotes,
    } });
    contactId = contact.id;
    await db.lLMCallLog.create({ data: {
      workspaceId, userId, provider: "fixture", model: "fixture-model", taskType: "fixture_task", promptVersion: "v1",
    } });
    // Usage snapshots are dated by day; the analytics window ends at the start of today.
    await db.dailyUsageSnapshot.create({ data: { workspaceId, userId, date: startOfDay(new Date()), loginCount: 1 } });
    const meeting = await db.meeting.create({ data: {
      workspaceId, title: "Fixture meeting", startsAt: new Date(), endsAt: new Date(Date.now() + 3_600_000),
      contacts: { connect: { id: contactId } },
    } });
    const capture = await db.captureSession.create({ data: { workspaceId, userId, linkedMeetingId: meeting.id, title: "Fixture capture" } });
    captureSessionId = capture.id;
    await db.actionItem.create({ data: {
      workspaceId, actionType: "CREATE_TASK", title: "Fixture action", contactId,
      sourceType: "CAPTURE_SESSION", sourceId: captureSessionId,
    } });
    // Approval and memory pages name the member as approver, reviewer, owner and corrector,
    // and the contact on actions, commitments, blockers and memory entries.
    const commitment = await db.commitment.create({ data: {
      workspaceId, title: "Fixture commitment", commitmentText: "Fixture commitment text",
      sourceType: "MEETING", sourceId: meeting.id, ownerUserId: userId, relatedContactId: contactId,
    } });
    const blocker = await db.blocker.create({ data: {
      workspaceId, title: "Fixture blocker", blockerType: "fixture", blockerText: "Fixture blocker text",
      sourceType: "MEETING", sourceId: meeting.id, relatedContactId: contactId,
    } });
    const recommendation = await db.recommendationLog.create({ data: {
      workspaceId, objectType: "CONTACT", objectId: contactId, actionType: "CREATE_TASK", title: "Fixture recommendation",
      description: "Fixture", policyResult: "REQUIRES_APPROVAL", explanation: "Fixture",
      commitmentIds: JSON.stringify([commitment.id]), blockerIds: JSON.stringify([blocker.id]),
    } });
    const approvalAction = await db.actionItem.create({ data: {
      workspaceId, actionType: "CREATE_TASK", title: "Fixture approval action", ownerId: userId, contactId,
      recommendationLogId: recommendation.id,
    } });
    await db.memoryEntry.create({ data: {
      // The memory page's source filter leaves out entries without a source.
      workspaceId, entityType: "CONTACT", memoryType: "NOTE", title: "Fixture entry", content: "Fixture entry content", contactId,
      source: "fixture",
    } });
    await db.approvalTask.create({ data: { workspaceId, actionItemId: approvalAction.id, approverId: userId, reviewedById: userId } });
    const fact = await db.memoryFact.create({ data: {
      workspaceId, objectType: "CONTACT", objectId: contactId, factType: "RELATIONSHIP", title: "Fixture fact",
      content: "Fixture fact content", sourceType: "MEETING", sourceId: meeting.id,
    } });
    await db.memoryCorrection.create({ data: { workspaceId, memoryFactId: fact.id, correctionType: "CONFIRM", correctedByUserId: userId } });
    vi.mocked(requireCurrentUser).mockResolvedValue(
      await db.user.findUniqueOrThrow({ where: { id: userId }, include: { memberships: { include: { workspace: true } } } }),
    );
    vi.mocked(getCurrentWorkspace).mockResolvedValue(
      await db.workspace.findUniqueOrThrow({ where: { id: membership.workspaceId }, include: { billingAccount: true, trialState: true, workerEntitlements: true } }),
    );
    const seated = await db.membership.findUniqueOrThrow({
      where: { id: membership.id },
      include: { user: { omit: { passwordHash: true } }, workspace: { include: { billingAccount: true, trialState: true, workerEntitlements: true } } },
    });
    vi.mocked(getCurrentWorkspaceSession).mockResolvedValue(
      { authSessionId: "fixture", user: seated.user, membership: seated, workspace: seated.workspace, accessState: "ACTIVE" } as never,
    );
  });
  afterAll(async () => {
    await db.$disconnect();
  });

  function expectOnlyIdAndName(text: string) {
    for (const [field, value] of Object.entries(secrets)) expect.soft(text, field).not.toContain(value);
  }

  it("lists LLM calls with the calling member's ID and name only", async () => {
    const response = await llmLogsRoute(new Request("https://site.example.test/api/llm/logs"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.recentLogs).toHaveLength(1);
    expect.soft(body.data.recentLogs[0].user).toEqual({ id: userId, name: "Fixture Member" });
    expectOnlyIdAndName(JSON.stringify(body));
  });

  it("hands the analytics and diagnostics pages the members they show, without their secrets", async () => {
    const analytics = await getAnalyticsOverview(workspaceId, WorkspaceRole.ADMIN);
    expect.soft(analytics.llmOverview.recentLogs?.map((log) => log.user)).toEqual([{ id: userId, name: "Fixture Member" }]);
    // The usage list shows the member's email; nothing more of the record.
    expect.soft(analytics.userUsage.map((usage) => usage.user)).toEqual([{ id: userId, name: "Fixture Member", email: secrets.userEmail }]);
    const { userEmail: _shown, ...hidden } = secrets;
    for (const [field, value] of Object.entries(hidden)) expect.soft(JSON.stringify(analytics), field).not.toContain(value);
    const diagnostics = await getDiagnosticsData(workspaceId);
    expect.soft(diagnostics.llmOverview.recentLogs).toBeNull();
    expectOnlyIdAndName(JSON.stringify(diagnostics));
  });

  it("hands the approval and memory pages people by ID and name only", async () => {
    const member = { id: userId, name: "Fixture Member" };
    const contact = { id: contactId, name: "Fixture Contact" };
    const tasks = await getApprovalTasksData(workspaceId);
    expect(tasks).toHaveLength(1);
    expect.soft(tasks[0].approver).toEqual(member);
    expect.soft(tasks[0].reviewedBy).toEqual(member);
    expect.soft(tasks[0].actionItem.owner).toEqual(member);
    expect.soft(tasks[0].actionItem.contact).toEqual(contact);
    expect.soft(tasks[0].recommendationCommitments.map((item) => [item.ownerUser, item.relatedContact])).toEqual([[member, contact]]);
    expect.soft(tasks[0].recommendationBlockers.map((item) => item.relatedContact)).toEqual([contact]);
    expectOnlyIdAndName(JSON.stringify(tasks));
    const memory = await getMemoryData(workspaceId);
    expect.soft(memory.commitments.map((item) => [item.ownerUser, item.relatedContact])).toEqual([[member, contact]]);
    expect.soft(memory.blockers.map((item) => item.relatedContact)).toEqual([contact]);
    expect.soft(memory.memoryEntries.map((item) => item.contact)).toEqual([contact]);
    expect.soft(memory.corrections.map((item) => item.correctedByUser)).toEqual([member]);
    expectOnlyIdAndName(JSON.stringify(memory));
  });

  it.each([
    ["a capture session", captureSessionRoute, (body: { data: unknown }) => body.data],
    ["a capture session's results", captureResultsRoute, (body: { data: { session: unknown } }) => body.data.session],
  ] as const)("shows %s with people by ID and name only", async (_name, route, sessionOf) => {
    const response = await route(new Request(`https://site.example.test/api/conversation-capture/${captureSessionId}`), {
      params: Promise.resolve({ sessionId: captureSessionId }),
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    const session = sessionOf(body) as {
      user: unknown; linkedMeeting: { contacts: unknown[] }; actions: Array<{ contact: unknown }>;
    };
    expect.soft(session.user).toEqual({ id: userId, name: "Fixture Member" });
    expect.soft(session.linkedMeeting.contacts).toEqual([{ id: contactId, name: "Fixture Contact" }]);
    expect.soft(session.actions.map((action) => action.contact)).toEqual([{ id: contactId, name: "Fixture Contact" }]);
    expectOnlyIdAndName(JSON.stringify(body));
  });
});
