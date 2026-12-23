"use client";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PRICE_REJECT_REASONS, type PriceRejectReason } from "@/lib/billing/platform/price-page-format";
import { priceCopy, priceErrorText } from "./copy";

/**
 * Approve or reject one pending price. Approval needs the acknowledgement and the password typed again; the password is sent once
 * and cleared whatever the answer. A dropped connection re-reads the record: decided means reload, still pending means retry.
 * `rejectOnly` is the page's reason when approval is impossible (no end time, or the start has passed); it preselects that reason.
 */
export function PriceDecisionPanel({ english, operationId, contentHash, rejectOnly }: { english: boolean; operationId: string;
  contentHash: string; rejectOnly: "missing_end_date" | "effective_time_passed" | null }) {
  const copy = priceCopy(english);
  const router = useRouter();
  const [ack, setAck] = useState(false);
  const [password, setPassword] = useState("");
  const [reason, setReason] = useState<PriceRejectReason>(rejectOnly ?? "wrong_price");
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [message, setMessage] = useState("");
  const inFlight = useRef(false);
  const url = `/api/billing/v1/platform/price-operations/${encodeURIComponent(operationId)}`;

  async function recheck() {
    setMessage(copy.unconfirmed);
    try {
      const response = await fetch(url, { cache: "no-store" });
      const answer = await response.json().catch(() => null);
      if (!response.ok) { setMessage(priceErrorText(answer?.error, english)); return; }
      if (answer?.state === "drafted") { setMessage(copy.stillPending); return; }
      router.refresh();
    } catch { setMessage(copy.checkFailed); }
  }

  async function decide(decision: "approve" | "reject") {
    if (inFlight.current || (decision === "approve" && (!ack || password === ""))) return;
    inFlight.current = true; setBusy(decision); setMessage("");
    const body = decision === "approve" ? { decision, contentHash, password } : { decision, contentHash, reasonCode: reason };
    setPassword("");
    try {
      const response = await fetch(`${url}/decision`, { method: "POST", cache: "no-store", headers: { "content-type": "application/json" },
        body: JSON.stringify(body) });
      const answer = await response.json().catch(() => null);
      if (response.ok) {
        setMessage(decision === "approve" ? copy.approve.done : copy.reject.done);
        router.refresh();
        return;
      }
      setMessage(priceErrorText(answer?.error, english));
      if (answer?.error?.code === "platform_operation_not_pending") router.refresh();
    } catch {
      await recheck();
    } finally {
      inFlight.current = false; setBusy(null);
    }
  }

  return <div className="grid gap-4 md:grid-cols-2" data-testid="price-decision-panel">
    {!rejectOnly && <section className="space-y-3 rounded-lg border border-[color:var(--border)] p-4" data-testid="price-approve">
      <h2 className="text-base font-semibold">{copy.approve.title}</h2>
      <ul className="list-disc space-y-1 pl-5 text-sm">{copy.approve.warnings.map(line => <li key={line}>{line}</li>)}</ul>
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" checked={ack} onChange={event => setAck(event.target.checked)} className="mt-1" />
        {copy.approve.ack}
      </label>
      <div className="space-y-1">
        <label className="block text-sm font-medium" htmlFor="price-password">{copy.approve.password}</label>
        <Input id="price-password" type="password" autoComplete="current-password" value={password}
          onChange={event => setPassword(event.target.value)} />
        <p className="text-xs text-[color:var(--muted-foreground)]">{copy.approve.passwordHint}</p>
      </div>
      <Button type="button" onClick={() => void decide("approve")} disabled={!ack || password === "" || busy !== null}>
        {busy === "approve" ? copy.approve.busy : copy.approve.button}</Button>
    </section>}
    <section className="space-y-3 rounded-lg border border-[color:var(--border)] p-4" data-testid="price-reject">
      <h2 className="text-base font-semibold">{copy.reject.title}</h2>
      <div className="space-y-1">
        <label className="block text-sm font-medium" htmlFor="price-reason">{copy.reject.reason}</label>
        <select id="price-reason" className="w-full rounded-md border border-[color:var(--border)] bg-[color:var(--surface)] px-3 py-2 text-sm"
          value={reason} onChange={event => setReason(event.target.value as PriceRejectReason)}>
          {PRICE_REJECT_REASONS.map(code => <option key={code} value={code}>{copy.reasons[code]}</option>)}
        </select>
      </div>
      <Button type="button" variant="outline" onClick={() => void decide("reject")} disabled={busy !== null}>
        {busy === "reject" ? copy.reject.busy : copy.reject.button}</Button>
    </section>
    <p role="status" className="text-sm md:col-span-2">{message}</p>
  </div>;
}
