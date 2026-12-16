import { auditedBusinessActionRead, businessActionNotFound, resolveBusinessActionCaller } from "@/lib/ai-device/business-action-caller";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import {
  getCaptureSessionDetails,
  getTerminalCaptureResults,
} from "@/lib/conversation-capture/capture-session.service";
import { isEnglishWorkspaceDefaultLocale } from "@/lib/i18n/api-message-locale";
import { errorResponse, successResponse } from "@/lib/memory/shared";

export async function GET(
  request: Request,
  context: {
    params: Promise<{ sessionId: string }>;
  },
) {
  const caller = await resolveBusinessActionCaller(request, "conversation-capture/[sessionId]/results:GET");
  if (caller.kind === "refused") return caller.response;
  const params = await context.params;
  if (caller.kind === "business_action") {
    return auditedBusinessActionRead(caller, () => getTerminalCaptureResults(caller.workspace.id, params.sessionId, caller.membership), businessActionNotFound);
  }
  const { membership, workspace } = await getCurrentWorkspaceSession();
  const english = isEnglishWorkspaceDefaultLocale(workspace.defaultLocale);
  // Someone else's session answers as missing for members who may not read it.
  const session = await getCaptureSessionDetails(workspace.id, params.sessionId, membership);

  if (!session) {
    return errorResponse(english ? "Capture result not found" : "未找到对应现场记录结果", "CAPTURE_RESULT_NOT_FOUND", 404);
  }

  return successResponse(
    {
      session,
      transcript: session.transcript,
      insights: session.insightsByType,
      actions: session.actions,
      approvals: session.approvals,
    },
    "capture results",
  );
}
