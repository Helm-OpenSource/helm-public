"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { memberMcpClientLabel } from "@/lib/member-mcp/client-types";
import { CapabilityNames, type CapabilityDisplays } from "./capability-name";

type Pairing = {
  pairingId: string;
  clientType: string;
  deviceLabel: string;
  requestedAt: string;
  destinationPolicyRef?: string;
  scopes: string[];
};

// One confirmation flow for both device families; only the endpoint and wording differ.
const FAMILIES = {
  shared: {
    endpoint: "/api/settings/ai-device",
    title: "确认共享 AI 设备",
    empty: "没有已批准且尚未配对的共享只读申请。",
    bound: "已确认配对。请返回发起的客户端领取；这不代表已经通过业务权限核验。",
  },
  business: {
    endpoint: "/api/settings/operator-device",
    title: "确认业务操作终端",
    empty: "没有已批准的业务操作终端申请。",
    bound: "已确认配对。请返回发起的终端领取；每次操作仍按获批能力和工作区当前设置核验。",
  },
} as const;

const messages: Record<string, string> = {
  forbidden: "当前工作区、成员身份或申请不匹配。",
  pairing_code_invalid: "配对码无效、已使用或过期。请回到原客户端重试。",
  password_invalid: "登录密码不正确。",
  reauthentication_required: "需要用密码登录后完成设备确认。",
  rate_limited: "尝试次数过多。请按客户端提示稍后重试。",
};

export function AiDeviceConfirmClient({ workspaceId, workspaceName, approved, displays, family = "shared" }: {
  workspaceId: string;
  workspaceName: string;
  approved: { id: string; clientType: string; label: string }[];
  displays: CapabilityDisplays;
  family?: keyof typeof FAMILIES;
}) {
  const copy = FAMILIES[family];
  const [connectionId, setConnectionId] = useState("");
  const [userCode, setUserCode] = useState("");
  const [password, setPassword] = useState("");
  const [pair, setPair] = useState<Pairing | null>(null);
  const [pending, setPending] = useState(false);
  const [bound, setBound] = useState(false);
  const [message, setMessage] = useState("");

  async function submit(reject = false) {
    if (pending) return;
    setPending(true);
    setMessage("");
    try {
      const response = await fetch(copy.endpoint, {
        method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store",
        body: JSON.stringify(pair
          ? { action: reject ? "reject" : "bind", workspaceId, connectionId, userCode, pairingId: pair.pairingId, ...(reject ? {} : { password }) }
          : { action: "lookup", workspaceId, connectionId, userCode }),
      });
      const result = await response.json();
      if (!response.ok) {
        setMessage(messages[result?.error?.code] ?? "暂时无法确认设备，请稍后重试。");
      } else if (pair && reject && result?.status === "cancelled") {
        setPair(null);
        setUserCode("");
        setMessage("已拒绝这次配对。原接入申请没有被撤销。");
      } else if (pair && result?.status === "bound") {
        setBound(true);
        setPair(null);
        setUserCode("");
      } else if (!pair) {
        setPair(result as Pairing);
      } else {
        setMessage("设备状态未确认，请稍后重试。");
      }
    } catch {
      setMessage("暂时无法确认设备，请稍后重试。");
    } finally {
      setPassword("");
      setPending(false);
    }
  }

  return <div className="space-y-4">
    <h1 className="text-xl font-semibold">{copy.title}</h1>
    <p>当前工作区：{workspaceName}</p>
    <p className="text-sm text-muted-foreground">只输入你刚在自己设备上发起的配对码。不要批准别人通过聊天发来的码。本页面不显示任何访问凭据。</p>
    {bound ? <p role="status">{copy.bound}</p>
      : approved.length === 0 ? <p>{copy.empty}<a className="underline" href="/settings/ai-access">返回 AI 接入</a></p>
      : <form className="space-y-4" onSubmit={event => { event.preventDefault(); void submit(); }}>
        <label className="block">已批准的接入
          <select required className="block w-full rounded-md border p-2" disabled={pending || !!pair} value={connectionId} onChange={event => setConnectionId(event.target.value)}>
            <option value="">请选择</option>
            {approved.map(row => <option key={row.id} value={row.id}>{row.label} · {memberMcpClientLabel(row.clientType)}</option>)}
          </select>
        </label>
        <label className="block">设备显示的配对码<Input required autoComplete="off" maxLength={32} disabled={pending || !!pair} value={userCode} onChange={event => setUserCode(event.target.value)} /></label>
        {pair && <>
          <dl className="space-y-1 rounded-md border p-3 text-sm">
            <dt className="font-medium">发起设备（客户端自报）</dt><dd>{pair.deviceLabel} · {memberMcpClientLabel(pair.clientType)}</dd>
            <dt className="font-medium">发起时间</dt><dd><time dateTime={pair.requestedAt}>{new Date(pair.requestedAt).toLocaleString("zh-CN")}</time></dd>
            <dt className="font-medium">获批范围</dt><dd><CapabilityNames ids={pair.scopes} labels={displays} />{pair.destinationPolicyRef && <span className="block text-xs text-muted-foreground">用途策略：{pair.destinationPolicyRef}</span>}</dd>
          </dl>
          {family === "business" && <p role="alert" className="rounded-md border-2 border-destructive p-3 font-semibold text-destructive">
            配对码是手动输入的，确认后该终端可以执行业务操作。只有你自己刚在自己的终端上发起时才继续；别人发给你的，请点“不授权”。
          </p>}
          <label className="block">重新输入登录密码<Input required type="password" autoComplete="current-password" maxLength={256} value={password} onChange={event => setPassword(event.target.value)} /></label>
        </>}
        <p role="status" className="text-sm">{message}</p>
        <div className="flex gap-2">
          {pair && <Button type="button" variant="outline" disabled={pending} onClick={() => { void submit(true); }}>不授权</Button>}
          <Button type="submit" disabled={pending || !connectionId || !userCode || (!!pair && !password)}>{pair ? "确认配对" : "核对设备"}</Button>
        </div>
      </form>}
  </div>;
}
