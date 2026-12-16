"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { memberMcpClientLabel } from "@/lib/member-mcp/client-types";

type Candidate = { connectionId: string; scopes: string[]; destinationPolicyRef?: string; oneClick: boolean };
type Pairing = {
  pairingId: string;
  matchCode: string;
  clientType: string;
  deviceLabel: string;
  requestedAt: string;
  shared: Candidate[];
  business: Candidate[];
};

const messages: Record<string, string> = {
  forbidden: "当前工作区、成员身份或所选接入不匹配。",
  pairing_code_invalid: "配对码无效、已使用或过期。请回到终端重新登录。",
  password_invalid: "登录密码不正确。",
  password_required: "这次确认需要重新输入登录密码。",
  reauthentication_required: "需要用密码登录后完成设备确认。",
  rate_limited: "尝试次数过多。请按终端提示稍后重试。",
  state_conflict: "配对状态已变化。请回到终端重新登录。",
};

const ENDPOINT = "/api/settings/ai-device/unified";
// The server builds the address from the loopback callback the terminal
// registered; the page follows nothing else.
const LOOPBACK_RECEIPT = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):([1-9][0-9]{3,4})\/callback\?receipt=hur_[A-Za-z0-9_-]{43}$/;
// The same port range the server accepts for the callback (unified-contract.ts).
function loopbackReceipt(value: unknown): value is string {
  const port = typeof value === "string" ? LOOPBACK_RECEIPT.exec(value)?.[1] : undefined;
  return port !== undefined && Number(port) >= 1024 && Number(port) <= 65535;
}

// One confirmation for the member's approved read-only and business access.
// Scopes are shown in two groups; the page never shows any credential.
export function UnifiedConfirmClient({ workspaceId, workspaceName, initialCode = "" }: {
  workspaceId: string;
  workspaceName: string;
  initialCode?: string;
}) {
  const [userCode, setUserCode] = useState(initialCode);
  const [pair, setPair] = useState<Pairing | null>(null);
  const [sharedId, setSharedId] = useState("");
  const [businessId, setBusinessId] = useState("");
  const [password, setPassword] = useState("");
  const [needsPassword, setNeedsPassword] = useState(false);
  const [pending, setPending] = useState(false);
  const [done, setDone] = useState<"" | "bound" | "redirecting" | "unreachable">("");
  const [message, setMessage] = useState("");

  const chosen = pair ? [
    ...pair.shared.filter(row => row.connectionId === sharedId),
    ...pair.business.filter(row => row.connectionId === businessId),
  ] : [];
  // The server decides; this only predicts whether to show the password field.
  const passwordShown = needsPassword || chosen.length === 0 || chosen.some(row => !row.oneClick);

  async function post(body: Record<string, unknown>) {
    const response = await fetch(ENDPOINT, {
      method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store",
      body: JSON.stringify({ workspaceId, userCode, ...body }),
    });
    return { ok: response.ok, result: await response.json().catch(() => null) };
  }

  async function run(action: "lookup" | "bind" | "reject") {
    if (pending) return;
    setPending(true);
    setMessage("");
    try {
      if (action === "lookup") {
        const { ok, result } = await post({ action });
        if (!ok) { setMessage(messages[result?.error?.code] ?? "暂时无法核对设备，请稍后重试。"); return; }
        const found = result as Pairing;
        setPair(found);
        setSharedId(found.shared[0]?.connectionId ?? "");
        // Business access may write: binding it is always an explicit choice.
        setBusinessId("");
        return;
      }
      if (!pair) return;
      if (action === "reject") {
        const { ok, result } = await post({ action, pairingId: pair.pairingId });
        if (!ok) { setMessage(messages[result?.error?.code] ?? "暂时无法拒绝，请稍后重试。"); return; }
        setPair(null);
        setUserCode("");
        setMessage("已拒绝这次登录。原接入批准没有被撤销。");
        return;
      }
      const { ok, result } = await post({
        action, pairingId: pair.pairingId,
        ...(sharedId && { sharedConnectionId: sharedId }), ...(businessId && { businessConnectionId: businessId }),
        ...(passwordShown && password && { password }),
      });
      if (!ok) {
        if (result?.error?.code === "password_required") setNeedsPassword(true);
        setMessage(messages[result?.error?.code] ?? "暂时无法确认设备，请稍后重试。");
        return;
      }
      setPair(null);
      setUserCode("");
      if (result?.oneClick && loopbackReceipt(result.redirectUri)) {
        setDone("redirecting");
        // Only the loopback address the terminal registered; the server built it.
        window.location.assign(result.redirectUri);
      } else if (result?.oneClick) {
        // Confirmed without the password, but the hand-back address is not one
        // the page follows: the terminal cannot receive its receipt.
        setDone("unreachable");
      } else {
        setDone("bound");
      }
    } catch {
      setMessage("暂时无法确认设备，请稍后重试。");
    } finally {
      setPassword("");
      setPending(false);
    }
  }

  const group = (title: string, note: string, rows: Candidate[], value: string, set: (id: string) => void) => rows.length > 0 &&
    <fieldset className="space-y-2 rounded-md border p-3" disabled={pending}>
      <legend className="px-1 font-medium">{title}</legend>
      <p className="text-sm text-muted-foreground">{note}</p>
      {rows.map(row => <label key={row.connectionId} className="flex items-start gap-2 text-sm">
        <input type="radio" name={title} checked={value === row.connectionId} onChange={() => set(row.connectionId)} />
        <span>{row.scopes.join("、")}{row.destinationPolicyRef ? ` · ${row.destinationPolicyRef}` : ""}</span>
      </label>)}
      <label className="flex items-center gap-2 text-sm">
        <input type="radio" name={title} checked={value === ""} onChange={() => set("")} />这次不绑定
      </label>
    </fieldset>;

  return <div className="space-y-4">
    <h1 className="text-xl font-semibold">确认终端登录</h1>
    <p>当前工作区：{workspaceName}</p>
    <p className="text-sm text-muted-foreground">只确认你刚在自己终端上发起的登录。不要批准别人通过聊天发来的码或链接。本页面不显示任何访问凭据。</p>
    {done === "redirecting" ? <p role="status">已确认，正在交回终端。若终端没有反应，请在终端重新登录，改用配对码加密码确认。</p>
      : done === "unreachable" ? <p role="status">无法交回终端。请在终端重新登录，改用配对码加密码。</p>
      : done === "bound" ? <p role="status">已确认。请回到终端完成登录；每次操作仍按获批范围和工作区当前设置核验。</p>
      : <form className="space-y-4" onSubmit={event => { event.preventDefault(); void run(pair ? "bind" : "lookup"); }}>
        <label className="block">终端显示的配对码<Input required autoComplete="off" maxLength={32} disabled={pending || !!pair} value={userCode} onChange={event => setUserCode(event.target.value)} /></label>
        {pair && <>
          <dl className="space-y-1 rounded-md border p-3 text-sm">
            <dt className="font-medium">核对数字（应与终端显示的一致）</dt><dd className="font-mono text-lg">{pair.matchCode}</dd>
            <dt className="font-medium">发起设备（终端自报）</dt><dd>{pair.deviceLabel} · {memberMcpClientLabel(pair.clientType)}</dd>
            <dt className="font-medium">发起时间</dt><dd><time dateTime={pair.requestedAt}>{new Date(pair.requestedAt).toLocaleString("zh-CN")}</time></dd>
          </dl>
          {pair.shared.length + pair.business.length === 0
            ? <p>没有可以绑定的已批准接入。<a className="underline" href="/settings/ai-access">返回 AI 接入</a></p>
            : <>
              {group("只读访问", "只读取你有权看到的内容，不会替你审批、发送或执行。", pair.shared, sharedId, setSharedId)}
              {group("业务操作", "可能包含写入。每次操作仍按获批能力核验，写操作另需确认。", pair.business, businessId, setBusinessId)}
            </>}
          {passwordShown && <label className="block">重新输入登录密码<Input type="password" autoComplete="current-password" maxLength={256} value={password} onChange={event => setPassword(event.target.value)} /></label>}
        </>}
        <p role="status" className="text-sm">{message}</p>
        <div className="flex gap-2">
          {pair && <Button type="button" variant="outline" disabled={pending} onClick={() => { void run("reject"); }}>不授权</Button>}
          <Button type="submit" disabled={pending || !userCode || (!!pair && (chosen.length === 0 || (passwordShown && !password)))}>
            {pair ? (passwordShown ? "确认登录" : "确认登录（无需密码）") : "核对设备"}
          </Button>
        </div>
      </form>}
  </div>;
}
