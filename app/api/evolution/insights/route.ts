import { refuseBusinessActionRole, resolveBusinessActionCaller } from "@/lib/ai-device/business-action-caller";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import {
  canManageWorkspaceInsights,
  getInsightGovernanceDeniedMessage,
} from "@/lib/auth/insight-governance";
import { getEvolutionInsights } from "@/lib/evolution/evolution-insights.service";
import { isEnglishWorkspaceDefaultLocale } from "@/lib/i18n/api-message-locale";
import { errorResponse, successResponse } from "@/lib/memory/shared";

export async function GET(request: Request) {
  const caller = await resolveBusinessActionCaller(request, "evolution/insights:GET");
  if (caller.kind === "refused") return caller.response;
  const { user, membership, workspace } = caller.kind === "business_action" ? caller : await getCurrentWorkspaceSession();
  const english = isEnglishWorkspaceDefaultLocale(workspace.defaultLocale);

  if (!canManageWorkspaceInsights(membership.role)) {
    if (caller.kind === "business_action") return refuseBusinessActionRole(caller);
    return errorResponse(
      getInsightGovernanceDeniedMessage(english),
      "INSIGHT_GOVERNANCE_REQUIRED",
      403,
    );
  }

  const { searchParams } = new URL(request.url);
  const limit = Number(searchParams.get("limit") ?? "4");

  const insights = await getEvolutionInsights({
    workspaceId: workspace.id,
    userId: user.id,
    limit: Number.isFinite(limit) ? limit : 4,
    locale: english ? "en-US" : "zh-CN",
  });

  return successResponse(insights, "ok");
}
