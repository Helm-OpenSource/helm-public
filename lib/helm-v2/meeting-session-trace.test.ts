import { describe, expect, it } from "vitest";
import { parseMeetingTraceQuery, summarizeMeetingTrace } from "./meeting-session-trace";

const scope = { workspaceId: "workspace-demo", memberId: "member-demo", connectionId: "connection-demo" };
const input = { meetingId: "meeting-demo", sessionId: "session-demo", pageSize: 1 };
const at = "2026-12-12T10:00:00.000Z";
const entries = [
  { stage: "meeting_ingest", at, objective: "private fixture", connectorId: "private source" },
  { stage: "review_confirmed", at, reviewState: "draft", payload: "private fixture" },
];
const session = { status: "AWAITING_REVIEW" as const, replay: JSON.stringify(entries) };

describe("meeting session trace", () => {
  it("validates the meeting and session refs and closes the optional page parameters", () => {
    const request = (values: string) => parseMeetingTraceQuery(new URLSearchParams(values));
    const base = "meetingId=meeting-demo&sessionId=session-demo";
    expect(request(base + "&pageSize=1")).toEqual(input);
    for (const query of ["meetingId=meeting-demo", base + "&meetingId=other", base + "&pageSize=21",
      base + "&cursor=1", base + "&workspaceId=demo", "meetingId=%2F&sessionId=session-demo"]) {
      expect(request(query)).toBeNull();
    }
  });

  it("paginates same-time events in recorded order and distinguishes draft review from session state", () => {
    const first = summarizeMeetingTrace(scope, input, session);
    expect(first.state).toBe("ready");
    if (first.state !== "ready") throw Error("Expected trace summary");
    expect(first.data).toEqual({
      events: [{ eventType: "meeting_ingest", at }],
      sessionStatus: "AWAITING_REVIEW", eventCount: 2, nextCursor: expect.stringMatching(/^[0-9a-f]{64}\.1$/),
    });
    expect(summarizeMeetingTrace(scope, { ...input, cursor: first.data.nextCursor! }, session)).toEqual({
      state: "ready",
      data: { events: [{ eventType: "review_recorded", at }], sessionStatus: "AWAITING_REVIEW", eventCount: 2, nextCursor: null },
    });
  });

  it("binds a cursor to the projected version, connection, and target without emitting omitted values", () => {
    const first = summarizeMeetingTrace(scope, input, session);
    if (first.state !== "ready") throw Error("Expected trace summary");
    const next = { ...input, cursor: first.data.nextCursor! };
    expect(summarizeMeetingTrace(scope, next, { ...session, status: "BLOCKED" })).toEqual({ state: "cursor_changed" });
    expect(summarizeMeetingTrace({ ...scope, connectionId: "other" }, next, session)).toEqual({ state: "cursor_changed" });
    expect(summarizeMeetingTrace(scope, { ...next, meetingId: "other" }, session)).toEqual({ state: "cursor_changed" });
    expect(summarizeMeetingTrace(scope, next, { ...session, replay: session.replay.replaceAll("private fixture", "new private fixture") }).state)
      .toBe("ready");
  });

  it("represents a recorded empty trace and rejects missing, malformed or unknown log entries", () => {
    expect(summarizeMeetingTrace(scope, input, { ...session, replay: "[]" })).toEqual({
      state: "ready", data: { events: [], sessionStatus: "AWAITING_REVIEW", eventCount: 0, nextCursor: null },
    });
    for (const replay of [null, "broken", "{}", JSON.stringify([{ stage: "private fixture", at }]),
      JSON.stringify([{ stage: "review_confirmed", at: "2026-02-31T10:00:00.000Z" }])]) {
      expect(summarizeMeetingTrace(scope, input, { ...session, replay })).toEqual({ state: "unavailable" });
    }
  });
});
