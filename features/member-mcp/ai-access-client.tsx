"use client";
import { Modal } from "antd";
import { Fragment, useCallback, useEffect, useRef, useState, useTransition } from "react";
import { Button } from "@/components/ui/antd-action-button";
import { Input } from "@/components/ui/input";
import {
  BUSINESS_ACTION_RESOURCE, MEMBER_COLLABORATION_RESOURCE, SHARED_BUSINESS_READ_RESOURCE,
} from "@/lib/ai-device/access-contract";
import { SHARED_CAPABILITY_LABELS, type CapabilityCatalogEntry } from "@/lib/member-mcp/capability-catalog";
import {
  OPERATOR_CLI_CLIENT_TYPE, memberMcpClientLabel as clientLabel, type MemberMcpClientType,
} from "@/lib/member-mcp/client-types";
import { CapabilityName, CapabilityNames, type CapabilityDisplays } from "./capability-name";

type Connection = {
  id: string;
  userId: string;
  clientType: string;
  deviceLabel: string;
  resourceType: string;
  destinationPolicyRef: string | null;
  scopes: string[];
  status: string | null;
  requestedAt: string;
  decisionReason: string | null;
  claimDeadlineAt: string | null;
  tokenPrefix: string | null;
  expiresAt: string | null;
  lastUsedAt: string | null;
  lastClientName: string | null;
  lastFailureCode: string | null;
  memberName?: string | null;
  memberEmail?: string | null;
  externalMemberScope?: string | null;
};

type Overview = {
  runtimeEnabled: boolean;
  approvedClients: MemberMcpClientType[];
  // Without it the workspace serves reads only, so the form offers no write option.
  writeEnabled?: boolean;
  sharedApprovedClients: MemberMcpClientType[];
  sharedDevicePairingAvailable?: boolean;
  endpointPath: string;
  viewerUserId: string;
  // Present only while the operator terminal channel and the workspace policy are on.
  businessAction: { capabilities: string[] } | null;
  capabilityCatalog?: { business: CapabilityCatalogEntry[]; shared: CapabilityCatalogEntry[] };
  // Names and descriptions of every capability on this page, resolved for the viewer.
  capabilityDisplays?: CapabilityDisplays;
  // Live operator terminal sessions: connection id to session end.
  businessSessions: Record<string, string>;
  ownBusinessSessionRefs?: Record<string, string>;
  ownBusinessSessionReceipts?: Array<{ receiptRef: string; endedAt: string }>;
  mine: Connection[];
  approvable: { scope: "none" | "group" | "workspace"; connections: Connection[] };
  canManageApprovers: boolean;
  grants: Array<{ id: string; approverName: string | null; approverEmail: string | null; groupTag: string; grantedAt: string }> | null;
  groupTags: Array<{ groupTag: string; members: number }> | null;
  members: Array<{ userId: string; name: string | null; email: string | null; title: string | null }> | null;
  needsHuman: {
    total: number;
    rows: Array<{
      inboxRef: string;
      memberName: string | null;
      promptRef: string;
      kind: string;
      status: string;
      outcomeCode: string | null;
      attempts: number;
      receivedAt: string;
      unverifiedReason: string | null;
    }>;
  } | null;
};

const STATUS_LABELS: Record<string, string> = {
  requested: "待审批",
  approved: "已批准，待领取",
  claim_expired: "领取已过期",
  membership_changed: "成员期已变更，需重新申请",
  active: "使用中",
  expired: "已过期",
  rejected: "已驳回",
  revoked: "已吊销",
};

const ERROR_LABELS: Record<string, string> = {
  RUNTIME_DISABLED: "本工作区尚未开启 AI 工具接入。",
  CLIENT_NOT_APPROVED: "该客户端不在本工作区的许可名单内。",
  WRITE_NOT_ENABLED: "本工作区没有开放写入，只能申请或批准只读接入。",
  INVALID_INPUT: "输入不符合要求。",
  TOO_MANY_OPEN: "你的在用和待批接入已达上限（5 个），请先吊销不用的。",
  NOT_FOUND: "记录不存在。",
  FORBIDDEN: "你没有这项操作的权限。",
  STATE_CONFLICT: "状态已变化，请刷新后重试。",
};

const SCOPE_LABELS: Record<string, string> = {
  "member:brief:read": "读简报",
  "member:prompt:read": "读提问",
  "member:signal:write": "写工作信号",
  "member:report:write": "写现场报告",
  "member:prompt:respond": "回应提问",
  "member:task:read": "读派给我的任务",
  "member:task:receipt": "回报任务进展",
  ...SHARED_CAPABILITY_LABELS,
};

const RESPONSE_KIND_LABELS: Record<string, string> = {
  acknowledge: "已知悉",
  refuse: "拒绝",
  pause: "暂停",
  appeal: "申诉",
  progress_report: "进展汇报",
  free_text_answer: "回答",
};

const INBOX_STATUS_LABELS: Record<string, string> = {
  received: "已收到、待登记",
  held: "暂缓（待人工）",
  registered: "已登记",
  rejected: "未能登记",
};

const FIXED_DISPLAYS: CapabilityDisplays = Object.fromEntries(
  Object.entries(SCOPE_LABELS).map(([id, label]) => [id, { label }]),
);

function time(value: string | null) {
  return value ? new Date(value).toLocaleString("zh-CN", { hour12: false }) : "—";
}

async function post(body: Record<string, unknown>) {
  const response = await fetch("/api/settings/member-agent-connections", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(ERROR_LABELS[data?.error] ?? "操作失败，请稍后重试。");
  return data;
}

function setupSnippets(url: string, clientType: string) {
  if (clientType === "claude_code") {
    return `export HELM_MEMBER_TOKEN=<上面的令牌>\nclaude mcp add --transport http helm ${url} --header "Authorization: Bearer $HELM_MEMBER_TOKEN"`;
  }
  if (clientType === "codex") {
    return `# ~/.codex/config.toml（示例，字段以 Codex 当前版本文档为准）\n[mcp_servers.helm]\nurl = "${url}"\nbearer_token_env_var = "HELM_MEMBER_TOKEN"\n\n# 再在终端里：export HELM_MEMBER_TOKEN=<上面的令牌>`;
  }
  return `{\n  "mcpServers": {\n    "helm": {\n      "url": "${url}",\n      "headers": { "Authorization": "Bearer <上面的令牌>" }\n    }\n  }\n}`;
}

type SessionEndSelection = { connectionId: string; label: string; sessionRef: string; error?: string };

export function AiAccessClient() {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [message, setMessage] = useState("");
  const [pending, startTransition] = useTransition();
  const [clientType, setClientType] = useState<string>("");
  const [deviceLabel, setDeviceLabel] = useState("");
  const deviceNameInput = useRef<HTMLInputElement>(null);
  const [purpose, setPurpose] = useState<string>(MEMBER_COLLABORATION_RESOURCE);
  const [sharedScopes, setSharedScopes] = useState<string[]>(["identity.read"]);
  const [businessScopes, setBusinessScopes] = useState<string[]>([]);
  const [includeWrite, setIncludeWrite] = useState(false);
  const [includeTasks, setIncludeTasks] = useState(false);
  const [claimed, setClaimed] = useState<{ token: string; clientType: string } | null>(null);
  const [grantUser, setGrantUser] = useState("");
  const [grantTag, setGrantTag] = useState("");
  const [endingSession, setEndingSession] = useState<SessionEndSelection | null>(null);


  const fetchOverview = useCallback(async (): Promise<Overview | null> => {
    const response = await fetch("/api/settings/member-agent-connections", { cache: "no-store" });
    return response.ok ? ((await response.json()) as Overview) : null;
  }, []);
  const load = useCallback(async () => {
    const next = await fetchOverview();
    if (next) setOverview(next);
  }, [fetchOverview]);
  useEffect(() => {
    let cancelled = false;
    void fetchOverview().then(next => { if (!cancelled && next) setOverview(next); });
    return () => { cancelled = true; };
  }, [fetchOverview]);

  const run = (body: Record<string, unknown>, done?: (data: Record<string, unknown>) => void) =>
    startTransition(async () => {
      setMessage("");
      try {
        const data = await post(body);
        done?.(data);
        await load();
      } catch (error) {
        setMessage(error instanceof Error ? error.message : "操作失败");
      }
    });

  const confirmOwnSessionEnd = (selection: SessionEndSelection) => startTransition(async () => {
    const { connectionId, sessionRef } = selection;
    setMessage("");
    try {
      const data = await post({ action: "end_own_session", connectionId, sessionRef });
      setEndingSession(null);
      setMessage(`已结束会话，原批准保留。回执 ${String(data.receiptRef)}`);
    } catch (error) {
      setEndingSession({ ...selection, error: error instanceof Error ? error.message : "操作失败" });
    }
    setOverview(current => {
      if (current?.ownBusinessSessionRefs?.[connectionId] !== sessionRef) return current;
      const refs = { ...current.ownBusinessSessionRefs };
      delete refs[connectionId];
      return { ...current, ownBusinessSessionRefs: refs };
    });
    // Keep the old selection discarded even when the overview is unavailable.
    await load().catch(() => {});
  });

  if (!overview) return <p>加载中…</p>;
  const endpoint = typeof window === "undefined" ? overview.endpointPath : `${window.location.origin}${overview.endpointPath}`;
  const approvers = overview.approvable.connections;
  const sharedClients = overview.sharedApprovedClients ?? [];
  const shared = purpose === SHARED_BUSINESS_READ_RESOURCE;
  const business = purpose === BUSINESS_ACTION_RESOURCE;
  const requestClients: readonly string[] = business ? [OPERATOR_CLI_CLIENT_TYPE] : shared ? sharedClients : overview.approvedClients;
  // The operator terminal has its own switch and policy, independent of the AI client allowlist.
  const requestOpen = business ? overview.businessAction !== null : overview.runtimeEnabled;
  const sessions = overview.businessSessions ?? {};
  const catalog = overview.capabilityCatalog;
  const displays: CapabilityDisplays = {
    ...FIXED_DISPLAYS,
    ...Object.fromEntries([...(catalog?.business ?? []), ...(catalog?.shared ?? [])].map(({ id, label }) => [id, { label }])),
    ...overview.capabilityDisplays,
  };
  const resetRequestScopes = () => {
    setSharedScopes(["identity.read"]);
    setBusinessScopes([]);
    setIncludeWrite(false);
    setIncludeTasks(false);
  };
  const startRequest = (resource: typeof BUSINESS_ACTION_RESOURCE | typeof SHARED_BUSINESS_READ_RESOURCE, id: string) => {
    resetRequestScopes();
    setPurpose(resource);
    if (resource === BUSINESS_ACTION_RESOURCE) {
      setClientType(OPERATOR_CLI_CLIENT_TYPE);
      setBusinessScopes([id]);
    } else {
      setClientType(previous => sharedClients.includes(previous as MemberMcpClientType) ? previous : "");
      setSharedScopes([id]);
    }
    requestAnimationFrame(() => deviceNameInput.current?.focus());
  };
  const endSession = (row: Connection) => sessions[row.id]
    ? <Button size="sm" variant="outline" disabled={pending} onClick={() => run({ action: "end_session", connectionId: row.id }, () => setMessage("已结束终端会话；批准仍然有效，可用口令重新配对。"))}>结束会话</Button>
    : null;

  return <div className="min-w-0 max-w-4xl space-y-8">
    <header className="space-y-2">
      <h1 className="text-xl font-semibold">AI 工具接入</h1>
      <p className="text-sm text-muted-foreground">用你自己的 Codex、QwenWork、Claude Code 或 WorkBuddy 连接 CAIO：读取你的简报和 CAIO 发给你的提问。AI 工具接入只读，不会替你做任何审批、发送或执行。一台设备一个令牌，由 owner 或你的主管批准后，由你本人领取，令牌只显示一次、30 天有效。</p>
      {overview.businessAction && <p className="text-sm text-muted-foreground">业务操作终端只能办理已批准的能力；需要审批或确认的事项，仍由有权限的人完成。</p>}
      <p className="text-sm text-muted-foreground">标注“境外”的工具由境外厂商处理数据：使用时 CAIO 发给你的提问摘要会传到境外。批准前请确认该同事的岗位适合使用。</p>
      <p className="text-sm text-muted-foreground">派给你的任务也可以在网页上看：<a className="underline" href="/caio/my-work">我的 CAIO 任务</a>。</p>
      {!overview.runtimeEnabled && <p className="text-sm text-[color:var(--status-warning-text)]">本工作区尚未开启 AI 工具接入，可以查看记录，但暂时不能申请或使用。</p>}
    </header>

    <p role="status" className="text-sm">{message}</p>

    {endingSession && <Modal open title="确认结束本人终端会话" footer={null}
      closable={!pending} keyboard={!pending} maskClosable={false} onCancel={() => setEndingSession(null)}>
      <section className="space-y-2" aria-label="确认结束本人终端会话">
        <p>结束「{endingSession.label}」当前会话。原批准会保留，{overview.businessAction
          ? "可使用本人密码重新配对。"
          : "业务操作终端通道开启后可使用本人密码重新配对。"}</p>
        <p>连接引用 <code className="break-all">{endingSession.connectionId}</code></p>
        {endingSession.error && <p role="alert">{endingSession.error} 请关闭窗口，从列表重新选择会话。</p>}
        <div className="flex gap-2">
          <Button variant="outline" disabled={pending} onClick={() => setEndingSession(null)}>{endingSession.error ? "关闭" : "取消"}</Button>
          <Button disabled={pending || Boolean(endingSession.error)} onClick={() => confirmOwnSessionEnd(endingSession)}>确认结束</Button>
        </div>
      </section>
    </Modal>}

    {claimed && <div className="space-y-2 rounded border border-[color:var(--status-warning-border)] p-4">
      <p className="font-medium">令牌只显示这一次。关闭后无法找回；不要贴到群聊、工单或日志里。</p>
      <textarea aria-label="接入令牌" readOnly value={claimed.token} className="w-full border p-2 font-mono text-xs" rows={2} />
      <p className="text-sm">接入方式（{clientLabel(claimed.clientType)}）：</p>
      <pre className="overflow-x-auto whitespace-pre-wrap rounded bg-muted p-3 text-xs">{setupSnippets(endpoint, claimed.clientType)}</pre>
      <Button type="button" variant="outline" onClick={() => setClaimed(null)}>我已保存，清除显示</Button>
    </div>}

    <section className="space-y-3">
      <h2 className="text-lg font-medium">我的接入</h2>
      {catalog && (catalog.business.length > 0 || catalog.shared.length > 0) && (
        <section aria-labelledby="own-capability-heading" className="space-y-3 border-b border-[color:var(--border)] pb-4">
          <h3 id="own-capability-heading" className="font-medium">本工作区可申请能力</h3>
          <p className="text-sm text-muted-foreground">状态仅反映本人的申请与批准记录。使用时仍需对应接入、凭据和业务权限。</p>
          <CapabilityList title="共享业务（只读）" entries={catalog.shared} displays={displays} disabled={pending}
            onRequest={(id) => startRequest(SHARED_BUSINESS_READ_RESOURCE, id)} />
          <CapabilityList title="业务操作终端" entries={catalog.business} displays={displays} disabled={pending}
            onRequest={(id) => startRequest(BUSINESS_ACTION_RESOURCE, id)} />
        </section>
      )}
      <form className="flex flex-wrap items-end gap-3" onSubmit={event => {
        event.preventDefault();
        if (!requestClients.some(value => value === clientType)) return;
        run({
          action: "request", clientType, deviceLabel,
          ...(business ? { resourceType: BUSINESS_ACTION_RESOURCE, scopeIds: businessScopes }
            : shared ? { resourceType: SHARED_BUSINESS_READ_RESOURCE, scopeIds: sharedScopes }
            : { includeWrite, includeTasks }),
        }, () => {
          setDeviceLabel("");
          resetRequestScopes();
          setMessage("已提交申请，等待批准。");
        });
      }}>
        {(purpose !== MEMBER_COLLABORATION_RESOURCE || sharedClients.length > 0 || overview.businessAction) && <label className="text-sm">接入用途
          <select className="block border p-2" value={purpose} onChange={event => {
            resetRequestScopes();
            setPurpose(event.target.value);
            setClientType(event.target.value === BUSINESS_ACTION_RESOURCE ? OPERATOR_CLI_CLIENT_TYPE : "");
          }} disabled={(!overview.runtimeEnabled && !overview.businessAction) || pending}>
            <option value={MEMBER_COLLABORATION_RESOURCE}>成员协作</option>
            <option value={SHARED_BUSINESS_READ_RESOURCE} disabled={sharedClients.length === 0}>共享业务（只读）</option>
            {overview.businessAction && <option value={BUSINESS_ACTION_RESOURCE}>业务操作终端</option>}
          </select>
        </label>}
        <label className="text-sm">客户端<select className="block border p-2" value={clientType} onChange={event => setClientType(event.target.value)} required disabled={!requestOpen || pending}>
          <option value="">请选择</option>
          {requestClients.map(value => <option key={value} value={value}>{clientLabel(value)}</option>)}
        </select></label>
        <label className="text-sm">设备名称<Input ref={deviceNameInput} value={deviceLabel} onChange={event => setDeviceLabel(event.target.value)} placeholder="例如：办公室 MacBook" minLength={2} maxLength={80} required disabled={!requestOpen || pending} /></label>
        {business ? <fieldset className="space-y-1 text-sm" disabled={!requestOpen || pending}>
          <legend>申请能力（由他人审批，本人不能批准自己的申请）</legend>
          {(overview.businessAction?.capabilities ?? []).map(capability => <label className="flex items-start gap-2" key={capability}>
            <input type="checkbox" className="mt-1" checked={businessScopes.includes(capability)} onChange={event => {
              const checked = event.target.checked;
              setBusinessScopes(previous => checked ? [...previous, capability] : previous.filter(value => value !== capability));
            }} /><CapabilityName id={capability} labels={displays} />
          </label>)}
        </fieldset> : shared ? <fieldset className="space-y-1 text-sm" disabled={!overview.runtimeEnabled || pending || !sharedClients.length}>
          <legend>申请只读能力（不改变已有业务权限）</legend>
          {/* Only what this workspace offers now; a workspace-gated scope disappears when its policy entry is removed. */}
          {(overview.capabilityCatalog?.shared ?? []).map(({ id: scope }) => <label className="flex items-start gap-2" key={scope}>
            <input type="checkbox" className="mt-1" checked={sharedScopes.includes(scope)} onChange={event => {
              const checked = event.target.checked;
              setSharedScopes(previous => checked ? [...previous, scope] : previous.filter(value => value !== scope));
            }} /><CapabilityName id={scope} labels={displays} />
          </label>)}
        </fieldset> : <>
        {overview.writeEnabled && <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={includeWrite} onChange={event => setIncludeWrite(event.target.checked)} disabled={!overview.runtimeEnabled || pending} />同时申请写入（提交工作信号、现场报告与回应 CAIO 提问；信号与报告只作为待审阅的候选）</label>}
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={includeTasks} onChange={event => setIncludeTasks(event.target.checked)} disabled={!overview.runtimeEnabled || pending} />{overview.writeEnabled ? "同时申请任务（查看一把手派给我的工作包并回报进展；回报只作为待审阅的候选，不会关闭任务）" : "同时申请任务（只能查看一把手派给我的工作包）"}</label>
        </>}
        <Button type="submit" disabled={!requestOpen || pending || !requestClients.some(value => value === clientType) || (shared && !sharedScopes.length) || (business && !businessScopes.length)}>申请接入</Button>
      </form>
      <ConnectionTable own rows={overview.mine} displays={displays} sessions={sessions} actions={row => <>
        {row.status === "approved" && row.resourceType === BUSINESS_ACTION_RESOURCE && (overview.businessAction
          ? <a className="text-sm underline" href="/operator-device">确认设备配对</a>
          : <span className="text-sm text-muted-foreground">已批准；暂不能配对</span>)}
        {row.resourceType === BUSINESS_ACTION_RESOURCE && overview.ownBusinessSessionRefs?.[row.id] &&
          <Button size="sm" variant="outline" disabled={pending} onClick={() => {
            const sessionRef = overview.ownBusinessSessionRefs?.[row.id];
            if (sessionRef) setEndingSession({ connectionId: row.id, label: row.deviceLabel, sessionRef });
          }}>结束会话</Button>}
        {row.status === "approved" && row.resourceType !== BUSINESS_ACTION_RESOURCE && (row.resourceType === SHARED_BUSINESS_READ_RESOURCE
          ? overview.sharedDevicePairingAvailable
            ? <a className="text-sm underline" href="/ai-device">确认设备配对</a>
            : <span className="text-sm text-muted-foreground">已批准；暂不能配对</span>
          : (row.resourceType === MEMBER_COLLABORATION_RESOURCE || row.resourceType === undefined) && <Button size="sm" disabled={pending} onClick={() => run({ action: "claim", connectionId: row.id }, data => setClaimed({ token: String(data.token), clientType: row.clientType }))}>领取令牌</Button>)}
        {["requested", "approved", "active", "membership_changed"].includes(row.status ?? "") && <Button size="sm" variant="outline" disabled={pending} onClick={() => run({ action: "revoke", connectionId: row.id })}>吊销</Button>}
      </>} />
    </section>

    {!!overview.ownBusinessSessionReceipts?.length && <section className="space-y-2">
      <h2 className="text-lg font-medium">本人终端会话结束回执</h2>
      <ul className="space-y-1 text-sm">
        {overview.ownBusinessSessionReceipts.map(receipt => <li key={receipt.receiptRef}>
          <time dateTime={receipt.endedAt}>{new Date(receipt.endedAt).toLocaleString()}</time>{" "}
          <code>{receipt.receiptRef}</code>
        </li>)}
      </ul>
    </section>}

    {overview.approvable.scope !== "none" && <section className="space-y-3">
      <h2 className="text-lg font-medium">审批{overview.approvable.scope === "group" ? "（本组同事）" : "（全体成员）"}</h2>
      <ConnectionTable showMember rows={approvers} displays={displays} sessions={sessions} actions={row => <>
        {row.status === "requested" && row.resourceType === BUSINESS_ACTION_RESOURCE && row.userId === overview.viewerUserId
          ? <span className="text-sm text-muted-foreground">本人申请，须由他人审批</span>
          : row.status === "requested" && <>
          <Button size="sm" disabled={pending} onClick={() => run({ action: "approve", connectionId: row.id })}>批准</Button>
          <Button size="sm" variant="outline" disabled={pending} onClick={() => run({ action: "reject", connectionId: row.id })}>驳回</Button>
        </>}
        {row.resourceType === BUSINESS_ACTION_RESOURCE && row.userId !== overview.viewerUserId && endSession(row)}
        {["approved", "active"].includes(row.status ?? "") && <Button size="sm" variant="outline" disabled={pending} onClick={() => run({ action: "revoke", connectionId: row.id })}>吊销</Button>}
      </>} />
    </section>}

    {overview.needsHuman && <section className="space-y-3">
      <h2 className="text-lg font-medium">待人工处理的回应（{overview.needsHuman.total}）</h2>
      <p className="text-sm text-muted-foreground">后台没能自动登记的回应。拒绝、暂停、申诉永远不会被丢弃，会一直保留到能够登记为止。</p>
      <p className="rounded border border-[color:var(--status-warning-border)] bg-[color:var(--status-warning-bg)] px-3 py-2 text-sm text-[color:var(--status-warning-text)]" data-member-taint="untrusted" data-evaluation-use-prohibited="true">不可信内容 · 禁止用于任何评价：理由由同事本人填写，未经核实。拒绝、暂停、申诉以及不回应，永远不作为对任何人的负面信号。</p>
      {overview.needsHuman.rows.length === 0 ? <p className="text-sm text-muted-foreground">暂无。</p> : <table className="w-full text-sm"><thead><tr className="text-left"><th>成员</th><th>提问</th><th>回应</th><th>状态</th><th>原因码</th><th>收到时间</th></tr></thead><tbody>
        {overview.needsHuman.rows.map(row => <tr key={row.inboxRef} className="border-t align-top">
          <td>{row.memberName ?? "—"}</td>
          <td className="font-mono text-xs">{row.promptRef}</td>
          <td>{RESPONSE_KIND_LABELS[row.kind] ?? row.kind}{row.unverifiedReason && <div className="mt-1 text-xs"><span className="mr-1 rounded border border-[color:var(--status-warning-border)] px-1 text-[color:var(--status-warning-text)]" data-member-taint="untrusted">不可信·禁止用于评价</span>{row.unverifiedReason}</div>}</td>
          <td>{INBOX_STATUS_LABELS[row.status] ?? row.status}</td>
          <td className="font-mono text-xs">{row.outcomeCode ?? "—"}（{row.attempts} 次）</td>
          <td>{time(row.receivedAt)}</td>
        </tr>)}
      </tbody></table>}
    </section>}

    {overview.canManageApprovers && <section className="space-y-3">
      <h2 className="text-lg font-medium">主管审批权</h2>
      <p className="text-sm text-muted-foreground">指定某位成员可以批准某个分组（groupTag）同事的接入申请。owner 与管理员本来就可以批准所有人。</p>
      <form className="flex flex-wrap items-end gap-3" onSubmit={event => {
        event.preventDefault();
        run({ action: "grant_approver", approverUserId: grantUser, groupTag: grantTag }, () => { setGrantUser(""); setMessage("已指定。"); });
      }}>
        <label className="text-sm">主管<select className="block border p-2" value={grantUser} onChange={event => setGrantUser(event.target.value)} required disabled={pending}>
          <option value="">请选择</option>
          {(overview.members ?? []).map(member => <option key={member.userId} value={member.userId}>{member.name ?? member.email ?? member.userId}{member.title ? ` · ${member.title}` : ""}</option>)}
        </select></label>
        <label className="text-sm">分组<select className="block border p-2" value={grantTag} onChange={event => setGrantTag(event.target.value)} required disabled={pending}>
          <option value="">请选择</option>
          {(overview.groupTags ?? []).map(tag => <option key={tag.groupTag} value={tag.groupTag}>{tag.groupTag}（{tag.members} 人）</option>)}
        </select></label>
        <Button type="submit" disabled={pending || !grantTag || !grantUser}>指定</Button>
      </form>
      <table className="w-full text-sm"><thead><tr className="text-left"><th>主管</th><th>分组</th><th>指定时间</th><th /></tr></thead><tbody>
        {(overview.grants ?? []).map(grant => <tr key={grant.id} className="border-t"><td>{grant.approverName ?? grant.approverEmail ?? "—"}</td><td>{grant.groupTag}</td><td>{time(grant.grantedAt)}</td>
          <td><Button size="sm" variant="outline" disabled={pending} onClick={() => run({ action: "revoke_approver", grantId: grant.id })}>撤销</Button></td></tr>)}
      </tbody></table>
    </section>}
  </div>;
}

const CAPABILITY_STATE_LABELS = {
  unapproved: "未授权",
  pending: "审批中",
  approved: "已批准",
} as const;

const CAPABILITY_STATE_STYLES = {
  unapproved: "theme-surface-chip text-muted-foreground ring-[color:var(--border)]",
  pending: "bg-[color:var(--status-warning-bg)] text-[color:var(--status-warning-text)] ring-[color:var(--status-warning-border)]",
  approved: "bg-[color:var(--status-success-bg)] text-[color:var(--status-success-text)] ring-[color:var(--status-success-border)]",
} as const;

function CapabilityList({ title, entries, displays, disabled, onRequest }: {
  title: string;
  entries: CapabilityCatalogEntry[];
  displays: CapabilityDisplays;
  disabled: boolean;
  onRequest: (id: string) => void;
}) {
  if (entries.length === 0) return null;

  return <div className="space-y-1">
    <h4 className="text-sm font-medium">{title}</h4>
    <ul className="divide-y divide-[color:var(--border)]">
      {entries.map(({ id, label, state }) => (
        <li key={id} className="grid min-h-12 grid-cols-[minmax(0,1fr)_4.5rem_4rem] items-center gap-x-2 py-2 text-sm sm:grid-cols-[minmax(0,1fr)_7rem_6rem] sm:gap-x-3">
          <span className={`min-w-0 [overflow-wrap:anywhere] ${state === "approved" ? "" : "text-muted-foreground"}`}><CapabilityName id={id} labels={displays} /></span>
          <span className={`justify-self-start whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ring-1 ${CAPABILITY_STATE_STYLES[state]}`}>{CAPABILITY_STATE_LABELS[state]}</span>
          {state === "unapproved" && <Button type="button" size="sm" className="justify-self-start min-h-8" disabled={disabled}
            aria-label={`申请${label}`} onClick={() => onRequest(id)}>去申请</Button>}
        </li>
      ))}
    </ul>
  </div>;
}

const CONNECTION_CELL = "px-3 py-2.5 [overflow-wrap:anywhere]";

export function ConnectionTable({ rows, actions, displays, showMember = false, sessions = {}, own = false }: {
  rows: Connection[];
  displays: CapabilityDisplays;
  actions: (row: Connection) => React.ReactNode;
  showMember?: boolean;
  sessions?: Record<string, string>;
  own?: boolean;
}) {
  if (rows.length === 0) return <p className="text-sm text-muted-foreground">暂无记录。</p>;
  const ownCell = own ? `block px-3 py-1 md:table-cell md:py-2.5 [overflow-wrap:anywhere]` : CONNECTION_CELL;
  const narrowLabel = (label: string) => own ? <span className="md:hidden">{label}：</span> : null;
  return <div role="region" aria-label={showMember ? "接入审批记录" : "本人接入记录"} tabIndex={0}
    className="max-w-full min-w-0 overflow-x-auto rounded-xl border border-[color:var(--border)] focus-visible:outline focus-visible:outline-[color:var(--ring)]">
    <table className={`w-full table-fixed text-left text-sm ${own ? "block md:table md:min-w-[48rem]" : showMember ? "min-w-[56rem]" : "min-w-[48rem]"}`}>
      <thead className={`bg-[color:var(--surface-subtle)] text-muted-foreground ${own ? "hidden md:table-header-group" : ""}`}>
        <tr>
          {showMember && <th scope="col" className="w-28 px-3 py-2 font-medium">成员</th>}
          <th scope="col" className="w-24 px-3 py-2 font-medium">客户端</th>
          <th scope="col" className="px-3 py-2 font-medium">设备</th>
          <th scope="col" className="w-28 px-3 py-2 font-medium">状态</th>
          <th scope="col" className="w-24 px-3 py-2 font-medium">申请时间</th>
          <th scope="col" className="w-24 px-3 py-2 font-medium">到期</th>
          <th scope="col" className="w-24 px-3 py-2 font-medium">最近使用</th>
          <th scope="col" className="w-36 px-3 py-2 font-medium">操作</th>
        </tr>
      </thead>
      <tbody className={own ? "block space-y-3 md:table-row-group md:space-y-0" : undefined}>{rows.map(row => <Fragment key={row.id}><tr className={`border-t border-[color:var(--border)] align-top ${own ? "block py-2 md:table-row md:py-0" : ""}`}>
        {showMember && <td className={CONNECTION_CELL}>{row.memberName ?? row.memberEmail ?? "—"}
          {row.externalMemberScope && <div className="text-xs text-muted-foreground">外部成员 · {row.externalMemberScope}</div>}
        </td>}
        <td className={ownCell}>{narrowLabel("客户端")}{clientLabel(row.clientType)}</td>
        <td className={ownCell}>{narrowLabel("设备")}{row.deviceLabel}{row.tokenPrefix && <div className="font-mono text-xs text-muted-foreground">{row.tokenPrefix}…</div>}
          {row.resourceType === SHARED_BUSINESS_READ_RESOURCE && <div className="text-xs text-muted-foreground">共享业务（只读）{row.destinationPolicyRef && ` · 用途策略：${row.destinationPolicyRef}`}</div>}
          {own && row.resourceType === BUSINESS_ACTION_RESOURCE && <div className="text-xs text-muted-foreground">
            连接引用 <code className="break-all">{row.id}</code>
          </div>}
          {sessions[row.id] && <div className="text-xs text-muted-foreground">终端会话至 {time(sessions[row.id] ?? null)}</div>}
        </td>
        <td className={ownCell}>{narrowLabel("状态")}{row.resourceType === BUSINESS_ACTION_RESOURCE && row.status === "approved" ? "已批准" : STATUS_LABELS[row.status ?? ""] ?? row.status ?? "未知"}
          {row.status === "approved" && <div className="text-xs text-muted-foreground">{row.resourceType === BUSINESS_ACTION_RESOURCE ? "批准有效至" : "领取截止"} {time(row.claimDeadlineAt)}</div>}</td>
        <td className={ownCell}>{narrowLabel("申请时间")}{time(row.requestedAt)}</td>
        <td className={ownCell}>{narrowLabel("到期")}{time(row.expiresAt)}</td>
        <td className={ownCell}>{narrowLabel("最近使用")}{time(row.lastUsedAt)}{row.lastClientName && <div className="text-xs text-muted-foreground">{row.lastClientName}</div>}</td>
        <td className={ownCell}><div className="flex flex-wrap items-center gap-2">{actions(row)}</div></td>
      </tr>
        {/* Its own full-width row: the names and descriptions do not fit the device column. */}
        {row.scopes.length > 0 && <tr className={own ? "block md:table-row" : undefined}>
          <td colSpan={showMember ? 8 : 7} className={`px-3 pb-3 ${own ? "block md:table-cell" : ""}`}>
            <details open={row.status === "requested" || row.scopes.length <= 3}>
              <summary className="cursor-pointer text-xs text-muted-foreground">能力（{row.scopes.length} 项）</summary>
              <CapabilityNames ids={row.scopes} labels={displays} />
            </details>
          </td>
        </tr>}
      </Fragment>)}</tbody>
    </table>
  </div>;
}
