import { WorkspaceRole } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Call counters around the real session function and the real read service.
vi.mock("@/lib/auth/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/session")>();
  return { ...actual, getCurrentWorkspaceSession: vi.fn(actual.getCurrentWorkspaceSession) };
});
vi.mock("@/lib/conversation-capture/capture-session.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/conversation-capture/capture-session.service")>();
  return { ...actual, getCaptureSessionDetails: vi.fn(actual.getCaptureSessionDetails) };
});

import { GET as captureResultsRoute } from "@/app/api/conversation-capture/[sessionId]/results/route";
import { GET as captureSessionRoute } from "@/app/api/conversation-capture/[sessionId]/route";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import { getCaptureSessionDetails } from "@/lib/conversation-capture/capture-session.service";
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
// The terminal gets the session's title, states, times and counts: no transcript, people or linked records.
// Both routes answer it with the same summary.
const summary = (session: CaptureSession, message: string) => ({
  success: true, message,
  data: {
    id: session.id, title: session.title, status: session.status, sourceType: session.sourceType,
    transcriptStatus: session.transcriptStatus, processingStatus: session.processingStatus,
    startedAt: session.startedAt, endedAt: session.endedAt, durationSeconds: session.durationSeconds,
    createdAt: session.createdAt, updatedAt: session.updatedAt,
    counts: { transcriptSegments: 2, insights: 1, actions: 1, approvals: 0 },
  },
});
const withheld = (marker: string) => [
  `Said first ${marker}`, `Full text ${marker}`, `Insight content ${marker}`, `Contact ${marker}`, `Meeting ${marker}`, `Action ${marker}`,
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
    const capture = await db.captureSession.create({ data: { workspaceId, linkedMeetingId: meeting.id, title: `Capture ${marker}` } });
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
    await db.actionItem.create({ data: {
      workspaceId, actionType: "CREATE_TASK", title: `Action ${marker}`, sourceType: "CAPTURE_SESSION", sourceId: capture.id,
    } });
    return { captureSessionId: capture.id };
  },
  routes: [
    { key: "conversation-capture/[sessionId]:GET", capability: "platform.conversation-capture.get",
      path: ({ captureSessionId }) => `/api/conversation-capture/${captureSessionId}`,
      get: (request, { captureSessionId }) => captureSessionRoute(request, { params: Promise.resolve({ sessionId: captureSessionId }) }),
      reached: vi.mocked(getCaptureSessionDetails),
      shows: (marker) => `Capture ${marker}`,
      terminal: (website) => summary((website as { data: CaptureSession }).data, "ok"),
      withheld, missing },
    { key: "conversation-capture/[sessionId]/results:GET", capability: "platform.conversation-capture.get",
      path: ({ captureSessionId }) => `/api/conversation-capture/${captureSessionId}/results`,
      get: (request, { captureSessionId }) => captureResultsRoute(request, { params: Promise.resolve({ sessionId: captureSessionId }) }),
      reached: vi.mocked(getCaptureSessionDetails),
      shows: (marker) => `Capture ${marker}`,
      terminal: (website) => summary((website as { data: { session: CaptureSession } }).data.session, "capture results"),
      withheld, missing },
  ],
});

// A member who is not an admin reads on the terminal only the capture sessions they
// started, as on the website (canReadWorkspaceActivityRecords). A colleague's session,
// or one nobody started, answers as missing: the closed set's bodiless 404, no audit row.
const ownReaderDatabaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
(ownReaderDatabaseUrl ? describe.sequential : describe.skip)("operator terminal on the capture session read route, read by a non-admin", () => {
  const suffix = `${process.pid.toString(36)}-${Date.now().toString(36)}`;
  const capability = "platform.conversation-capture.get";
  const routes = [
    { key: "conversation-capture/[sessionId]:GET", message: "ok", path: (id: string) => `/api/conversation-capture/${id}`, get: captureSessionRoute },
    { key: "conversation-capture/[sessionId]/results:GET", message: "capture results", path: (id: string) => `/api/conversation-capture/${id}/results`, get: captureResultsRoute },
  ];
  const summaryKeys = [
    "counts", "createdAt", "durationSeconds", "endedAt", "id", "processingStatus", "sourceType", "startedAt", "status", "title",
    "transcriptStatus", "updatedAt",
  ];
  let workspaceId: string;
  let token: string;
  const sessions = {} as Record<"own" | "colleague" | "unowned", string>;

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== ownReaderDatabaseUrl) throw new Error("Use the isolated fixture database.");
    enableBusinessActionChannel(routes.map((route) => route.key));
    const now = await databaseNow();
    workspaceId = await createBusinessWorkspace(`business-capture-own-${suffix}`, [capability]);
    const email = (label: string) => `business-capture-${label}-${suffix}@example.test`;
    const reader = await addBusinessMember(workspaceId, email("reader"), WorkspaceRole.OPERATOR, now);
    const approver = await addBusinessMember(workspaceId, email("approver"), WorkspaceRole.ADMIN, now);
    const colleague = await addBusinessMember(workspaceId, email("colleague"), WorkspaceRole.OPERATOR, now);
    const create = async (userId: string | null, title: string) => (await db.captureSession.create({ data: { workspaceId, userId, title } })).id;
    sessions.own = await create(reader.actor.userId, `Own capture ${suffix}`);
    sessions.colleague = await create(colleague.actor.userId, `Colleague capture ${suffix}`);
    sessions.unowned = await create(null, `Unowned capture ${suffix}`);
    token = (await claimBusinessAccessToken(reader, approver, [capability], now)).accessToken;
  });
  afterAll(() => {
    vi.unstubAllEnvs();
  });

  it.each(routes)("$key: the summary of a session the member started, a bodiless 404 and no audit row for any other", async (route) => {
    const call = (id: string) => route.get(
      businessRequest(`https://site.example.test${route.path(id)}`, token), { params: Promise.resolve({ sessionId: id }) },
    );
    const own = await call(sessions.own);
    expect(own.status).toBe(200);
    const body = await own.json() as { success: boolean; message: string; data: Record<string, unknown> };
    expect([body.success, body.message]).toEqual([true, route.message]);
    expect(Object.keys(body.data).sort()).toEqual(summaryKeys);
    expect(body.data).toMatchObject({ id: sessions.own, title: `Own capture ${suffix}` });
    for (const other of [sessions.colleague, sessions.unowned]) {
      const audits = await db.auditLog.count({ where: { workspaceId } });
      const answer = await call(other);
      expect([answer.status, answer.headers.get("cache-control"), await answer.text()]).toEqual([404, "no-store", ""]);
      expect(await db.auditLog.count({ where: { workspaceId } })).toBe(audits);
    }
  });
});
