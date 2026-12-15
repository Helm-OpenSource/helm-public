import { auditedBusinessActionRead, resolveBusinessActionCaller } from "@/lib/ai-device/business-action-caller";
import { getCurrentWorkspace, requireCurrentUser } from "@/lib/auth/session";
import {
  isEnglishWorkspaceDefaultLocale,
  resolveApiValidationIssueMessage,
} from "@/lib/i18n/api-message-locale";
import { readProblemSpaceEdgeBrief } from "@/lib/helm-v2/runtime-upgrade";
import { PROBLEM_SPACE_BRIEF_REVISION_HEADER, problemSpaceBriefRevision } from "@/lib/helm-v2/problem-space-brief-generation";
import { readProblemSpaceBriefProjection } from "@/lib/helm-v2/problem-space-brief-projection";
import {
  DEFAULT_PROBLEM_SPACE_BRIEF_AUDIENCE,
  problemSpaceBriefAudienceSchema,
  problemSpaceBriefPath,
} from "@/lib/helm-v2/runtime-upgrade-problem-space";
import { serverErrorMessage } from "@/lib/http/server-error";

const headers = { "Cache-Control": "no-store" };

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const caller = await resolveBusinessActionCaller(request, "helm-v2/runtime/problem-spaces/[id]/brief:GET");
  if (caller.kind === "refused") return caller.response;
  if (caller.kind === "browser") await requireCurrentUser();
  const workspace = caller.kind === "business_action" ? caller.workspace : await getCurrentWorkspace();
  const english = isEnglishWorkspaceDefaultLocale(workspace.defaultLocale);
  const { id } = await params;
  const { searchParams } = new URL(request.url);
  const audience = problemSpaceBriefAudienceSchema.safeParse(
    searchParams.get("audience") ?? DEFAULT_PROBLEM_SPACE_BRIEF_AUDIENCE,
  );
  if (!audience.success) {
    return Response.json(
      {
        success: false,
        message: resolveApiValidationIssueMessage(workspace.defaultLocale, audience.error.issues[0]?.message, "invalidAudience"),
      },
      { status: 400, headers },
    );
  }

  const target = { workspaceId: workspace.id, problemSpaceId: id, audience: audience.data };
  const read = () => readProblemSpaceEdgeBrief(target);
  if (caller.kind === "business_action") {
    const structured = searchParams.get("projection") === "structured-v1";
    let revision: string | undefined;
    const response = await auditedBusinessActionRead(caller, async () => {
      const record = await read();
      if (!record) return null;
      revision = problemSpaceBriefRevision(target, record);
      const { problemStatus, brief } = record;
      if (!brief) return { state: "not_generated", audience: audience.data, problemStatus };
      // Stored text can include source excerpts, contact details and assignment notes.
      const webPath = /^c[a-z0-9]{24}$/.test(id)
        ? problemSpaceBriefPath(id, audience.data) : null;
      const points = structured ? readProblemSpaceBriefProjection(brief.projectionJson, brief.updatedAt) : null;
      return { state: "available", projection: points ? "structured" : "metadata_only", audience: brief.audience, problemStatus,
        createdAt: brief.createdAt, updatedAt: brief.updatedAt, webPath, ...(points ? { points } : {}) };
    }, () => Response.json({ error: { code: "problem_space_not_found" } }, { status: 404, headers }));
    if (response.ok && revision) response.headers.set(PROBLEM_SPACE_BRIEF_REVISION_HEADER, revision);
    return response;
  }

  try {
    const record = await read();
    if (!record) return Response.json({ success: false, message: english ? "Problem space not found." : "找不到问题空间。" },
      { status: 404, headers });
    const snapshotHeaders = { ...headers, [PROBLEM_SPACE_BRIEF_REVISION_HEADER]: problemSpaceBriefRevision(target, record) };
    if (!record.brief) return Response.json({ success: true, data: null,
      message: english ? "This brief has not been generated." : "这份问题空间简报尚未生成。" }, { headers: snapshotHeaders });
    return Response.json({ success: true, data: { ...record.brief, projectionJson: undefined } }, { headers: snapshotHeaders });
  } catch (error) {
    return Response.json({ success: false, message: serverErrorMessage(error,
      english ? "Could not read the problem-space brief." : "无法读取问题空间简报。") }, { status: 500, headers });
  }
}
