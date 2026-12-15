import Link from "next/link";
import { notFound } from "next/navigation";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import { canManageWorkspaceInsights } from "@/lib/auth/insight-governance";
import { parseDeltaEventPage, readDeltaEventPage } from "@/lib/evolution/delta-event-read";
import { isEnglishWorkspaceDefaultLocale } from "@/lib/i18n/api-message-locale";

export default async function EvolutionEventsPage({
  searchParams,
}: { searchParams: Promise<{ cursor?: string | string[] }> }) {
  const { membership, workspace } = await getCurrentWorkspaceSession();
  if (!canManageWorkspaceInsights(membership.role)) notFound();
  const english = isEnglishWorkspaceDefaultLocale(workspace.defaultLocale);
  const label = english ? "Evolution events" : "演进事件";
  const { cursor } = await searchParams;
  const page = parseDeltaEventPage(workspace.id, null, Array.isArray(cursor) ? "" : cursor ?? null);
  const result = page ? await readDeltaEventPage(workspace.id, page) : null;
  const headings = english ? ["Event type", "Object type", "Time (UTC)", "Count"] : ["事件类型", "对象类型", "时间（UTC）", "计数"];

  return (
    <div className="workspace-surface-stack">
      <Link href="/reports" className="underline">{english ? "Reports" : "报告"}</Link>
      <h1 className="text-xl font-semibold">{label}</h1>
      {!result ? (
        <Link href="/reports/evolution" className="underline">
          {english ? "Invalid page. Return to the first page." : "分页无效，返回第一页。"}
        </Link>
      ) : result.deltaEvents.length === 0 ? (
        <p>{english ? "No events in this workspace." : "当前工作区暂无演进事件。"}</p>
      ) : (
        <>
          <div className="overflow-x-auto">
            <table aria-label={label} className="w-full text-left text-sm">
              <thead>
                <tr>{headings.map((heading) => <th key={heading} scope="col" className="px-3 py-2">{heading}</th>)}</tr>
              </thead>
              <tbody>
                {result.deltaEvents.map(({ eventType, objectType, createdAt, count }) => (
                  <tr key={`${createdAt}:${eventType}:${objectType}`}>
                    <td className="px-3 py-2">{eventType}</td>
                    <td className="px-3 py-2">{objectType}</td>
                    <td className="whitespace-nowrap px-3 py-2"><time dateTime={createdAt}>{createdAt}</time></td>
                    <td className="px-3 py-2">{count}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {result.nextCursor && (
            <Link href={{ pathname: "/reports/evolution", query: { cursor: result.nextCursor } }} rel="next" className="underline">
              {english ? "Next page" : "下一页"}
            </Link>
          )}
        </>
      )}
    </div>
  );
}
