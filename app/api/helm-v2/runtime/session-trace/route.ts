import { auditedBusinessActionRead, businessActionNotFound, refuseBusinessActionRole, resolveBusinessActionCaller } from "@/lib/ai-device/business-action-caller";
import { readBusinessActionConfig } from "@/lib/ai-device/business-action-contract";
import { canReviewWorkspaceRuntime } from "@/lib/auth/capture-runtime-governance";
import { db } from "@/lib/db";
import { parseMeetingTraceQuery, readMeetingSessionTrace } from "@/lib/helm-v2/meeting-session-trace";

function failure(status: number, code: string) {
  return Response.json({ error: { code } }, { status, headers: { "Cache-Control": "no-store" } });
}

export async function GET(request: Request) {
  if (!request.headers.has("authorization") || !readBusinessActionConfig()) return businessActionNotFound();
  try {
    return await db.$transaction(async (tx) => {
      const caller = await resolveBusinessActionCaller(request, "helm-v2/runtime/session-trace:GET", { client: tx });
      if (caller.kind === "browser") return businessActionNotFound();
      if (caller.kind === "refused") return caller.response;
      if (!canReviewWorkspaceRuntime(caller.membership.role)) return refuseBusinessActionRole(caller, tx);
      const input = parseMeetingTraceQuery(new URL(request.url).searchParams);
      if (!input) return failure(400, "invalid_input");
      const result = await readMeetingSessionTrace(tx, {
        workspaceId: caller.workspace.id, memberId: caller.membership.id, connectionId: caller.connectionId,
      }, input);
      if (result.state === "not_found") return failure(404, "trace_not_found");
      if (result.state === "cursor_changed") return failure(409, "trace_cursor_changed");
      if (result.state === "unavailable") return failure(503, "trace_unavailable");
      return auditedBusinessActionRead(caller, async () => result.data, undefined, tx);
    }, { isolationLevel: "ReadCommitted" });
  } catch {
    return failure(503, "temporarily_unavailable");
  }
}
