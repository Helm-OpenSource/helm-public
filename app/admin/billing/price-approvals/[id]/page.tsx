import type { ReactNode } from "react";
import { notFound } from "next/navigation";
import { db } from "@/lib/db";
import { readPriceOperation } from "@/lib/billing/platform/price-page";
import { PlatformOperationRefusal } from "@/lib/billing/platform/platform-operations";
import { pricePageEnglish, pricePageIsChecker, pricePageMetadata, pricePageNow, pricePageViewer } from "@/lib/billing/platform/price-page-runtime";
import { priceCopy } from "@/features/billing/price-approvals/copy";
import { beijingText, perMinuteFen, priceWindowTooLong, yuanTextOfFen } from "@/features/billing/price-approvals/format";
import { PriceNotice, PriceShell, PriceStatePill } from "@/features/billing/price-approvals/price-approval-views";
import { PriceDecisionPanel } from "@/features/billing/price-approvals/price-decision-panel";

export const dynamic = "force-dynamic";
export const generateMetadata = () => pricePageMetadata(english => priceCopy(english).title);

// One approved-price operation, shown from the stored row (re-normalized by the service). Approval and rejection controls appear
// only for a pending, intact record that another person submitted and the viewer holds the checker grant for.
export default async function PriceOperationPage({ params }: { params: Promise<{ id: string }> }) {
  const viewer = await pricePageViewer();
  if (!viewer) notFound();
  const english = await pricePageEnglish();
  const copy = priceCopy(english), d = copy.detail;
  const { id } = await params;
  let operation: Awaited<ReturnType<typeof readPriceOperation>>;
  let checker: boolean, now: number;
  try {
    [operation, checker, now] = await Promise.all([readPriceOperation(db, { actorUserId: viewer.userId, operationId: id }),
      pricePageIsChecker(viewer.userId), pricePageNow()]);
  } catch (error) {
    if (error instanceof PlatformOperationRefusal && error.code === "platform_operation_unavailable") notFound();
    const forbidden = error instanceof PlatformOperationRefusal && error.code === "platform_operation_forbidden";
    if (!forbidden) console.error("[billing-price-page]", JSON.stringify({ event: "detail_failed", reason: "unexpected_error" }));
    return <PriceShell english={english} title={copy.title} back>
      <PriceNotice tone={forbidden ? "info" : "danger"} testId={forbidden ? "price-no-access" : "price-load-error"}>
        {forbidden ? copy.noAccess : copy.loadError}</PriceNotice>
    </PriceShell>;
  }
  // A record that fails its digest check shows none of its content and cannot be approved.
  const request = operation.intact ? operation.request : null;
  const pending = operation.state === "drafted";
  const passed = !!request && Date.parse(request.effectiveFrom) <= now;
  const tooFar = !!request && priceWindowTooLong(request);
  const rejectOnly = request?.effectiveUntil === null ? "missing_end_date" as const : passed ? "effective_time_passed" as const
    : tooFar ? "wrong_dates" as const : null;
  const canDecide = pending && operation.intact && !operation.mine && checker;
  const person = (userId: string | null) => (userId === null ? "—" : userId === viewer.userId ? copy.you : copy.colleague);
  const unit = request ? copy.units[request.meterUnit as keyof typeof copy.units] ?? request.meterUnit : "";
  const perMinute = request ? perMinuteFen(request.unitPriceFenNumerator, request.unitPriceDenominator, request.meterUnit) : null;
  const clock = (iso: string) => { const text = beijingText(iso); return text ? `${copy.submit.beijing} ${text} · UTC ${iso}` : "—"; };
  const rows: Array<[string, ReactNode]> = request ? [
    [d.price, `${request.unitPriceFenNumerator}/${request.unitPriceDenominator} ${english ? "fen per " : "分/"}${unit}`],
    [d.perMinute, perMinute?.fen ? `${perMinute.fen} ${english ? "fen" : "分"} = ${perMinute.yuan} ${english ? "yuan" : "元"}` : "—"],
    [d.unit, request.meterUnit], [d.event, request.billingEventRef], [d.acceptance, request.acceptanceRef],
    [d.from, clock(request.effectiveFrom)], [d.until, request.effectiveUntil ? clock(request.effectiveUntil) : d.none],
    [d.basis, request.approvalRef], [d.submitter, person(operation.draftedByUserId)], [d.submittedAt, clock(operation.createdAt)],
    [d.channel, copy.channel[operation.channel]],
  ] : [];
  if (operation.reviewedByUserId) rows.push([d.reviewer, person(operation.reviewedByUserId)]);
  if (operation.reviewedAt) rows.push([d.reviewedAt, clock(operation.reviewedAt)]);
  if (operation.rejectReason) rows.push([d.reason, copy.reasons[operation.rejectReason]]);
  const title = request ? d.heading.replace("{product}", request.productCode).replace("{v}", String(request.version)) : copy.title;
  return <PriceShell english={english} title={title} back actions={<PriceStatePill english={english} state={operation.state} />}>
    {pending && request && <PriceNotice tone={passed ? "danger" : "warning"} testId="price-deadline">
      {passed ? d.passed : d.deadline.replace("{t}", beijingText(request.effectiveFrom) ?? "—")}</PriceNotice>}
    {!operation.intact && <PriceNotice tone="danger" testId="price-broken">{d.broken}</PriceNotice>}
    {pending && request?.effectiveUntil === null && <PriceNotice tone="warning" testId="price-no-end">{d.noEnd}</PriceNotice>}
    {pending && tooFar && <PriceNotice tone="warning" testId="price-too-far">{d.tooFar}</PriceNotice>}
    {pending && operation.firstPrice && <PriceNotice tone="warning" testId="price-first">{d.first}</PriceNotice>}
    {!pending && operation.reviewedByUserId !== viewer.userId && <PriceNotice testId="price-handled">{d.handledByOther}</PriceNotice>}
    <dl className="grid gap-x-6 gap-y-3 rounded-2xl border border-[color:var(--border)] bg-[color:var(--surface)] p-5 text-sm sm:grid-cols-[12rem_1fr]">
      {rows.map(([label, value]) => <div key={label} className="contents"><dt className="text-[color:var(--muted-foreground)]">{label}</dt>
        <dd className="break-all">{value}</dd></div>)}
    </dl>
    <section className="space-y-2" data-testid="price-examples">
      <h2 className="text-base font-semibold">{d.examples}</h2>
      {operation.examples.length === 0 ? <p className="text-sm">{d.noExamples}</p> :
        <table className="w-full max-w-xl border-collapse text-sm"><thead className="text-xs text-[color:var(--muted-foreground)]">
          <tr><th className="py-2 text-left">{d.quantity}</th><th className="py-2 text-left">{d.amount}</th></tr></thead>
          <tbody>{operation.examples.map(example => <tr key={example.quantity} className="border-t border-[color:var(--border)]">
            <td className="py-2">{example.quantity} {unit}</td>
            <td className="py-2">{example.chargeFen === null ? "—"
              : d.amountValue.replace("{fen}", example.chargeFen).replace("{yuan}", yuanTextOfFen(example.chargeFen) ?? "—")}</td>
          </tr>)}</tbody></table>}
    </section>
    {pending && operation.mine && <PriceNotice testId="price-mine">{d.mine}</PriceNotice>}
    {pending && !operation.mine && !checker && <PriceNotice testId="price-not-checker">{d.notChecker}</PriceNotice>}
    {canDecide && <PriceDecisionPanel english={english} operationId={operation.id} contentHash={operation.contentHash} rejectOnly={rejectOnly} />}
  </PriceShell>;
}
