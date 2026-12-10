import { businessActionNotFound, resolveBusinessActionCaller } from "@/lib/ai-device/business-action-caller";
import { getCurrentWorkspace, requireCurrentUser } from "@/lib/auth/session";
import { logEvent } from "@/lib/analytics";
import { resolveApiWorkspaceMessage } from "@/lib/i18n/api-message-locale";
import { errorResponse, successResponse } from "@/lib/memory/shared";
import { getRecommendationExplanation } from "@/lib/recommendations/recommendation.service";
import { serverErrorMessage } from "@/lib/http/server-error";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const caller = await resolveBusinessActionCaller(request, "recommendations/[id]/explanation:GET");
  if (caller.kind === "refused") return caller.response;
  let workspaceLocale: string | null | undefined;

  try {
    const user = caller.kind === "business_action" ? caller.user : await requireCurrentUser();
    const workspace = caller.kind === "business_action" ? caller.workspace : await getCurrentWorkspace();
    workspaceLocale = workspace.defaultLocale;
    const { id } = await params;
    const data = await getRecommendationExplanation(workspace.id, id);
    await logEvent({
      workspaceId: workspace.id,
      userId: user.id,
      eventName: "recommendation_explanation_viewed",
      eventCategory: "recommendation",
      targetType: "RecommendationLog",
      targetId: id,
      sourcePage: request.url,
    });
    return successResponse(data, "ok");
  } catch (error) {
    const message = serverErrorMessage(
      error,
      resolveApiWorkspaceMessage(workspaceLocale, {
        zh: "读取 recommendation 解释失败",
        en: "Failed to read recommendation explanation",
      }),
    );
    // Any failure reads as not found here; a terminal caller gets the closed set's bodiless 404.
    if (caller.kind === "business_action") return businessActionNotFound();
    return errorResponse(message, "RECOMMENDATION_NOT_FOUND", 404);
  }
}
