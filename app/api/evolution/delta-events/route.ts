import { auditedBusinessActionRead, refuseBusinessActionRole, resolveBusinessActionCaller } from "@/lib/ai-device/business-action-caller";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import {
  canManageWorkspaceInsights,
  getInsightGovernanceDeniedMessage,
} from "@/lib/auth/insight-governance";
import { parseDeltaEventPage, readDeltaEventPage } from "@/lib/evolution/delta-event-read";
import { isEnglishWorkspaceDefaultLocale } from "@/lib/i18n/api-message-locale";
import { errorResponse, successResponse } from "@/lib/memory/shared";

export async function GET(request: Request) {
  const caller = await resolveBusinessActionCaller(request, "evolution/delta-events:GET");
  if (caller.kind === "refused") return caller.response;
  const terminal = caller.kind === "business_action";
  const { membership, workspace } = terminal ? caller : await getCurrentWorkspaceSession();
  const english = isEnglishWorkspaceDefaultLocale(workspace.defaultLocale);
  if (!canManageWorkspaceInsights(membership.role)) {
    if (caller.kind === "business_action") return refuseBusinessActionRole(caller);
    return errorResponse(getInsightGovernanceDeniedMessage(english), "INSIGHT_GOVERNANCE_REQUIRED", 403);
  }

  const { searchParams } = new URL(request.url);
  const page = parseDeltaEventPage(workspace.id, searchParams.get("limit"), searchParams.get("cursor"));
  if (!page) {
    return errorResponse(english ? "Invalid cursor." : "分页游标无效。", "INVALID_CURSOR", 400);
  }

  const read = () => readDeltaEventPage(workspace.id, page);
  if (terminal) return auditedBusinessActionRead(caller, read);
  const response = successResponse(await read(), "ok");
  response.headers.set("Cache-Control", "no-store");
  return response;
}
