"use client";
import { useRouter } from "next/navigation";
import { useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { beijingDateToUtcIso, beijingDayEndToUtcIso, parseFenPerMinute, toUnitPriceFraction } from "@/lib/billing/platform/price-page-format";
import { priceCopy, priceErrorText } from "./copy";
import { beijingDayAfter, beijingText, fractionDecimal, MAX_PRICE_WINDOW_MS } from "./format";

export type PriceSubmitProduct = { productCode: string; meterUnit: string; nextVersion: number; hasPending: boolean;
  latestUntil: string | null; /** The price in effect now, already worded by the page; null when none. */ currentText: string | null };
type Field = "productCode" | "fenPerMinute" | "fromMode" | "fromDate" | "untilDate" | "approvalRef";
const ENDPOINT = "/api/billing/v1/platform/price-operations";
// The core's reference rule (platform-operations.ts REF); the server decides again.
const BASIS = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,190}$/;

/**
 * Submission form. It shows what the server will record (fraction, yuan per minute, both clocks) but never an amount: example
 * charges come from the server on the detail page. One clientRequestId per form content, so a retry after a dropped
 * connection replays the same submission and a changed form is a new one.
 */
export function PriceSubmitPanel({ english, products, nowMs }: { english: boolean; products: PriceSubmitProduct[]; nowMs: number }) {
  const copy = priceCopy(english), t = copy.submit, colon = english ? ": " : "：";
  const router = useRouter();
  const open = products.filter(product => !product.hasPending);
  const [form, setForm] = useState<Record<Field, string>>({ productCode: open[0]?.productCode ?? "", fenPerMinute: "", fromMode: "follow",
    fromDate: "", untilDate: "", approvalRef: "" });
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const inFlight = useRef(false);
  const attempt = useRef<{ key: string; id: string } | null>(null);
  const product = products.find(row => row.productCode === form.productCode) ?? null;
  const tomorrow = beijingDayAfter(nowMs, 1);
  const canFollow = !!product?.latestUntil && beijingText(product.latestUntil) !== null && Date.parse(product.latestUntil) > nowMs;
  const following = form.fromMode === "follow" && canFollow;
  const from = following ? product!.latestUntil : form.fromDate ? beijingDateToUtcIso(form.fromDate) : null;
  const until = form.untilDate ? beijingDayEndToUtcIso(form.untilDate) : null;
  const price = parseFenPerMinute(form.fenPerMinute);
  const fraction = product ? toUnitPriceFraction(form.fenPerMinute, product.meterUnit) : null;
  const problems = {
    price: form.fenPerMinute !== "" && !price,
    from: !following && form.fromDate !== "" && form.fromDate < tomorrow,
    until: !!from && !!until && Date.parse(until) <= Date.parse(from),
    tooFar: !!from && !!until && Date.parse(until) - Date.parse(from) > MAX_PRICE_WINDOW_MS,
    basis: form.approvalRef !== "" && !BASIS.test(form.approvalRef),
  };
  const ready = !!product && !product.hasPending && !!fraction && !!from && !!until && !problems.from && !problems.until && !problems.tooFar &&
    BASIS.test(form.approvalRef);
  const body = useMemo(() => product ? { productCode: product.productCode, version: product.nextVersion, fenPerMinute: form.fenPerMinute,
    effectiveFromDate: following ? null : form.fromDate, effectiveUntilDate: form.untilDate, approvalRef: form.approvalRef } : null,
  [product, form, following]);

  const set = (field: Field) => (event: { target: { value: string } }) => setForm(prev => ({ ...prev, [field]: event.target.value }));

  async function submit() {
    if (!ready || !body || inFlight.current) return;
    inFlight.current = true; setBusy(true); setMessage("");
    try {
      const key = JSON.stringify(body);
      if (!attempt.current || attempt.current.key !== key) attempt.current = { key, id: crypto.randomUUID() };
      const response = await fetch(ENDPOINT, { method: "POST", cache: "no-store", headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...body, clientRequestId: attempt.current.id }) });
      const answer = await response.json().catch(() => null);
      if (response.ok && typeof answer?.operation?.id === "string") {
        router.push(`/admin/billing/price-approvals/${encodeURIComponent(answer.operation.id)}`);
        return;
      }
      // Without a usable receipt, or after a server failure, the draft may be stored: say so, a retry replays it.
      setMessage(response.ok || response.status >= 500 ? t.network : priceErrorText(answer?.error, english));
    } catch {
      setMessage(t.network); // same content keeps the same clientRequestId: the retry replays
    } finally {
      inFlight.current = false; setBusy(false);
    }
  }

  if (products.length === 0) return <p data-testid="price-submit-empty">{t.noProducts}</p>;
  const unit = product ? copy.units[product.meterUnit as keyof typeof copy.units] ?? product.meterUnit : "";
  const yuan = price ? fractionDecimal(price.numerator, price.denominator * BigInt(100), 8) : null;
  return <form className="max-w-2xl space-y-5" onSubmit={event => { event.preventDefault(); void submit(); }} data-testid="price-submit-form">
    <div className="space-y-1">
      <label className="block text-sm font-medium" htmlFor="price-product">{t.product}</label>
      <select id="price-product" className="w-full rounded-md border border-[color:var(--border)] bg-[color:var(--surface)] px-3 py-2 text-sm"
        value={form.productCode} onChange={set("productCode")}>
        {products.map(row => <option key={row.productCode} value={row.productCode} disabled={row.hasPending}>
          {row.productCode} · {row.currentText ? `${t.current} ${row.currentText}` : t.noCurrent}
          {row.hasPending ? ` · ${t.hasPending}` : ""}</option>)}
      </select>
      <p className="text-xs text-[color:var(--muted-foreground)]">{t.productHint}</p>
    </div>
    {product && <p className="text-sm" data-testid="price-version">{t.version}{colon}{t.versionValue.replace("{n}", String(product.nextVersion))}</p>}
    <div className="space-y-1">
      <label className="block text-sm font-medium" htmlFor="price-fen">{t.price}</label>
      <Input id="price-fen" inputMode="decimal" autoComplete="off" value={form.fenPerMinute} onChange={set("fenPerMinute")} />
      <p className="text-xs text-[color:var(--muted-foreground)]">{problems.price ? t.priceInvalid : t.priceHint}</p>
    </div>
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium">{t.from}</legend>
      <label className="flex items-center gap-2 text-sm">
        <input type="radio" name="price-from" value="follow" checked={following} disabled={!canFollow} onChange={set("fromMode")} />
        {t.fromFollow}{canFollow ? ` · ${copy.submit.beijing} ${beijingText(product!.latestUntil)}` : ""}
      </label>
      {!canFollow && <p className="text-xs text-[color:var(--muted-foreground)]">{t.fromFollowUnavailable}</p>}
      <label className="flex flex-wrap items-center gap-2 text-sm">
        <input type="radio" name="price-from" value="date" checked={!following} onChange={set("fromMode")} />
        {t.fromDate}
        <Input id="price-from-date" type="date" className="w-auto" min={tomorrow} value={form.fromDate} disabled={following}
          onChange={set("fromDate")} />
      </label>
      <p className="text-xs text-[color:var(--muted-foreground)]">{t.fromDateHint}</p>
    </fieldset>
    <div className="space-y-1">
      <label className="block text-sm font-medium" htmlFor="price-until">{t.until}</label>
      <Input id="price-until" type="date" className="w-auto" min={!following && form.fromDate > tomorrow ? form.fromDate : tomorrow} value={form.untilDate} onChange={set("untilDate")} />
      <p className="text-xs text-[color:var(--muted-foreground)]">{problems.until ? t.untilInvalid : problems.tooFar ? t.untilTooFar : t.untilHint}</p>
    </div>
    <div className="space-y-1">
      <label className="block text-sm font-medium" htmlFor="price-basis">{t.basis}</label>
      <Input id="price-basis" autoComplete="off" value={form.approvalRef} onChange={set("approvalRef")} />
      <p className="text-xs text-[color:var(--muted-foreground)]">{problems.basis ? t.basisInvalid : t.basisHint}</p>
    </div>
    <section className="space-y-1 rounded-lg border border-[color:var(--border)] bg-[color:var(--surface-subtle)] p-4 text-sm"
      data-testid="price-preview">
      <p className="font-medium">{t.preview}</p>
      <p>{t.recorded}{colon}{fraction ? `${fraction.unitPriceFenNumerator}/${fraction.unitPriceDenominator} ${english ? "fen per " : "分/"}${unit}` : "—"}</p>
      <p>{t.perMinute}{colon}{price && yuan ? `${form.fenPerMinute} ${english ? "fen" : "分"} = ${yuan} ${english ? "yuan" : "元"}` : "—"}</p>
      <p>{t.from}{colon}{from ? `${t.beijing} ${beijingText(from)} · UTC ${from}` : "—"}</p>
      <p>{copy.detail.until}{colon}{until ? `${t.beijing} ${beijingText(until)} · UTC ${until}` : "—"}</p>
      <p className="text-xs text-[color:var(--muted-foreground)]">{t.amountsNote}</p>
    </section>
    <div className="space-y-2">
      <Button type="submit" disabled={!ready || busy}>{busy ? t.busy : t.button}</Button>
      <p className="text-xs text-[color:var(--muted-foreground)]">{t.note}</p>
      <p role="status" className="text-sm">{message}</p>
    </div>
  </form>;
}
