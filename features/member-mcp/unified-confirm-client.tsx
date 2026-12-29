"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { memberMcpClientLabel } from "@/lib/member-mcp/client-types";
import { CapabilityNames, type CapabilityDisplays } from "./capability-name";

type Candidate = { connectionId: string; scopes: string[]; destinationPolicyRef?: string; oneClick: boolean };
type Pairing = {
  pairingId: string;
  clientType: string;
  deviceLabel: string;
  requestedAt: string;
  callbackRegistered: boolean;
  sameNetwork: boolean;
  shared: Candidate[];
  business: Candidate[];
};

const messages: Record<string, string> = {
  forbidden: "当前工作区、成员身份或所选接入不匹配。",
  pairing_code_invalid: "配对码或核对数字不正确，或这次登录已使用、已过期。请对照终端重新输入，或回到终端重新登录。",
  password_invalid: "登录密码不正确。",
  password_required: "这次确认需要重新输入登录密码。",
  reauthentication_required: "需要用密码登录后完成设备确认。",
  rate_limited: "尝试次数过多。请按终端提示稍后重试。",
  state_conflict: "配对状态已变化。请回到终端重新登录。",
};

const ENDPOINT = "/api/settings/ai-device/unified";
// Going back to the terminal: a browser on another machine than the terminal
// cannot reach its local listener, so that terminal signs in without one.
const SIGN_IN_AGAIN = "请回到终端重新登录。如果浏览器和终端不在同一台机器上（远程终端），请在终端改用不经本机监听的登录方式。";
// The server builds the address from the loopback callback and the code
// challenge the terminal registered; the page follows nothing else.
const LOOPBACK_RECEIPT = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{3,4})\/callback\?receipt=hur_[A-Za-z0-9_-]{43}&state=[A-Za-z0-9_-]{43}$/;
// The same port range the server accepts for the callback (unified-contract.ts).
function loopbackReceipt(value: unknown): value is string {
  const port = typeof value === "string" ? LOOPBACK_RECEIPT.exec(value)?.[1] : undefined;
  return port !== undefined && Number(port) >= 1024 && Number(port) <= 65535;
}

// One confirmation for the member's approved read-only and business access.
// Scopes are shown in two groups; the page never shows any credential, nor the
// two digits the member must read off the terminal. A code carried in the
// address is never put in the field: the server first checks that its terminal
// registered a loopback address, and otherwise the member types the code.
export function UnifiedConfirmClient({ workspaceId, workspaceName, displays, linkCode: initialLinkCode = "" }: {
  workspaceId: string;
  workspaceName: string;
  displays: CapabilityDisplays;
  linkCode?: string;
}) {
  const [userCode, setUserCode] = useState("");
  const [linkCode, setLinkCode] = useState(initialLinkCode);
  const [matchCode, setMatchCode] = useState("");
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
  // A password is kept only while its field is on the page: one the member can
  // no longer see must not come back with the field or go with a confirmation.
  if (!passwordShown && password) setPassword("");

  async function post(body: Record<string, unknown>, code = userCode) {
    const response = await fetch(ENDPOINT, {
      method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store",
      body: JSON.stringify({ workspaceId, userCode: code, ...body }),
    });
    return { ok: response.ok, result: await response.json().catch(() => null) };
  }

  async function run(action: "lookup" | "bind" | "reject") {
    if (pending) return;
    setPending(true);
    setMessage("");
    try {
      if (action === "lookup") {
        const viaLink = linkCode !== "" && userCode === "";
        const { ok, result } = viaLink ? await post({ action, viaLink }, linkCode) : await post({ action });
        if (!ok) {
          if (viaLink) {
            setLinkCode("");
            if (result?.error?.code === "pairing_code_invalid") { setMessage("链接中的配对码不能直接使用。请手动输入终端显示的配对码。"); return; }
          }
          setMessage(messages[result?.error?.code] ?? "暂时无法核对设备，请稍后重试。");
          return;
        }
        const found = result as Pairing;
        if (viaLink) setUserCode(linkCode);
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
        setLinkCode("");
        setMatchCode("");
        setMessage("已拒绝这次登录。原接入批准没有被撤销。");
        return;
      }
      const { ok, result } = await post({
        action, pairingId: pair.pairingId, matchCode,
        ...(sharedId && { sharedConnectionId: sharedId }), ...(businessId && { businessConnectionId: businessId }),
        ...(passwordShown && password && { password }),
      });
      if (!ok) {
        if (result?.error?.code === "password_required") setNeedsPassword(true);
        if (result?.error?.code === "pairing_code_invalid") setMatchCode("");
        setMessage(messages[result?.error?.code] ?? "暂时无法确认设备，请稍后重试。");
        return;
      }
      setPair(null);
      setUserCode("");
      setLinkCode("");
      setMatchCode("");
      // A terminal with a loopback address gets every confirmation, one click
      // or password, back through the browser; one without it polls with the
      // code the member typed.
      if (loopbackReceipt(result?.redirectUri)) {
        setDone("redirecting");
        // Only the loopback address the terminal registered; the server built it.
        window.location.assign(result.redirectUri);
      } else if (result?.redirectUri !== undefined) {
        // Confirmed, but the hand-back address is not one the page follows:
        // the terminal cannot receive its receipt.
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
        <span className="min-w-0"><CapabilityNames ids={row.scopes} labels={displays} />{row.destinationPolicyRef && <span className="block text-xs text-muted-foreground">用途策略：{row.destinationPolicyRef}</span>}</span>
      </label>)}
      <label className="flex items-center gap-2 text-sm">
        <input type="radio" name={title} checked={value === ""} onChange={() => set("")} />这次不绑定
      </label>
    </fieldset>;

  return <div className="space-y-4">
    <h1 className="text-xl font-semibold">确认终端登录</h1>
    <p>当前工作区：{workspaceName}</p>
    <p className="text-sm text-muted-foreground">只确认你刚在自己终端上发起的登录。不要批准别人通过聊天发来的码或链接。本页面不显示任何访问凭据。</p>
    {done === "redirecting" ? <p role="status">已确认，正在交回终端。不要把地址栏内容发给任何人。若终端没有反应，{SIGN_IN_AGAIN}</p>
      : done === "unreachable" ? <p role="status">无法交回终端。{SIGN_IN_AGAIN}</p>
      : done === "bound" ? <p role="status">已确认。请回到终端完成登录；每次操作仍按获批范围和工作区当前设置核验。</p>
      : <form className="space-y-4" onSubmit={event => { event.preventDefault(); void run(pair ? "bind" : "lookup"); }}>
        {linkCode && !pair
          ? <p className="text-sm">已从终端打开的链接带入配对码，请核对设备。</p>
          : <label className="block">终端显示的配对码<Input required autoComplete="off" maxLength={32} disabled={pending || !!pair} value={userCode} onChange={event => setUserCode(event.target.value)} /></label>}
        {pair && <>
          {!pair.callbackRegistered && <p role="alert" className="rounded-md border-2 border-destructive p-3 font-semibold text-destructive">
            这次登录没有经过终端打开的链接，配对码是手动输入的。只有你自己刚在自己的终端上发起登录时才继续；如果配对码是别人发给你的，请点“不授权”。
            这次只能绑定只读访问；业务操作请在终端改用单独的业务终端配对。
          </p>}
          {!pair.sameNetwork && <p role="alert" className="rounded-md border border-destructive p-3 font-medium text-destructive">
            注意：这个浏览器与发起登录的终端不在同一网络。只确认你本人刚在自己终端上发起的登录；如果不是，请点“不授权”。
          </p>}
          <label className="block">终端显示的两位核对数字<Input required autoComplete="off" inputMode="numeric" pattern="[0-9]{2}" maxLength={2} disabled={pending} value={matchCode} onChange={event => setMatchCode(event.target.value.trim())} /></label>
          <dl className="space-y-1 rounded-md border p-3 text-sm">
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
          <Button type="submit" disabled={pending || (!userCode && !linkCode) || (!!pair && (chosen.length === 0 || matchCode.length !== 2 || (passwordShown && !password)))}>
            {pair ? (passwordShown ? "确认登录" : "确认登录（无需密码）") : "核对设备"}
          </Button>
        </div>
      </form>}
  </div>;
}
