import { auditedBusinessActionRead, refuseBusinessActionRole, resolveBusinessActionCaller } from "@/lib/ai-device/business-action-caller";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import {
  canManageWorkspaceInsights,
  getInsightGovernanceDeniedMessage,
} from "@/lib/auth/insight-governance";
import { getEvolutionInsights } from "@/lib/evolution/evolution-insights.service";
import {
  invalidTerminalEvolutionQuery,
  parseTerminalEvolutionLimit,
  readTerminalEvolutionPatterns,
} from "@/lib/evolution/terminal-evolution-read";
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
  if (caller.kind === "business_action") {
    const limit = parseTerminalEvolutionLimit(searchParams, 4);
    if (limit === null) return invalidTerminalEvolutionQuery();
    return auditedBusinessActionRead(caller, async () => ({
      insights: await readTerminalEvolutionPatterns(workspace.id, limit, user.id),
    }));
  }
  const limit = Number(searchParams.get("limit") ?? "4");

  const insights = await getEvolutionInsights({
    workspaceId: workspace.id,
    userId: user.id,
    limit: Number.isFinite(limit) ? limit : 4,
    locale: english ? "en-US" : "zh-CN",
  });

  return successResponse(insights, "ok");
}
