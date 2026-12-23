import Link from "next/link";
import { notFound } from "next/navigation";
import { Button } from "@/components/ui/button";
import { db } from "@/lib/db";
import { listPriceOperations, type PriceOperationView } from "@/lib/billing/platform/price-page";
import { PlatformOperationRefusal } from "@/lib/billing/platform/platform-operations";
import { pricePageEnglish, pricePageMetadata, pricePageNow, pricePageViewer } from "@/lib/billing/platform/price-page-runtime";
import { priceCopy } from "@/features/billing/price-approvals/copy";
import { beijingText, priceWindowTooLong } from "@/features/billing/price-approvals/format";
import { PRICE_LIST_PATH, PriceNotice, PriceShell, PriceStatePill, priceText, windowText } from "@/features/billing/price-approvals/price-approval-views";

export const dynamic = "force-dynamic";
export const generateMetadata = () => pricePageMetadata(english => priceCopy(english).title);

// Approved-price list: pending first, then the latest decided. No navigation entry links here in the first release; the gate
// (off by default) and the reserved workspace both answer 404 otherwise.
export default async function PriceApprovalsPage() {
  const viewer = await pricePageViewer();
  if (!viewer) notFound();
  const english = await pricePageEnglish();
  const copy = priceCopy(english);
  let data: Awaited<ReturnType<typeof listPriceOperations>>;
  try {
    data = await listPriceOperations(db, { actorUserId: viewer.userId });
  } catch (error) {
    const forbidden = error instanceof PlatformOperationRefusal && error.code === "platform_operation_forbidden";
    if (!forbidden) console.error("[billing-price-page]", JSON.stringify({ event: "list_failed", reason: "unexpected_error" }));
    return <PriceShell english={english} title={copy.title}>
      <PriceNotice tone={forbidden ? "info" : "danger"} testId={forbidden ? "price-no-access" : "price-load-error"}>
        {forbidden ? copy.noAccess : copy.loadError}</PriceNotice>
    </PriceShell>;
  }
  const now = await pricePageNow();
  const pending = data.operations.filter(row => row.state === "drafted");
  const decided = data.operations.filter(row => row.state !== "drafted");
  const actions = data.roles.maker
    ? <Button asChild><Link href={`${PRICE_LIST_PATH}/new`} data-testid="price-new">{copy.newPrice}</Link></Button> : null;
  return <PriceShell english={english} title={copy.title} subtitle={copy.subtitle} actions={actions}>
    <OperationTable english={english} viewerId={viewer.userId} title={copy.list.pending} rows={pending} now={now} empty={copy.list.emptyPending} pending testId="price-pending" />
    <OperationTable english={english} viewerId={viewer.userId} title={copy.list.history} rows={decided} now={now} empty={copy.list.emptyHistory} testId="price-history" />
  </PriceShell>;
}

function OperationTable({ english, viewerId, title, rows, now, empty, pending = false, testId }: { english: boolean; viewerId: string; title: string;
  rows: PriceOperationView[]; now: number; empty: string; pending?: boolean; testId: string }) {
  const copy = priceCopy(english), l = copy.list;
  const person = (userId: string | null, mine: boolean) => (userId === null ? "—" : mine ? copy.you : copy.colleague);
  const heads = pending ? [l.product, l.version, l.price, l.window, l.deadline, l.submitter, l.notes]
    : [l.product, l.version, l.price, l.window, l.state, l.reviewer];
  return <section className="space-y-2" data-testid={testId}>
    <h2 className="text-base font-semibold">{title}</h2>
    <div className="overflow-x-auto rounded-2xl border border-[color:var(--border)] bg-[color:var(--surface)]">
      <table className="w-full border-collapse text-sm">
        <thead className="bg-[color:var(--surface-subtle)] text-xs text-[color:var(--muted-foreground)]">
          <tr>{heads.map(head => <th key={head} className="px-4 py-3 text-left font-semibold">{head}</th>)}</tr>
        </thead>
        <tbody>
          {rows.length === 0 && <tr><td colSpan={heads.length} className="px-4 py-6 text-center text-[color:var(--muted-foreground)]">{empty}</td></tr>}
          {rows.map(row => {
            // A record that fails its digest check shows none of its content.
            const request = row.intact ? row.request : null;
            const flags = [row.mine && copy.flags.mine, !row.intact && copy.flags.broken,
              request && request.effectiveUntil === null && copy.flags.noEnd,
              request && Date.parse(request.effectiveFrom) <= now && copy.flags.passed,
              request && priceWindowTooLong(request) && copy.flags.tooFar].filter(Boolean) as string[];
            return <tr key={row.id} className="border-t border-[color:var(--border)] align-top" data-testid={`price-row-${row.id}`}>
              <td className="px-4 py-3"><Link href={`${PRICE_LIST_PATH}/${encodeURIComponent(row.id)}`}
                className="font-semibold text-[color:var(--accent)] underline-offset-4 hover:underline">{request?.productCode ?? l.open}</Link></td>
              <td className="px-4 py-3">{request?.version ?? "—"}</td>
              <td className="px-4 py-3">{request ? priceText(request, english) : "—"}</td>
              <td className="px-4 py-3 text-xs">{request ? windowText(request.effectiveFrom, request.effectiveUntil, english) : "—"}</td>
              {pending ? <>
                <td className="px-4 py-3 text-xs">{(request && beijingText(request.effectiveFrom)) ?? "—"}</td>
                <td className="px-4 py-3">{person(row.draftedByUserId, row.mine)}</td>
                <td className="px-4 py-3 text-xs">{flags.join(english ? "; " : "；") || "—"}</td>
              </> : <>
                <td className="px-4 py-3"><PriceStatePill english={english} state={row.state} /></td>
                <td className="px-4 py-3">{person(row.reviewedByUserId, row.reviewedByUserId === viewerId)}</td>
              </>}
            </tr>;
          })}
        </tbody>
      </table>
    </div>
  </section>;
}
