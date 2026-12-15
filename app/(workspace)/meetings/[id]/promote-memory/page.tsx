import { createHash } from "node:crypto";
import { notFound } from "next/navigation";
import { canReviewWorkspaceRuntime } from "@/lib/auth/capture-runtime-governance";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { isEnglishLocale, resolveWorkspaceUiLocale } from "@/lib/i18n/config";
import { getDeploymentProfileDefaultLocaleCandidate, getRequestUiLocaleCandidate } from "@/lib/i18n/request-locale.server";
import { RuntimePromotionControls } from "./runtime-promotion-controls";

export default async function MeetingRuntimePromotionPage({ params }: { params: Promise<{ id: string }> }) {
  const { workspace, membership, user } = await getCurrentWorkspaceSession();
  if (!canReviewWorkspaceRuntime(membership.role)) notFound();
  const [{ id }, requestLocale] = await Promise.all([params, getRequestUiLocaleCandidate()]);
  const meeting = await db.meeting.findUnique({ where: { id, workspaceId: workspace.id }, select: { id: true, title: true } });
  if (!meeting) notFound();
  const english = isEnglishLocale(resolveWorkspaceUiLocale({ requestLocale, workspaceDefaultLocale: workspace.defaultLocale,
    deploymentProfileDefaultLocale: getDeploymentProfileDefaultLocaleCandidate() }));
  const slot = createHash("sha256").update(JSON.stringify([workspace.id, user.id, meeting.id])).digest("hex");
  return (
    <section className="workspace-panel space-y-5 rounded-2xl border border-[color:var(--border)] p-5">
      <header className="space-y-2">
        <a className="text-sm underline" href={`/meetings/${meeting.id}`}>{english ? "Back to meeting" : "返回会议"}</a>
        <h1 className="text-xl font-semibold">{english ? "Runtime memory promotion" : "运行时记忆提升"}</h1>
        <p className="text-sm text-[color:var(--muted)]">{meeting.title}</p>
      </header>
      <RuntimePromotionControls key={slot} english={english} slot={`meeting-runtime-promotion:${slot}`} meetingId={meeting.id} />
    </section>
  );
}
