"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import type {
  BriefGenerationInput,
  generateBrowserProblemSpaceBrief,
  readBrowserProblemSpaceBriefResult,
} from "@/lib/helm-v2/problem-space-brief-generation";

type Submit = (value: BriefGenerationInput) => ReturnType<typeof generateBrowserProblemSpaceBrief>;
type Review = (operationKey: string) => ReturnType<typeof readBrowserProblemSpaceBriefResult>;

export function BriefGenerationControls({ english, slot, snapshot, submit, review }: {
  english: boolean;
  slot: string;
  snapshot: Omit<BriefGenerationInput, "operationKey">;
  submit: Submit;
  review: Review;
}) {
  const [operation, setOperation] = useState<BriefGenerationInput | null>(null);
  const [loadedSlot, setLoadedSlot] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [working, startTransition] = useTransition();
  const router = useRouter();
  const recheck = english ? "The result is unknown. Check the original operation or retry with the same reference."
    : "结果暂未确认。可查询原操作或用原号重试。";

  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        const saved = sessionStorage.getItem(slot);
        setOperation(saved ? JSON.parse(saved) : null);
        setLoadedSlot(slot);
      } catch {
        setMessage(english ? "Cannot recover the saved operation reference." : "无法读取已保存的操作号。");
      }
    });
    return () => window.clearTimeout(timer);
  }, [english, slot]);

  function run(checkOnly: boolean) {
    const original = operation ?? { ...snapshot, operationKey: crypto.randomUUID() };
    try {
      sessionStorage.setItem(slot, JSON.stringify(original));
    } catch {
      setMessage(english ? "Cannot save the operation reference in this browser." : "当前浏览器无法保存操作号。");
      return;
    }
    setOperation(original);
    startTransition(async () => {
      try {
        const reply = checkOnly ? await review(original.operationKey) : await submit(original);
        if (reply.state === "committed") {
          sessionStorage.removeItem(slot);
          setOperation(null);
          setMessage(reply.data.state === "generated" ? (english ? "Brief generated." : "简报已生成。") : (english ? "Brief refreshed." : "简报已刷新。"));
          router.refresh();
        } else if (reply.state === "temporarily_unavailable" || reply.state === "operation_not_found") {
          setMessage(recheck);
        } else if (reply.state === "revision_changed") {
          sessionStorage.removeItem(slot);
          setOperation(null);
          setMessage(english ? "The brief changed. Review the current brief before starting another operation." : "简报已变更。请重新查看后再办理。");
          router.refresh();
        } else {
          setMessage(english ? "The request was refused. Check the operation and your permissions." : "请求已拒绝，请核对原操作及权限。");
        }
      } catch { setMessage(recheck); }
    });
  }

  const initialLabel = snapshot.action === "generate" ? (english ? "Generate brief" : "生成简报") : (english ? "Refresh brief" : "刷新简报");
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="secondary" disabled={working || loadedSlot !== slot} onClick={() => run(false)}>
          {operation ? (english ? "Retry original operation" : "用原号重试") : initialLabel}
        </Button>
        {operation ? <Button type="button" variant="outline" disabled={working || loadedSlot !== slot} onClick={() => run(true)}>
          {english ? "Check original operation" : "查询原操作"}
        </Button> : null}
      </div>
      {operation ? <p className="break-all text-xs text-[color:var(--muted-foreground)]">
        {english ? "Operation reference" : "操作号"} {operation.operationKey}
      </p> : null}
      {message ? <p role="status" className="text-sm text-[color:var(--muted-foreground)]">{message}</p> : null}
    </div>
  );
}
