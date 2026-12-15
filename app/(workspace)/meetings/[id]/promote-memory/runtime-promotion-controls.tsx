"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { RuntimePromotionResult } from "@/lib/helm-v2/meeting-memory-promotion-operation";

const path = "/api/helm-v2/runtime/memory/promote";
const operationPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

type Receipt = Omit<RuntimePromotionResult, "capturedAt" | "metricDate"> & { capturedAt: string; metricDate: string };

export function RuntimePromotionControls({ english, meetingId, slot }: { english: boolean; meetingId: string; slot: string }) {
  const [operationKey, setOperationKey] = useState<string | null>(null);
  const [lookup, setLookup] = useState("");
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [message, setMessage] = useState("");
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);

  useEffect(() => {
    try {
      const remembered = sessionStorage.getItem(slot);
      setOperationKey(remembered);
      setLookup(remembered ?? "");
      setReady(true);
    } catch {
      setMessage(english ? "This browser cannot save an operation ID." : "此浏览器无法保存操作号。");
    }
  }, [english, slot]);

  async function act(write: boolean, { cursor, startNew = false, queryKey }: { cursor?: string; startNew?: boolean; queryKey?: string } = {}) {
    if (sending.current) return;
    const key = write ? (startNew ? crypto.randomUUID() : operationKey ?? crypto.randomUUID()) : queryKey ?? operationKey;
    if (!key || !operationPattern.test(key)) {
      setMessage(english ? "Enter a valid operation ID." : "请输入有效的操作号。");
      return;
    }
    sending.current = true;
    setBusy(true);
    setMessage("");
    try {
      if (write && key !== operationKey) {
        sessionStorage.setItem(slot, key);
        setOperationKey(key);
        setLookup(key);
        setReceipt(null);
      }
      const query = new URLSearchParams({ meetingId, operationKey: key });
      if (cursor) query.set("cursor", cursor);
      const response = write
        ? await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ meetingId, operationKey: key }) })
        : await fetch(`${path}?${query}`, { cache: "no-store" });
      const reply = await response.json() as { success?: true; data?: Receipt; error?: { code?: string } };
      if (response.ok && reply.success && reply.data) {
        if (!write && key !== operationKey) {
          sessionStorage.setItem(slot, key);
          setOperationKey(key);
          setLookup(key);
        }
        setReceipt(reply.data);
      } else if (response.status === 403) {
        setMessage(english ? "You do not have permission to review this meeting." : "你没有评审此会议的权限。");
      } else if (reply.error?.code === "runtime_session_not_found") {
        setMessage(english ? "This meeting has no runtime session yet." : "该会议尚无运行时会话。");
      } else if (response.status === 404) {
        setMessage(english ? "No receipt is visible for this operation ID." : "当前无法查看此操作号的回执。");
      } else {
        setMessage(english ? "The result is unavailable. Keep the operation ID to check again." : "结果暂不可用。请保留操作号后查询。");
      }
    } catch {
      setMessage(english ? "The result is unavailable. Keep the operation ID to check again." : "结果暂不可用。请保留操作号后查询。");
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  const complete = receipt && receipt.pending === 0 && receipt.metricsState !== "PENDING";
  return (
    <div className="space-y-4">
      <p>{english ? "Record the meeting session’s current reviewed memory decisions and save its daily metrics." : "记录会议会话中已有的记忆评审结果，并保存当日指标。"}</p>
      {operationKey && <p>{english ? "Operation ID" : "操作号"} <code>{operationKey}</code></p>}
      <Button type="button" disabled={!ready || busy} onClick={() => void act(true, { startNew: Boolean(complete) })}>
        {complete ? (english ? "Start a new operation" : "发起新操作") :
          operationKey ? (english ? "Continue this operation" : "继续原操作") : (english ? "Record promotion results" : "记录提升结果")}
      </Button>
      <div className="flex flex-wrap items-end gap-2">
        <label className="space-y-1 text-sm">
          <span>{english ? "Original operation ID" : "原操作号"}</span>
          <Input className="w-[min(22rem,80vw)]" value={lookup} maxLength={36} onChange={event => setLookup(event.target.value)} disabled={busy} />
        </label>
        <Button type="button" variant="outline" disabled={busy || !lookup} onClick={() => void act(false, { queryKey: lookup.trim().toLowerCase() })}>
          {english ? "Read receipt" : "查询回执"}
        </Button>
      </div>
      {message && <p role="status">{message}</p>}
      {receipt && (
        <div className="space-y-3" aria-live="polite">
          <p>{english ? "Session" : "会话"} <code>{receipt.runtimeSessionId}</code></p>
          <p>{english ? "Candidates / pending / new entries" : "候选数／待处理／新增记录"} <strong>{receipt.totalCandidates} / {receipt.pending} / {receipt.createdPromotions}</strong></p>
          <p>{english ? "Metrics date (UTC)" : "指标日期（UTC）"} <strong>{receipt.metricDate.slice(0, 10)}</strong> {receipt.metricsState === "RECORDED" ?
            (english ? "Recorded" : "已保存") : receipt.metricsState === "NEWER_SNAPSHOT_KEPT" ?
              (english ? "Newer snapshot retained" : "已保留更新的快照") : (english ? "Pending" : "待补齐")}</p>
          {receipt.items.length > 0 && <table className="w-full text-left text-sm">
            <thead><tr><th>{english ? "Candidate" : "候选项"}</th><th>{english ? "Receipt state" : "办理状态"}</th><th>{english ? "Recorded decision" : "记录的评审结果"}</th></tr></thead>
            <tbody>{receipt.items.map(item => <tr key={item.candidateId}>
              <td><code>{item.candidateId}</code></td>
              <td>{{ PENDING: english ? "Pending" : "待处理", RECORDED: english ? "Recorded" : "已记录",
                CANDIDATE_CHANGED: english ? "Candidate changed" : "候选项已变更", SCOPE_CONFLICT: english ? "Scope conflict" : "范围冲突" }[item.state]}</td>
              <td>{item.disposition && { PROMOTED: english ? "Promoted" : "已提升", DEFERRED: english ? "Deferred" : "已暂缓",
                REJECTED: english ? "Rejected" : "已拒绝" }[item.disposition]}</td>
            </tr>)}</tbody>
          </table>}
          {receipt.nextCursor && <Button type="button" variant="outline" disabled={busy} onClick={() => void act(false, { cursor: receipt.nextCursor ?? undefined })}>
            {english ? "Next candidates" : "下一页候选项"}
          </Button>}
        </div>
      )}
    </div>
  );
}
