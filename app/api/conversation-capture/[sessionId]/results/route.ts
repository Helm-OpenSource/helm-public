import { businessActionNotFound, resolveBusinessActionCaller } from "@/lib/ai-device/business-action-caller";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import {
  getCaptureSessionDetails,
  summarizeCaptureSessionForTerminal,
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
  const { membership, workspace } = caller.kind === "business_action" ? caller : await getCurrentWorkspaceSession();
  const english = isEnglishWorkspaceDefaultLocale(workspace.defaultLocale);
  const params = await context.params;
  // Someone else's session answers as missing for members who may not read it.
  const session = await getCaptureSessionDetails(workspace.id, params.sessionId, membership);

  if (!session) {
    if (caller.kind === "business_action") return businessActionNotFound();
    return errorResponse(english ? "Capture result not found" : "未找到对应现场记录结果", "CAPTURE_RESULT_NOT_FOUND", 404);
  }

  // The terminal gets the same summary as from the session route.
  if (caller.kind === "business_action") return successResponse(summarizeCaptureSessionForTerminal(session), "capture results");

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
