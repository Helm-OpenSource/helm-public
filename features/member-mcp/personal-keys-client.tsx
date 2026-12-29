"use client";
import { Modal } from "antd";
import { useCallback, useEffect, useState, useTransition } from "react";
import { Button } from "@/components/ui/antd-action-button";
import { Input } from "@/components/ui/input";
import { CapabilityName, CapabilityNames, type CapabilityDisplays } from "./capability-name";
import { memberMcpClientLabel, type MemberMcpClientType } from "@/lib/member-mcp/client-types";
import { isPersonalKeyScope } from "@/lib/ai-device/personal-key-scopes";

type Key = {
  id: string; label: string; prefix: string; clientType: string; scopes: string[];
  state: "active" | "suspended" | "source_ended" | "expired" | "revoked";
  issuedAt: string; expiresAt: string; lastUsedAt: string | null; revokedAt: string | null; hostBound: boolean;
};
type Source = { id: string; clientType: string; deviceLabel: string; scopes: string[] };
type Listing = { keys: Key[]; sources: Source[]; maxActive: number };

const STATE_LABELS: Record<Key["state"], string> = { active: "可用", suspended: "暂停（成员或口令状态已变）", source_ended: "来源已失效（请重新生成）", expired: "已过期", revoked: "已吊销" };
const ERROR_LABELS: Record<string, string> = {
  key_limit: "每人最多 2 把可用密钥，请先吊销不用的。",
  password_invalid: "密码不正确。",
  reauthentication_required: "请用密码重新登录后再生成密钥。",
  scope_exceeded: "所选范围超出该批准，或包含不允许的范围。",
  forbidden: "该批准当前不能用来生成密钥。",
  rate_limited: "尝试过于频繁，请稍后再试。",
  state_conflict: "状态已变化，请刷新后重试。",
};
const time = (value: string | null) => value ? new Date(value).toLocaleString("zh-CN") : "—";

async function post<T>(body: unknown): Promise<T> {
  const response = await fetch("/api/settings/personal-keys", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(ERROR_LABELS[data?.error?.code] ?? "操作失败，请稍后重试。");
  return data as T;
}

export function PersonalKeysClient({ displays }: { displays: CapabilityDisplays }) {
  const [listing, setListing] = useState<Listing | null>(null);
  const [message, setMessage] = useState("");
  const [shown, setShown] = useState<{ key: string; prefix: string } | null>(null);
  const [revoking, setRevoking] = useState<Key | null>(null);
  const [form, setForm] = useState({ sourceConnectionId: "", scopeIds: [] as string[], ttlDays: 30, label: "", password: "" });
  const [pending, startTransition] = useTransition();

  const fetchListing = useCallback(() => post<Listing>({ action: "list" }), []);
  const load = useCallback(async () => {
    try { setListing(await fetchListing()); } catch (error) { setMessage((error as Error).message); }
  }, [fetchListing]);
  useEffect(() => {
    let cancelled = false;
    fetchListing().then(
      (next) => { if (!cancelled) setListing(next); },
      (error: Error) => { if (!cancelled) setMessage(error.message); },
    );
    return () => { cancelled = true; };
  }, [fetchListing]);

  const source = listing?.sources.find((row) => row.id === form.sourceConnectionId);
  const generate = () => startTransition(async () => {
    try {
      const created = await post<{ key: string; prefix: string }>({ action: "generate", ...form });
      setShown({ key: created.key, prefix: created.prefix });
      setForm((current) => ({ ...current, password: "", label: "", scopeIds: [] }));
      setMessage("");
      await load();
    } catch (error) {
      setForm((current) => ({ ...current, password: "" }));
      setMessage((error as Error).message);
    }
  });
  const revoke = (key: Key) => startTransition(async () => {
    try {
      await post({ action: "revoke", keyId: key.id });
      setRevoking(null);
      setMessage(`已吊销 ${key.prefix}…，用它换出的访问凭据下一次请求即失效。`);
      await load();
    } catch (error) {
      setMessage((error as Error).message);
    }
  });

  if (!listing) return <section aria-label="个人访问密钥"><p role="status" className="text-sm">{message}</p></section>;
  return <section aria-label="个人访问密钥" className="space-y-4">
    <h2 className="text-lg font-semibold">个人访问密钥</h2>
    <p role="status" className="text-sm">{message}</p>

    {shown && <div className="space-y-2 rounded border border-[color:var(--status-warning-border)] p-4">
      <p className="font-medium">密钥只显示这一次。关闭后无法找回；不要贴到群聊、工单或日志里，只经标准输入交给终端。</p>
      <textarea aria-label="个人访问密钥" readOnly value={shown.key} className="w-full border p-2 font-mono text-xs" rows={2} />
      <Button variant="outline" onClick={() => setShown(null)}>我已保存，关闭</Button>
    </div>}

    <table className="w-full text-sm">
      <thead><tr><th className="text-left">名称</th><th className="text-left">前缀</th><th className="text-left">范围</th>
        <th className="text-left">状态</th><th className="text-left">到期</th><th className="text-left">最后使用</th><th /></tr></thead>
      <tbody>{listing.keys.map((key) => <tr key={key.id}>
        <td>{key.label}</td><td><code>{key.prefix}…</code></td><td><CapabilityNames ids={key.scopes} labels={displays} /></td>
        <td>{STATE_LABELS[key.state]}</td><td>{time(key.expiresAt)}</td><td>{time(key.lastUsedAt)}</td>
        <td>{key.state !== "revoked" && <Button size="sm" variant="outline" disabled={pending} onClick={() => setRevoking(key)}>吊销</Button>}</td>
      </tr>)}</tbody>
    </table>

    {revoking && <Modal open title="确认吊销个人访问密钥" footer={null} closable={!pending} keyboard={!pending}
      maskClosable={false} onCancel={() => setRevoking(null)}>
      <section className="space-y-2" aria-label="确认吊销个人访问密钥">
        <p>吊销「{revoking.label}」（<code>{revoking.prefix}…</code>）。吊销后不能恢复，用它换出的访问凭据下一次请求即失效。</p>
        <div className="flex gap-2">
          <Button variant="outline" disabled={pending} onClick={() => setRevoking(null)}>取消</Button>
          <Button disabled={pending} onClick={() => revoke(revoking)}>确认吊销</Button>
        </div>
      </section>
    </Modal>}

    {listing.sources.length > 0 && <form className="space-y-2" aria-label="生成个人访问密钥" onSubmit={(event) => { event.preventDefault(); generate(); }}>
      <label className="block text-sm">来自哪条已批准的接入
        <select className="block border p-1" value={form.sourceConnectionId}
          onChange={(event) => setForm({ ...form, sourceConnectionId: event.target.value, scopeIds: [] })}>
          <option value="">请选择</option>
          {listing.sources.map((row) => <option key={row.id} value={row.id}>
            {row.deviceLabel}（{memberMcpClientLabel(row.clientType as MemberMcpClientType)}）</option>)}
        </select>
      </label>
      {source && <fieldset className="text-sm"><legend>范围（只读）</legend>{source.scopes.filter(isPersonalKeyScope).map((scope) => <label key={scope} className="flex items-start gap-2">
        <input type="checkbox" className="mt-1" checked={form.scopeIds.includes(scope)} onChange={(event) => setForm({ ...form,
          scopeIds: event.target.checked ? [...form.scopeIds, scope] : form.scopeIds.filter((id) => id !== scope) })} /><CapabilityName id={scope} labels={displays} />
      </label>)}</fieldset>}
      <label className="block text-sm">名称<Input value={form.label} maxLength={80} onChange={(event) => setForm({ ...form, label: event.target.value })} /></label>
      <label className="block text-sm">有效天数（1–90）<Input type="number" min={1} max={90} value={form.ttlDays}
        onChange={(event) => setForm({ ...form, ttlDays: Number(event.target.value) })} /></label>
      <p className="text-xs">密钥不会比所选接入活得久：接入剩余时间不足所选天数时，密钥随接入一同到期，生成后显示实际到期时间。</p>
      <label className="block text-sm">本人登录密码<Input type="password" autoComplete="current-password" value={form.password}
        onChange={(event) => setForm({ ...form, password: event.target.value })} /></label>
      <Button type="submit" disabled={pending || !source || form.scopeIds.length === 0 || form.label.trim().length < 2 || !form.password}>生成</Button>
    </form>}
  </section>;
}
