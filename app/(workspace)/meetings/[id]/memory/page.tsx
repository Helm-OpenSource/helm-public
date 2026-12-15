import { createHash } from "node:crypto";
import { notFound } from "next/navigation";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { isEnglishLocale, resolveWorkspaceUiLocale } from "@/lib/i18n/config";
import { getDeploymentProfileDefaultLocaleCandidate, getRequestUiLocaleCandidate } from "@/lib/i18n/request-locale.server";
import { createMeetingMemoryFromBrowser, readMeetingMemoryFromBrowser, type MeetingMemoryInput } from "@/lib/memory/meeting-memory-write";
import { canManageWorkspaceMemory } from "@/lib/memory/permissions";
import { MeetingMemoryControls } from "./meeting-memory-controls";

export default async function MeetingMemoryPage({ params }: { params: Promise<{ id: string }> }) {
  const { workspace, membership, user } = await getCurrentWorkspaceSession();
  if (!canManageWorkspaceMemory(membership.role)) notFound();
  const [{ id }, requestLocale] = await Promise.all([params, getRequestUiLocaleCandidate()]);
  const meeting = await db.meeting.findUnique({ where: { id, workspaceId: workspace.id }, select: { id: true, title: true } });
  if (!meeting) notFound();
  const meetingId = meeting.id;
  async function submit(value: MeetingMemoryInput) {
    "use server";
    return createMeetingMemoryFromBrowser(meetingId, value);
  }
  async function read(key: string) {
    "use server";
    return readMeetingMemoryFromBrowser(meetingId, key);
  }
  const english = isEnglishLocale(resolveWorkspaceUiLocale({ requestLocale, workspaceDefaultLocale: workspace.defaultLocale,
    deploymentProfileDefaultLocale: getDeploymentProfileDefaultLocaleCandidate() }));
  const slot = createHash("sha256").update(JSON.stringify([workspace.id, user.id, meetingId])).digest("hex");
  return (
    <section className="workspace-panel space-y-5 rounded-2xl border border-[color:var(--border)] p-5">
      <header className="space-y-2">
        <a className="text-sm underline" href={`/meetings/${meetingId}`}>{english ? "Back to meeting" : "返回会议"}</a>
        <h1 className="text-xl font-semibold">{english ? "Meeting blockers and commitments" : "会议阻碍与承诺"}</h1>
        <p className="text-sm text-[color:var(--muted)]">{meeting.title}</p>
      </header>
      <MeetingMemoryControls key={slot} english={english} slot={`meeting-memory:${slot}`} submit={submit} read={read} />
    </section>
  );
}
