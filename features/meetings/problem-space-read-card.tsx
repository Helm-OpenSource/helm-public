import type { ComponentProps } from "react";
import { Badge } from "@/components/ui/badge";
import type { MeetingRuntimeSummary } from "@/lib/helm-v2/meeting-action-pack-runtime";
import { problemSpaceBriefPath } from "@/lib/helm-v2/runtime-upgrade-problem-space";

type ProblemSpace = NonNullable<MeetingRuntimeSummary["v21"]>["problemSpaces"][number];

export function ProblemSpaceReadCard({ problem, english, badgeVariant }: {
  problem: ProblemSpace;
  english: boolean;
  badgeVariant: ComponentProps<typeof Badge>["variant"];
}) {
  return (
    <div className="rounded-2xl border border-[color:var(--border)] px-3 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm font-medium text-[color:var(--foreground)]">{problem.title}</p>
        <Badge variant={badgeVariant}>{problem.status}</Badge>
        <a href={problemSpaceBriefPath(problem.id)} className="text-xs font-medium text-[color:var(--foreground)] underline underline-offset-2">
          {english ? "View brief" : "查看简报"}
        </a>
      </div>
      <p className="mt-2 text-sm leading-6 text-[color:var(--muted)]">{problem.summary}</p>
      <p className="mt-2 text-xs leading-5 text-[color:var(--muted-foreground)]">
        {english ? "Next step" : "下一步"}: {problem.nextStep}
      </p>
      <p className="mt-1 text-xs leading-5 text-[color:var(--muted-foreground)]">{problem.groundingSummary}</p>
      {problem.driSummary ? <p className="mt-1 text-xs leading-5 text-[color:var(--muted-foreground)]">{problem.driSummary}</p> : null}
      {problem.conflictSummary ? <p className="mt-1 text-xs leading-5 text-[color:var(--status-warning-text)]">{problem.conflictSummary}</p> : null}
    </div>
  );
}
