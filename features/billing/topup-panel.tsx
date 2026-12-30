"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { fenToYuanText, isTopupAmountFen, TOPUP_PRESET_FEN, yuanTextToFen } from "@/lib/billing/topup/topup-page";

type Order = { id: string; state: string; amountFen: string; expiresAt: string };
const STATE_TEXT: Record<string, string> = { created: "待付款", pending: "待付款", paid_verified: "已到账", closed_unpaid: "已关闭，未付款",
  unknown: "状态待核实，请稍后刷新或联系管理员" };
const ERROR_TEXT: Record<string, string> = { topup_unavailable: "充值暂不可用，请稍后再试或联系管理员。", topup_forbidden: "当前账号不能为本组织充值。",
  topup_rate_limited: "操作过于频繁，请稍后再试。", topup_billing_off: "本组织的计费账户尚未开通，暂不能充值。",
  topup_amount_out_of_range: "金额超出单笔范围。", topup_amount_not_multiple: "充值金额须为 100 元的整数倍。", payer_unresolved: "本组织尚未绑定计费账户，暂不能充值。" };
const errorText = (code: unknown) => (typeof code === "string" && ERROR_TEXT[code]) || "操作没有完成，请稍后再试。";
const TARGET_ERROR = "当前身份与充值目标不符，或链接已失效。请切换到发起充值的身份，重新获取链接。";

/**
 * Billing V1 S2-d3 top-up panel. Alipay: create the order (server signs everything), then open the cashier URL it returns. The
 * WeChat Pay slot is reserved on the same page until its slice lands. After Alipay returns here the order is shown read-only;
 * "刷新状态" asks the server to query Alipay (the only way this page can lead to a credit).
 */
export function TopupPanel({ canTopUp, alipayAvailable, suggestedFen, returnedOrderId, target, personalKey, walletPath }: { canTopUp: boolean; alipayAvailable: boolean;
  personalKey?: string; walletPath?: string;
  target?: { token: string; organizationName: string | null } | null;
  suggestedFen: number | null; returnedOrderId: string | null }) {
  const [amount, setAmount] = useState(suggestedFen === null ? "" : fenToYuanText(suggestedFen));
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState(false);
  const targetRejected = target === null || refused;
  const [order, setOrder] = useState<Order | null>(null);
  const personal = target?.organizationName === null;
  const marker = personal && personalKey ? "helm:topup:v1:" + personalKey : null;
  const [submitted, setSubmitted] = useState<boolean | null>(personal ? null : false);
  const attempt = useRef<{ fen: number; key: string } | null>(null); // one Idempotency-Key per amount: a resubmit replays
  const fen = yuanTextToFen(amount);
  const amountOk = isTopupAmountFen(fen);
  const refuseContext = useCallback(() => {
    // Retire this view, including the old destination and wallet link. Keep the original submission marker.
    setRefused(true);
    setOrder(null);
    setMessage("");
    setAmount("");
  }, []);

  useEffect(() => {
    if (!marker) return;
    // Persist only an opaque request marker, never a target, payment URL or identity.
    try {
      // Keep same-link tabs on the read path. Prune our old markers well after the link's ten-minute lifetime.
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const key = localStorage.key(i);
        if (key && key !== marker && /^helm:topup:v1:[a-f0-9]{64}$/.test(key) &&
            Number(localStorage.getItem(key)) < Date.now() - 86400000) localStorage.removeItem(key);
      }
      setSubmitted(localStorage.getItem(marker) !== null);
    }
    catch { setMessage("无法在此浏览器保留请求号，暂不能发起充值。"); }
  }, [marker]);

  useEffect(() => {
    if (!returnedOrderId || refused) return;
    let current = true;
    void fetch(`/api/billing/v1/topup-orders/${encodeURIComponent(returnedOrderId)}`, { cache: "no-store" })
      .then(async response => {
        if (!current) return;
        if ([401, 403, 404].includes(response.status)) { refuseContext(); return; }
        const body = await response.json();
        if (!current) return;
        if (response.ok) setOrder(body.order); else setMessage(errorText(body.error));
      })
      .catch(() => { if (current) setMessage(errorText(null)); });
    return () => { current = false; };
  }, [returnedOrderId, refused, refuseContext]);

  async function payWithAlipay() {
    if (targetRejected || !amountOk || fen === null || submitted !== false || busy) return;
    if (personal) {
      if (!marker || !personalKey || attempt.current) return;
      try {
        if (localStorage.getItem(marker) !== null) { setSubmitted(true); return; }
        localStorage.setItem(marker, String(Date.now()));
      }
      catch { setMessage("无法在此浏览器保留请求号，暂不能发起充值。"); return; }
      attempt.current = { fen, key: personalKey };
      setSubmitted(true);
    } else if (!attempt.current || attempt.current.fen !== fen) attempt.current = { fen, key: crypto.randomUUID() };
    setBusy(true); setMessage("");
    try {
      const response = await fetch("/api/billing/v1/topup-orders", { method: "POST", cache: "no-store",
        headers: { "content-type": "application/json", "idempotency-key": attempt.current.key },
        body: JSON.stringify({ provider: "alipay", amountFen: String(fen), target: target?.token }) });
      if (target && [401, 403].includes(response.status)) { refuseContext(); return; }
      const body = await response.json();
      if (body.error === "topup_target_invalid") {
        refuseContext();
        return;
      }
      if (personal && (!response.ok || !["created", "pending"].includes(body.order?.state) ||
          typeof body.payUrl !== "string" || !body.payUrl)) {
        if (response.ok && body.order?.id) setOrder(body.order);
        else if ((response.status === 400 && ["topup_amount_out_of_range", "topup_amount_not_multiple"].includes(body.error)) ||
            (response.status === 429 && body.error === "topup_rate_limited")) {
          // These refusals precede creation. A timeout, conflict or ambiguous response must stay locked.
          localStorage.removeItem(marker!);
          attempt.current = null; setSubmitted(false); setMessage(errorText(body.error));
        }
        return;
      }
      if (response.ok && body.payUrl === null) {
        // The key replayed an order that can no longer be paid (paid, closed or expired): the next click starts a new order.
        attempt.current = null; setMessage("上一笔同金额的订单已不能付款，请再点一次以新建订单。"); return;
      }
      if (!response.ok || typeof body.payUrl !== "string") { setMessage(errorText(body.error)); return; }
      window.location.assign(body.payUrl);
    } catch { if (!personal) setMessage(errorText(null)); } finally { setBusy(false); }
  }

  async function recover() {
    if (!personalKey || !submitted || busy || refused) return;
    setBusy(true); setMessage("");
    try {
      const response = await fetch("/api/billing/v1/topup-orders", { method: "GET", cache: "no-store",
        headers: { "idempotency-key": personalKey } });
      if ([401, 403].includes(response.status)) { refuseContext(); return; }
      const body = await response.json();
      if (response.ok && body.order?.id) setOrder(body.order);
      else setMessage("暂未查到原单，请稍后再查。");
    } catch { setMessage("暂时无法查询，请稍后再查。"); } finally { setBusy(false); }
  }

  async function refresh() {
    if (!order || refused || busy) return;
    setBusy(true); setMessage("");
    try {
      const response = await fetch(`/api/billing/v1/topup-orders/${encodeURIComponent(order.id)}/verify`, { method: "POST", cache: "no-store" });
      // Unlike a missing attempt before creation is confirmed, this order was already identified.
      if ([401, 403, 404].includes(response.status)) { refuseContext(); return; }
      const body = await response.json();
      if (!response.ok) { setMessage(errorText(body.error)); return; }
      setOrder(body.order);
      if (body.queryError) setMessage("暂时查不到支付结果，请稍后再刷新。");
    } catch { setMessage(errorText(null)); } finally { setBusy(false); }
  }

  if (refused) return <p role="alert">当前身份无法访问该订单或充值链接。请切换回原账号查询原单，勿重复付款。</p>;
  return <div className="max-w-xl space-y-6">
    <header className="space-y-1">
      {walletPath && <a href={walletPath} className="text-sm underline">返回个人钱包</a>}
      <h1 className="text-xl font-semibold">钱包充值</h1>
      {target && !targetRejected && <p className="break-words text-lg font-medium">充值到：{target.organizationName === null
        ? <bdi>个人版</bdi> : <>机构「<bdi>{target.organizationName}</bdi>」</>}</p>}
      {(!targetRejected || returnedOrderId) && <p className="text-sm text-muted-foreground">
        {target === undefined && "充值进入本组织计费账户。"}到账以支付宝确认为准，支付完成后回到本页点「刷新状态」即可看到。
      </p>}
    </header>
    {order && <div className="space-y-2 rounded border p-4" data-testid="topup-order">
      <p className="break-all">订单号 {order.id}</p>
      <p>订单金额 {fenToYuanText(Number(order.amountFen))} 元 · {STATE_TEXT[order.state] ?? order.state}</p>
      {order.state !== "paid_verified" && <Button type="button" variant="outline" onClick={refresh} disabled={busy}>刷新状态</Button>}
    </div>}
    {targetRejected ? (!returnedOrderId && <p role="alert">{TARGET_ERROR}</p>)
      : !canTopUp ? <p>只有本组织的所有者或计费管理员可以充值，请联系他们。</p>
      : submitted ? (!order && <div className="space-y-2">
        <p>{busy ? "正在处理充值请求…" : "充值结果待确认，请查询原单，勿重复付款。"}</p>
        <p className="break-all text-sm">请求号 {personalKey}</p>
        <Button type="button" variant="outline" onClick={recover} disabled={busy}>查询原单</Button>
      </div>) : <>
      <div className="space-y-2">
        <label className="block text-sm font-medium" htmlFor="topup-amount">充值金额（元）</label>
        <div className="flex flex-wrap gap-2">{TOPUP_PRESET_FEN.map(preset => <Button key={preset} type="button" variant="outline"
          onClick={() => setAmount(fenToYuanText(preset))}>{fenToYuanText(preset).replace(/\.00$/, "")} 元</Button>)}</div>
        <Input id="topup-amount" inputMode="decimal" value={amount} onChange={event => setAmount(event.target.value)} placeholder="100 的整数倍，例如 500" />
        {amount !== "" && !amountOk && <p className="text-sm">充值金额须为 100 元的整数倍，最低 100 元。</p>}
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-2 rounded border p-4" data-testid="topup-alipay">
          <p className="font-medium">支付宝</p>
          {alipayAvailable
            ? <Button type="button" onClick={payWithAlipay} disabled={busy || !amountOk || submitted === null}>{busy ? "正在创建订单…" : "去支付宝付款"}</Button>
            : <p className="text-sm">充值暂不可用，请稍后再试或联系管理员。</p>}
        </div>
        <div className="space-y-2 rounded border p-4 opacity-60" data-testid="topup-wechat" aria-disabled="true">
          <p className="font-medium">微信支付</p>
          <p className="text-sm">即将开通</p>
        </div>
      </div>
    </>}
    <p role="status">{message}</p>
  </div>;
}
