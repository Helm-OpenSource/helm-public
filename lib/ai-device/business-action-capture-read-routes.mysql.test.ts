import { WorkspaceRole } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Call counters around the real session function and the real read service.
vi.mock("@/lib/auth/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/session")>();
  return { ...actual, getCurrentWorkspaceSession: vi.fn(actual.getCurrentWorkspaceSession) };
});
vi.mock("@/lib/conversation-capture/capture-session.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/conversation-capture/capture-session.service")>();
  return {
    ...actual,
    getCaptureSessionDetails: vi.fn(actual.getCaptureSessionDetails),
    getTerminalCaptureDetails: vi.fn(actual.getTerminalCaptureDetails),
    getTerminalCaptureResults: vi.fn(actual.getTerminalCaptureResults),
  };
});

vi.mock("@/lib/audit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/audit")>();
  return { ...actual, writeAuditLog: vi.fn(actual.writeAuditLog) };
});

import { GET as captureResultsRoute } from "@/app/api/conversation-capture/[sessionId]/results/route";
import { GET as captureSessionRoute } from "@/app/api/conversation-capture/[sessionId]/route";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import { getCaptureSessionDetails, getTerminalCaptureDetails, getTerminalCaptureResults } from "@/lib/conversation-capture/capture-session.service";
import { writeAuditLog } from "@/lib/audit";
import { db } from "@/lib/db";
import { describeOperatorReadRoutes } from "./business-action-read-routes.mysql-test-harness";
import {
  addBusinessMember,
  businessRequest,
  claimBusinessAccessToken,
  createBusinessWorkspace,
  databaseNow,
  enableBusinessActionChannel,
} from "./business-action.mysql-test-fixtures";

type Seeded = { captureSessionId: string };
type CaptureSession = Record<string, unknown>;
const terminalDetails = (session: CaptureSession) => ({
  success: true,
  data: {
    id: session.id, status: session.status, startedAt: session.startedAt, endedAt: session.endedAt,
    durationSeconds: session.durationSeconds, createdAt: session.createdAt, updatedAt: session.updatedAt,
  },
});
const terminalResults = (session: CaptureSession) => ({
  success: true,
  data: {
    transcriptStatus: session.transcriptStatus, processingStatus: session.processingStatus,
    counts: { transcriptSegments: 2, insights: 1, actions: 1, approvals: 1 },
  },
});
const withheld = (marker: string) => [
  `Capture ${marker}`, `Said first ${marker}`, `Full text ${marker}`, `Insight content ${marker}`, `Contact ${marker}`,
  `Meeting ${marker}`, `Action ${marker}`,
];
const missing = { captureSessionId: "missing-capture-session" };

describeOperatorReadRoutes<Seeded>("operator terminal on the capture session read route", {
  website: { getCurrentWorkspaceSession: vi.mocked(getCurrentWorkspaceSession) },
  // The seeded sessions have no initiator, so only an admin reads them (canReadWorkspaceActivityRecords).
  readerRole: WorkspaceRole.ADMIN,
  async seed(workspaceId, marker) {
    const contact = await db.contact.create({ data: { workspaceId, name: `Contact ${marker}`, phone: `phone-${marker}` } });
    const meeting = await db.meeting.create({ data: {
      workspaceId, title: `Meeting ${marker}`, startsAt: new Date(), endsAt: new Date(Date.now() + 3_600_000),
      contacts: { connect: { id: contact.id } },
    } });
    const capture = await db.captureSession.create({ data: {
      workspaceId, linkedMeetingId: meeting.id, title: `Capture ${marker}`,
      status: marker === "alpha" ? "COMPLETED" : "FAILED",
      processingStatus: marker === "alpha" ? "COMPLETED" : "FAILED",
    } });
    const segments = [
      { speaker: "A", startedAt: 0, endedAt: 1, text: `Said first ${marker}` },
      { speaker: "B", startedAt: 1, endedAt: 2, text: `Said second ${marker}` },
    ];
    await db.conversationTranscript.create({ data: {
      workspaceId, captureSessionId: capture.id, fullText: `Full text ${marker}`, segments: JSON.stringify(segments),
    } });
    await db.conversationInsight.create({ data: {
      workspaceId, captureSessionId: capture.id, insightType: "FACT", title: `Insight ${marker}`, content: `Insight content ${marker}`,
    } });
    const action = await db.actionItem.create({ data: {
      workspaceId, actionType: "CREATE_TASK", title: `Action ${marker}`, sourceType: "CAPTURE_SESSION", sourceId: capture.id,
    } });
    await db.approvalTask.create({ data: { workspaceId, actionItemId: action.id } });
    return { captureSessionId: capture.id };
  },
  routes: [
    { key: "conversation-capture/[sessionId]:GET", capability: "platform.conversation-capture.get",
      path: ({ captureSessionId }) => `/api/conversation-capture/${captureSessionId}`,
      get: (request, { captureSessionId }) => captureSessionRoute(request, { params: Promise.resolve({ sessionId: captureSessionId }) }),
      reached: vi.mocked(getCaptureSessionDetails),
      terminalReached: vi.mocked(getTerminalCaptureDetails),
      shows: (marker) => `"status":"${marker === "alpha" ? "COMPLETED" : "FAILED"}"`,
      terminal: (website) => terminalDetails((website as { data: CaptureSession }).data),
      withheld, missing },
    { key: "conversation-capture/[sessionId]/results:GET", capability: "platform.conversation-capture.get",
      path: ({ captureSessionId }) => `/api/conversation-capture/${captureSessionId}/results`,
      get: (request, { captureSessionId }) => captureResultsRoute(request, { params: Promise.resolve({ sessionId: captureSessionId }) }),
      reached: vi.mocked(getCaptureSessionDetails),
      terminalReached: vi.mocked(getTerminalCaptureResults),
      shows: (marker) => `"processingStatus":"${marker === "alpha" ? "COMPLETED" : "FAILED"}"`,
      terminal: (website) => terminalResults((website as { data: { session: CaptureSession } }).data.session),
      withheld, missing },
  ],
});

// A member who is not an admin reads on the terminal only the capture sessions they
// started, as on the website (canReadWorkspaceActivityRecords). A colleague's session,
// or one nobody started, answers as missing: the closed set's bodiless 404, no audit row.
const ownReaderDatabaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
(ownReaderDatabaseUrl ? describe.sequential : describe.skip).each([WorkspaceRole.OPERATOR, WorkspaceRole.BILLING_ADMIN])("terminal on the capture session read route as %s", (role) => {
  const suffix = `${role.toLowerCase()}-${process.pid.toString(36)}-${Date.now().toString(36)}`;
  const capability = "platform.conversation-capture.get";
  const routes = [
    { key: "conversation-capture/[sessionId]:GET", data: (id: string) => ({ id, status: "RECORDING", durationSeconds: null, endedAt: null,
      startedAt: expect.any(String), createdAt: expect.any(String), updatedAt: expect.any(String) }), path: (id: string) => `/api/conversation-capture/${id}`, get: captureSessionRoute },
    { key: "conversation-capture/[sessionId]/results:GET", data: () => ({
      transcriptStatus: "PENDING", processingStatus: "PENDING", counts: { transcriptSegments: 0, insights: 0, actions: 0, approvals: 0 },
    }), path: (id: string) => `/api/conversation-capture/${id}/results`, get: captureResultsRoute },
  ];
  let workspaceId: string;
  let token: string;
  let connectionId: string;
  let readerId: string;
  const sessions = {} as Record<"own" | "colleague" | "unowned", string>;

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== ownReaderDatabaseUrl) throw new Error("Use the isolated fixture database.");
    enableBusinessActionChannel(routes.map((route) => route.key));
    const now = await databaseNow();
    workspaceId = await createBusinessWorkspace(`business-capture-own-${suffix}`, [capability]);
    const email = (label: string) => `business-capture-${label}-${suffix}@example.test`;
    const reader = await addBusinessMember(workspaceId, email("reader"), role, now);
    const approver = await addBusinessMember(workspaceId, email("approver"), WorkspaceRole.ADMIN, now);
    const colleague = await addBusinessMember(workspaceId, email("colleague"), WorkspaceRole.OPERATOR, now);
    const create = async (userId: string | null, title: string) => (await db.captureSession.create({ data: { workspaceId, userId, title } })).id;
    sessions.own = await create(reader.actor.userId, `Own capture ${suffix}`);
    sessions.colleague = await create(colleague.actor.userId, `Colleague capture ${suffix}`);
    sessions.unowned = await create(null, `Unowned capture ${suffix}`);
    const claimed = await claimBusinessAccessToken(reader, approver, [capability], now);
    token = claimed.accessToken;
    connectionId = claimed.connectionId;
    readerId = reader.actor.userId;
  });
  afterAll(() => {
    vi.unstubAllEnvs();
  });

  it.each(routes)("$key: an audited projection of an own session, and a bodiless 404 with no audit row for any other", async (route) => {
    const call = (id: string) => route.get(
      businessRequest(`https://site.example.test${route.path(id)}`, token), { params: Promise.resolve({ sessionId: id }) },
    );
    const readAudits = () => db.auditLog.findMany({
      where: { workspaceId, targetId: connectionId, actionType: "BUSINESS_ACTION_READ_SUCCEEDED" },
      select: { userId: true, payload: true },
    });
    const before = (await readAudits()).length;
    const own = await call(sessions.own);
    expect([own.status, own.headers.get("cache-control"), await own.json()])
      .toEqual([200, "no-store", { success: true, data: route.data(sessions.own) }]);
    const audits = await readAudits();
    expect(audits).toHaveLength(before + 1);
    expect(audits.map(({ userId, payload }) => ({ userId, payload: JSON.parse(payload ?? "null") })))
      .toContainEqual({ userId: readerId, payload: { route: route.key, capability } });

    vi.mocked(writeAuditLog).mockRejectedValueOnce(new Error(`Capture audit fixture ${suffix}`));
    const auditFailed = await call(sessions.own);
    expect([auditFailed.status, auditFailed.headers.get("cache-control"), await auditFailed.json()])
      .toEqual([503, "no-store", { error: { code: "temporarily_unavailable" } }]);
    expect(await readAudits()).toHaveLength(before + 1);
    for (const other of [sessions.colleague, sessions.unowned]) {
      const audits = await db.auditLog.count({ where: { workspaceId } });
      const answer = await call(other);
      expect([answer.status, answer.headers.get("cache-control"), await answer.text()]).toEqual([404, "no-store", ""]);
      expect(await db.auditLog.count({ where: { workspaceId } })).toBe(audits);
    }
  });
});
