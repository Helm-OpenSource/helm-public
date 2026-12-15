import "server-only";

import { createHash } from "node:crypto";
import { RuntimeSessionStatus, type Prisma } from "@prisma/client";
import { z } from "zod";

const reference = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
const cursorPattern = /^([0-9a-f]{64})\.([1-9][0-9]{0,4})$/;
const traceQuery = z.strictObject({
  meetingId: reference,
  sessionId: reference,
  cursor: z.string().regex(cursorPattern).optional(),
  pageSize: z.string().regex(/^(?:[1-9]|1[0-9]|20)$/).transform(Number).optional(),
});

export function parseMeetingTraceQuery(params: URLSearchParams) {
  const fields = Object.fromEntries(params);
  if (Object.keys(fields).length !== params.size) return null;
  const parsed = traceQuery.safeParse(fields);
  return parsed.success ? parsed.data : null;
}

// The replay log's review stage includes saved drafts. The session status
// carries the current outcome, so the projection names the event as recorded.
const meetingTraceEventTypes = {
  meeting_ingest: "meeting_ingest",
  review_confirmed: "review_recorded",
  review_rejected: "review_rejected",
} as const;
type MeetingStage = keyof typeof meetingTraceEventTypes;
const traceEvent = z.object({
  stage: z.custom<MeetingStage>((value) => typeof value === "string" && Object.hasOwn(meetingTraceEventTypes, value)),
  at: z.iso.datetime({ precision: 3 }).refine((value) => {
    const at = Date.parse(value);
    return Number.isFinite(at) && new Date(at).toISOString() === value;
  }),
});
const traceEntries = z.array(traceEvent);
const traceByteLimit = 64 * 1024;

type TraceQuery = NonNullable<ReturnType<typeof parseMeetingTraceQuery>>;
type Scope = { workspaceId: string; memberId: string; connectionId: string };
type SessionRow = { status: RuntimeSessionStatus; replay: string | null };

export function summarizeMeetingTrace(scope: Scope, input: TraceQuery, session: SessionRow) {
  if (!session.replay || !Object.hasOwn(RuntimeSessionStatus, session.status)) return { state: "unavailable" } as const;
  let source: unknown;
  try {
    source = JSON.parse(session.replay);
  } catch {
    return { state: "unavailable" } as const;
  }
  const parsed = traceEntries.safeParse(source);
  if (!parsed.success) return { state: "unavailable" } as const;

  const items = parsed.data.map(({ stage, at }) => ({ eventType: meetingTraceEventTypes[stage], at }));
  const { meetingId, sessionId, pageSize = 20 } = input;
  // Only the read projection influences the cursor. Omitted contents never
  // enter the digest, and each page performs its own current authorization.
  const snapshot = createHash("sha256").update(JSON.stringify([
    scope.workspaceId, scope.memberId, scope.connectionId, meetingId, sessionId, session.status, items,
  ])).digest("hex");
  let index = 0;
  if (input.cursor) {
    const match = cursorPattern.exec(input.cursor);
    if (!match || match[1] !== snapshot || Number(match[2]) >= items.length) return { state: "cursor_changed" } as const;
    index = Number(match[2]);
  }
  const next = index + pageSize;
  return {
    state: "ready" as const,
    data: {
      events: items.slice(index, next), sessionStatus: session.status, eventCount: items.length,
      nextCursor: next < items.length ? `${snapshot}.${next}` : null,
    },
  };
}

export async function readMeetingSessionTrace(
  tx: Prisma.TransactionClient, scope: Scope, input: TraceQuery,
) {
  const [row] = await tx.$queryRaw<SessionRow[]>`
    SELECT r.status, CASE WHEN OCTET_LENGTH(r.replayableEventLog) <= ${traceByteLimit}
      THEN r.replayableEventLog END AS replay
    FROM RuntimeSession r JOIN Meeting m ON m.id = r.meetingId AND m.workspaceId = r.workspaceId
    WHERE r.id = ${input.sessionId} AND m.id = ${input.meetingId} AND r.workspaceId = ${scope.workspaceId}
    FOR SHARE`;
  return row ? summarizeMeetingTrace(scope, input, row) : { state: "not_found" } as const;
}
