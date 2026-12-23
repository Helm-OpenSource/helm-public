import { notFound } from "next/navigation";
import { db } from "@/lib/db";
import { listPriceOperations } from "@/lib/billing/platform/price-page";
import { PlatformOperationRefusal } from "@/lib/billing/platform/platform-operations";
import { pricePageEnglish, pricePageNow, pricePageViewer } from "@/lib/billing/platform/price-page-runtime";
import { priceCopy } from "@/features/billing/price-approvals/copy";
import { PriceNotice, PriceShell, priceText } from "@/features/billing/price-approvals/price-approval-views";
import { PriceSubmitPanel, type PriceSubmitProduct } from "@/features/billing/price-approvals/price-submit-panel";

export const dynamic = "force-dynamic";
export async function generateMetadata() {
  return { title: `${priceCopy(await pricePageEnglish()).submit.title} | Helm`, robots: { index: false, follow: false }, referrer: "no-referrer" as const };
}

// Submission form for a maker. Only products with an approved price whose meter unit the page converts are offered; a product
// with a pending price is shown but cannot be chosen. The server re-derives and re-checks everything on submit.
export default async function NewPricePage() {
  const viewer = await pricePageViewer();
  if (!viewer) notFound();
  const english = await pricePageEnglish();
  const copy = priceCopy(english);
  let data: Awaited<ReturnType<typeof listPriceOperations>> | null = null;
  let failed = false;
  try { data = await listPriceOperations(db, { actorUserId: viewer.userId }); } catch (error) {
    failed = !(error instanceof PlatformOperationRefusal && error.code === "platform_operation_forbidden");
    if (failed) console.error("[billing-price-page]", JSON.stringify({ event: "submit_page_failed", reason: "unexpected_error" }));
  }
  if (!data || !data.roles.maker) {
    return <PriceShell english={english} title={copy.submit.title} back>
      <PriceNotice tone={failed ? "danger" : "info"} testId={failed ? "price-load-error" : "price-no-access"}>
        {failed ? copy.loadError : copy.noAccess}</PriceNotice>
    </PriceShell>;
  }
  const pendingProducts = new Set(data.operations.filter(row => row.state === "drafted").map(row => row.request?.productCode));
  const products: PriceSubmitProduct[] = data.products.filter(row => row.supported).map(row => ({ productCode: row.productCode,
    meterUnit: row.meterUnit, nextVersion: row.nextVersion, hasPending: pendingProducts.has(row.productCode),
    latestUntil: row.latest.effectiveUntil,
    currentText: row.current ? priceText({ ...row.current, meterUnit: row.meterUnit }, english) : null }));
  return <PriceShell english={english} title={copy.submit.title} subtitle={copy.submit.intro} back>
    <PriceSubmitPanel english={english} products={products} nowMs={await pricePageNow()} />
  </PriceShell>;
}
