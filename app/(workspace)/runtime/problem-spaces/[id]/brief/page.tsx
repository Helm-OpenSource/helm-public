import { notFound } from "next/navigation";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import { canManageWorkspaceRuntime } from "@/lib/auth/capture-runtime-governance";
import {
  browserProblemSpaceBriefScope,
  generateBrowserProblemSpaceBrief,
  problemSpaceBriefRevision,
  readBrowserProblemSpaceBriefResult,
  type BriefGenerationInput,
} from "@/lib/helm-v2/problem-space-brief-generation";
import { BriefGenerationControls } from "./generation-controls";
import { readProblemSpaceEdgeBrief } from "@/lib/helm-v2/runtime-upgrade";
import {
  DEFAULT_PROBLEM_SPACE_BRIEF_AUDIENCE,
  problemSpaceBriefAudienceSchema,
  problemSpaceBriefPath,
} from "@/lib/helm-v2/runtime-upgrade-problem-space";
import { isEnglishLocale, resolveWorkspaceUiLocale } from "@/lib/i18n/config";
import { getDeploymentProfileDefaultLocaleCandidate, getRequestUiLocaleCandidate } from "@/lib/i18n/request-locale.server";

export default async function ProblemSpaceBriefPage({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ audience?: string | string[] }>;
}) {
  const { workspace, user, membership } = await getCurrentWorkspaceSession();
  const [{ id }, query, requestLocale] = await Promise.all([params, searchParams, getRequestUiLocaleCandidate()]);
  const audience = problemSpaceBriefAudienceSchema.safeParse(query.audience ?? DEFAULT_PROBLEM_SPACE_BRIEF_AUDIENCE);
  if (!audience.success) notFound();

  const result = await readProblemSpaceEdgeBrief({ workspaceId: workspace.id, problemSpaceId: id, audience: audience.data });
  if (!result) notFound();
  const revision = problemSpaceBriefRevision({ workspaceId: workspace.id, problemSpaceId: id, audience: audience.data }, result);
  async function generate(value: BriefGenerationInput) {
    "use server";
    return generateBrowserProblemSpaceBrief(id, value);
  }
  async function readResult(operationKey: string) {
    "use server";
    return readBrowserProblemSpaceBriefResult(id, operationKey);
  }
  const english = isEnglishLocale(resolveWorkspaceUiLocale({
    requestLocale, workspaceDefaultLocale: workspace.defaultLocale,
    deploymentProfileDefaultLocale: getDeploymentProfileDefaultLocaleCandidate(),
  }));
  const labels = english ? { PLAYER_COACH: "Coach", IC: "Contributor", DRI: "Responsible owner" }
    : { PLAYER_COACH: "教练", IC: "贡献者", DRI: "负责人" };

  return (
    <section className="workspace-panel space-y-4 rounded-2xl border border-[color:var(--border)] p-5">
      <h1 className="text-xl font-semibold text-[color:var(--foreground)]">{english ? "Problem-space brief" : "问题空间简报"}</h1>
      <nav aria-label={english ? "Brief audience" : "简报受众"} className="flex flex-wrap gap-4">
        {problemSpaceBriefAudienceSchema.options.map((option) => (
          <a key={option} href={problemSpaceBriefPath(id, option)} aria-current={option === audience.data ? "page" : undefined}
            className="text-sm text-[color:var(--foreground)] underline underline-offset-2 aria-[current=page]:font-semibold">
            {labels[option]}
          </a>
        ))}
      </nav>
      {result.brief ? (
        <article className="space-y-2">
          <h2 className="font-medium text-[color:var(--foreground)]">{result.brief.title}</h2>
          <p className="text-sm leading-6 text-[color:var(--foreground)]">{result.brief.summary}</p>
          <pre className="whitespace-pre-wrap break-words text-sm leading-6 text-[color:var(--muted)]">{result.brief.markdown}</pre>
        </article>
      ) : <p role="status" className="text-sm text-[color:var(--muted-foreground)]">
        {english ? "This brief has not been generated." : "这份问题空间简报尚未生成。"}
      </p>}
      {canManageWorkspaceRuntime(membership.role) ? (
        <BriefGenerationControls key={`${id}:${audience.data}`} english={english}
          slot={`problem-space-brief:${browserProblemSpaceBriefScope(workspace.id, user.id)}:${id}:${audience.data}`}
          snapshot={{ audience: audience.data, action: result.brief ? "refresh" : "generate", expectedRevision: revision }}
          submit={generate} review={readResult} />
      ) : null}
    </section>
  );
}
