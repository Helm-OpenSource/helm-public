"use client";

import { useEffect, useState, useTransition, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import type { createMeetingMemoryFromBrowser, MeetingMemoryInput, readMeetingMemoryFromBrowser } from "@/lib/memory/meeting-memory-write";

type Submit = (input: MeetingMemoryInput) => ReturnType<typeof createMeetingMemoryFromBrowser>;
type Read = (operationKey: string) => ReturnType<typeof readMeetingMemoryFromBrowser>;
type Saved = { operationKey: string; digest: string };
const keyPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function status(answer: Awaited<ReturnType<Submit | Read>>, english: boolean) {
  if (answer.state === "committed") {
    const written = answer.data.evolution === "complete"
      ? (english ? "Record created and evolution refreshed." : "记录已创建，演进已刷新。")
      : (english ? "Record created. Evolution is pending. Retry with the original input and reference." : "记录已创建，演进待补。可用原内容与原操作号重试。");
    return `${written} ${english ? "Record reference" : "记录引用"} ${answer.data.recordId}`;
  }
  if (answer.state === "idempotency_conflict") return english ? "The original operation has different input." : "请求内容与原操作不一致。";
  if (answer.state === "operation_not_found" || answer.state === "temporarily_unavailable")
    return english ? "No committed result is visible. Check the original operation again." : "暂未查到已提交的结果，请按原号回查。";
  return english ? "Request refused. Check the meeting, permissions, and fields." : "请求未通过，请检查会议、权限和填写内容。";
}

function RecordForm({ kind, english, slot, submit, recovered }: {
  kind: MeetingMemoryInput["kind"]; english: boolean; slot: string; submit: Submit; recovered: string | null;
}) {
  const [saved, setSaved] = useState<Saved | null>(null);
  const [reference, setReference] = useState("");
  const [ready, setReady] = useState(false);
  const [message, setMessage] = useState("");
  const [working, startTransition] = useTransition();
  const active = saved?.operationKey === recovered ? null : saved;
  const isBlocker = kind === "blocker";
  const title = isBlocker ? (english ? "Add blocker" : "新增阻碍") : (english ? "Add commitment" : "新增承诺");
  const storageError = english ? "Cannot access the saved operation reference." : "无法读取或保存原操作号。";
  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        const raw = sessionStorage.getItem(slot);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (!keyPattern.test(parsed.operationKey) || !/^[0-9a-f]{64}$/.test(parsed.digest)) throw new Error();
          setSaved(parsed);
          setReference(parsed.operationKey);
        }
        setReady(true);
      } catch { setMessage(storageError); }
    });
    return () => window.clearTimeout(timer);
  }, [slot, storageError]);

  function onCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const form = event.currentTarget;
    startTransition(async () => {
      try {
        const value = (key: string) => String(fields.get(key) ?? "").trim();
        const common = { title: value("title") };
        const body = isBlocker ? { ...common, kind, blockerText: value("description"), blockerType: value("type"), severity: Number(value("rank")) }
          : { ...common, kind, commitmentText: value("description"), dueDate: value("due") ? new Date(value("due")).toISOString() : null,
            priority: Number(value("rank")) };
        const inputHash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(body)));
        const digest = Array.from(new Uint8Array(inputHash), byte => byte.toString(16).padStart(2, "0")).join("");
        if (active && active.digest !== digest) {
          setMessage(english ? "Enter the original fields to retry this operation." : "请恢复原填写内容后重试此操作。");
          return;
        }
        const original = active ?? { operationKey: crypto.randomUUID(), digest };
        sessionStorage.setItem(slot, JSON.stringify(original));
        setSaved(original);
        setReference(original.operationKey);
        const result = await submit({ ...body, operationKey: original.operationKey });
        if (result.state === "invalid_input" && !active) {
          sessionStorage.removeItem(slot);
          setSaved(null);
          setReference("");
        } else if (result.state === "committed" && result.data.evolution === "complete") {
          sessionStorage.removeItem(slot);
          setSaved(null);
          form.reset();
        }
        setMessage(status(result, english));
      } catch {
        setMessage(english ? "Result unavailable. Check the original operation before retrying." : "结果暂不可用，请先按原号回查。");
      }
    });
  }

  return (
    <form onSubmit={onCreate} className="space-y-3 rounded-2xl border border-[color:var(--border)] p-4">
      <h2 className="font-medium">{title}</h2>
      <label className="block text-sm">{english ? "Title" : "标题"}<Input name="title" required minLength={2} maxLength={191} /></label>
      <label className="block text-sm">{isBlocker ? (english ? "Blocker description" : "阻碍说明") : (english ? "Commitment description" : "承诺说明")}
        <Textarea name="description" required minLength={2} maxLength={191} />
      </label>
      {isBlocker
        ? <label className="block text-sm">{english ? "Blocker type" : "阻碍类型"}<Input name="type" required minLength={2} maxLength={191} /></label>
        : <label className="block text-sm">{english ? "Due time" : "截止时间"}<Input name="due" type="datetime-local" /></label>}
      <label className="block text-sm">{isBlocker ? (english ? "Severity" : "严重度") : (english ? "Priority" : "优先级")}
        <Input name="rank" type="number" required min={0} max={100} defaultValue={isBlocker ? 70 : 60} />
      </label>
      {reference ? <p className="break-all text-xs">{english ? "Operation reference" : "操作号"} {reference}</p> : null}
      <Button type="submit" disabled={working || !ready}>{active ? (english ? "Retry original operation" : "用原号重试") : title}</Button>
      {message ? <p role="status" className="text-sm">{message}</p> : null}
    </form>
  );
}

export function MeetingMemoryControls({ english, slot, submit, read }: { english: boolean; slot: string; submit: Submit; read: Read }) {
  const [message, setMessage] = useState("");
  const [recovered, setRecovered] = useState<Partial<Record<MeetingMemoryInput["kind"], string>>>({});
  const [working, startTransition] = useTransition();
  function onLookup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const key = String(new FormData(event.currentTarget).get("operation") ?? "").trim();
    if (!keyPattern.test(key)) {
      setMessage(english ? "Enter a valid operation reference." : "请输入有效操作号。");
      return;
    }
    startTransition(async () => {
      try {
        const answer = await read(key);
        setMessage(status(answer, english));
        if (answer.state === "committed" && answer.data.evolution === "complete") {
          const key = answer.data.operationKey;
          const stored = `${slot}:${answer.data.kind}`;
          const raw = sessionStorage.getItem(stored);
          if (raw && JSON.parse(raw).operationKey === key) {
            sessionStorage.removeItem(stored);
            setRecovered(previous => ({ ...previous, [answer.data.kind]: key }));
          }
        }
      }
      catch { setMessage(english ? "Result unavailable." : "结果暂不可用。"); }
    });
  }
  return (
    <div className="space-y-4">
      <div className="grid gap-4 lg:grid-cols-2">
        <RecordForm kind="blocker" english={english} slot={`${slot}:blocker`} submit={submit} recovered={recovered.blocker ?? null} />
        <RecordForm kind="commitment" english={english} slot={`${slot}:commitment`} submit={submit} recovered={recovered.commitment ?? null} />
      </div>
      <form className="flex flex-wrap items-end gap-3" onSubmit={onLookup}>
        <label className="grow text-sm">{english ? "Original operation reference" : "原操作号"}<Input name="operation" maxLength={36} required /></label>
        <Button type="submit" disabled={working} variant="outline">{english ? "Check result" : "查询结果"}</Button>
        {message ? <p role="status" className="basis-full text-sm">{message}</p> : null}
      </form>
    </div>
  );
}
