"use client";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PRICE_REJECT_REASONS, type PriceRejectReason } from "@/lib/billing/platform/price-page-format";
import { priceCopy, priceErrorText } from "./copy";

/** Refusals that mean the page shows an outdated record: the server page is rendered again. */
const OUTDATED = new Set(["platform_operation_not_pending", "price_effective_time_passed", "price_page_until_required",
  "price_page_effective_until_too_far", "price_page_content_mismatch"]);
/** The stored state each decision ends in. */
const DECIDED = { approve: "applied", reject: "rejected" } as const;

/**
 * Approve or reject one pending price. Approval needs the acknowledgement and the password typed again; the password is sent once
 * and cleared whatever the answer. Success is shown only on a receipt for this record in the decided state. A dropped connection, a
 * server failure or any other receipt may hide a stored decision, so all re-read the record: decided means reload, pending means retry. `rejectOnly` is the reject reason the page preselects when approval is impossible.
 */
export function PriceDecisionPanel({ english, operationId, contentHash, rejectOnly }: { english: boolean; operationId: string;
  contentHash: string; rejectOnly: PriceRejectReason | null }) {
  const copy = priceCopy(english);
  const router = useRouter();
  const [ack, setAck] = useState(false);
  const [password, setPassword] = useState("");
  const [picked, setPicked] = useState<PriceRejectReason | null>(null);
  const reason = picked ?? rejectOnly ?? "wrong_price"; // a refresh can turn the panel into reject-only
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [message, setMessage] = useState("");
  const inFlight = useRef(false);
  const url = `/api/billing/v1/platform/price-operations/${encodeURIComponent(operationId)}`;

  async function recheck() {
    setMessage(copy.unconfirmed);
    try {
      const response = await fetch(url, { cache: "no-store" });
      const answer = await response.json().catch(() => null);
      const state = response.ok && answer?.id === operationId ? answer.state : null;
      if (state === "drafted") setMessage(copy.stillPending);
      else if (state === DECIDED.approve || state === DECIDED.reject) router.refresh();
      else setMessage(copy.checkFailed); // whatever the reason, the decision itself is still unknown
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
      if (response.ok && answer?.operation?.id === operationId && answer.operation.state === DECIDED[decision]) {
        setMessage(decision === "approve" ? copy.approve.done : copy.reject.done);
        router.refresh();
        return;
      }
      if (response.ok || response.status >= 500) { await recheck(); return; }
      setMessage(priceErrorText(answer?.error, english));
      if (OUTDATED.has(answer?.error?.code)) router.refresh();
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
          value={reason} onChange={event => setPicked(event.target.value as PriceRejectReason)}>
          {PRICE_REJECT_REASONS.map(code => <option key={code} value={code}>{copy.reasons[code]}</option>)}
        </select>
      </div>
      <Button type="button" variant="outline" onClick={() => void decide("reject")} disabled={busy !== null}>
        {busy === "reject" ? copy.reject.busy : copy.reject.button}</Button>
    </section>
    <p role="status" className="text-sm md:col-span-2">{message}</p>
  </div>;
}
