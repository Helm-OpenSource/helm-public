import { vi } from "vitest";

// Call counters around the real session functions and the real read service.
vi.mock("@/lib/auth/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/session")>();
  return { ...actual, requireCurrentUser: vi.fn(actual.requireCurrentUser), getCurrentWorkspace: vi.fn(actual.getCurrentWorkspace) };
});
vi.mock("@/lib/conversation-capture/capture-session.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/conversation-capture/capture-session.service")>();
  return { ...actual, getCaptureSessionDetails: vi.fn(actual.getCaptureSessionDetails) };
});

import { GET as captureSessionRoute } from "@/app/api/conversation-capture/[sessionId]/route";
import { getCurrentWorkspace, requireCurrentUser } from "@/lib/auth/session";
import { getCaptureSessionDetails } from "@/lib/conversation-capture/capture-session.service";
import { db } from "@/lib/db";
import { describeOperatorReadRoutes } from "./business-action-read-routes.mysql-test-harness";

type Seeded = { captureSessionId: string };
type CaptureSessionAnswer = {
  data: Record<string, unknown> & { transcript: { segments: unknown[] }; insights: unknown[]; actions: unknown[]; approvals: unknown[] };
};

describeOperatorReadRoutes<Seeded>("operator terminal on the capture session read route", {
  website: { requireCurrentUser: vi.mocked(requireCurrentUser), getCurrentWorkspace: vi.mocked(getCurrentWorkspace) },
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
      // The terminal gets the session's title, states, times and counts: no transcript, people or linked records.
      terminal: (website) => {
        const { data } = website as CaptureSessionAnswer;
        return {
          success: true, message: "ok",
          data: {
            id: data.id, title: data.title, status: data.status, sourceType: data.sourceType,
            transcriptStatus: data.transcriptStatus, processingStatus: data.processingStatus,
            startedAt: data.startedAt, endedAt: data.endedAt, durationSeconds: data.durationSeconds,
            createdAt: data.createdAt, updatedAt: data.updatedAt,
            counts: { transcriptSegments: 2, insights: 1, actions: 1, approvals: 0 },
          },
        };
      },
      withheld: (marker) => [
        `Said first ${marker}`, `Full text ${marker}`, `Insight content ${marker}`, `Contact ${marker}`, `Meeting ${marker}`, `Action ${marker}`,
      ] },
  ],
});
