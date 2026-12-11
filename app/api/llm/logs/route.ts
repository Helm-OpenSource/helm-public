import { subDays } from "date-fns";
import { refuseBusinessActionRole, resolveBusinessActionCaller } from "@/lib/ai-device/business-action-caller";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import { canReadWorkspaceActivityRecords } from "@/lib/auth/settings-governance";
import { getLLMOverview } from "@/lib/observability/llm-metrics.service";
import { serverErrorMessage } from "@/lib/http/server-error";
import { isEnglishWorkspaceDefaultLocale } from "@/lib/i18n/api-message-locale";

export async function GET(request: Request) {
  // Resolved before the catch below, which would turn any refusal into a 500.
  const caller = await resolveBusinessActionCaller(request, "llm/logs:GET");
  if (caller.kind === "refused") return caller.response;
  let english = false;

  try {
    const { membership, workspace } = caller.kind === "business_action" ? caller : await getCurrentWorkspaceSession();
    english = isEnglishWorkspaceDefaultLocale(workspace.defaultLocale);
    if (!canReadWorkspaceActivityRecords(membership.role)) {
      if (caller.kind === "business_action") return refuseBusinessActionRole(caller);
      return Response.json(
        { success: false, message: english ? "Only workspace admins can read LLM call logs" : "只有工作区管理员可以查看 LLM 调用日志" },
        { status: 403 },
      );
    }
    const { searchParams } = new URL(request.url);
    const days = Number(searchParams.get("days") ?? "7");
    const since = Number.isFinite(days) && days > 0 ? subDays(new Date(), days) : undefined;
    const overview = await getLLMOverview(workspace.id, since, { recentLogs: true });

    return Response.json({
      success: true,
      data: overview,
    });
  } catch (error) {
    return Response.json(
      {
        success: false,
        message: serverErrorMessage(
          error,
          english ? "Failed to read LLM call logs" : "读取 LLM 调用日志失败",
        ),
      },
      { status: 500 },
    );
  }
}
