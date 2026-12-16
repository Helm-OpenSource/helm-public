import { auditedBusinessActionRead, businessActionNotFound, resolveBusinessActionCaller } from "@/lib/ai-device/business-action-caller";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import {
  getCaptureSessionDetails,
  getTerminalCaptureDetails,
} from "@/lib/conversation-capture/capture-session.service";
import { isEnglishWorkspaceDefaultLocale } from "@/lib/i18n/api-message-locale";
import { errorResponse, successResponse } from "@/lib/memory/shared";

export async function GET(
  request: Request,
  context: {
    params: Promise<{ sessionId: string }>;
  },
) {
  const caller = await resolveBusinessActionCaller(request, "conversation-capture/[sessionId]:GET");
  if (caller.kind === "refused") return caller.response;
  const params = await context.params;
  if (caller.kind === "business_action") {
    return auditedBusinessActionRead(caller, () => getTerminalCaptureDetails(caller.workspace.id, params.sessionId, caller.membership), businessActionNotFound);
  }
  const { membership, workspace } = await getCurrentWorkspaceSession();
  const english = isEnglishWorkspaceDefaultLocale(workspace.defaultLocale);
  // Someone else's session answers as missing for members who may not read it.
  const session = await getCaptureSessionDetails(workspace.id, params.sessionId, membership);

  if (!session) {
    return errorResponse(english ? "Capture session not found" : "未找到对应现场记录", "CAPTURE_NOT_FOUND", 404);
  }

  return successResponse(session);
}
