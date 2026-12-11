import { refuseBusinessActionRole, resolveBusinessActionCaller } from "@/lib/ai-device/business-action-caller";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import {
  canManageWorkspaceInsights,
  getInsightGovernanceDeniedMessage,
} from "@/lib/auth/insight-governance";
import { listSkillSuggestions } from "@/lib/evolution/skill-suggestion.service";
import { isEnglishWorkspaceDefaultLocale } from "@/lib/i18n/api-message-locale";
import { errorResponse, successResponse } from "@/lib/memory/shared";

export async function GET(request: Request) {
  const caller = await resolveBusinessActionCaller(request, "evolution/skill-suggestions:GET");
  if (caller.kind === "refused") return caller.response;
  const { membership, workspace } = caller.kind === "business_action" ? caller : await getCurrentWorkspaceSession();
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
  const status = searchParams.get("status") ?? undefined;

  const suggestions = await listSkillSuggestions(workspace.id, status);
  return successResponse({ suggestions }, "ok");
}
