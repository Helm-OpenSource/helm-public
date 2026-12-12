"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/antd-action-button";
import {
  ORG_ADMIN_SUPPORT_PACK_DISPOSITION,
  ORG_ADMIN_SUPPORT_PACK_FILENAME,
  ORG_ADMIN_SUPPORT_PACK_PATH,
  ORG_ADMIN_SUPPORT_PACK_RECEIPT_HEADER,
  ORG_ADMIN_SUPPORT_PACK_WORKSPACE_PARAM,
} from "@/lib/auth/org-admin-support-pack-download";

type DownloadResult =
  | { kind: "receipt"; id: string }
  | { kind: "missing-receipt" | "denied" | "workspace-changed" | "unknown" };

export function OrgAdminSupportPackDownload({ english, workspaceId }: {
  english: boolean;
  workspaceId: string;
}) {
  const [downloading, setDownloading] = useState(false);
  const [result, setResult] = useState<DownloadResult | null>(null);
  const request = useRef<AbortController | null>(null);

  useEffect(() => () => request.current?.abort(), []);

  async function download() {
    if (request.current) return;

    const controller = new AbortController();
    request.current = controller;
    setDownloading(true);
    setResult(null);

    try {
      const query = new URLSearchParams({ [ORG_ADMIN_SUPPORT_PACK_WORKSPACE_PARAM]: workspaceId });
      const response = await fetch(`${ORG_ADMIN_SUPPORT_PACK_PATH}?${query}`, {
        cache: "no-store",
        credentials: "same-origin",
        redirect: "manual",
        signal: controller.signal,
      });

      if (response.status === 401 || response.status === 403 || response.type === "opaqueredirect") {
        setResult({ kind: "denied" });
        return;
      }
      if (response.status === 409) {
        setResult({ kind: "workspace-changed" });
        return;
      }
      if (!response.ok || response.headers.get("Content-Disposition") !== ORG_ADMIN_SUPPORT_PACK_DISPOSITION) {
        setResult({ kind: "unknown" });
        return;
      }

      const blob = await response.blob();
      if (controller.signal.aborted) return;

      const href = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = href;
      anchor.download = ORG_ADMIN_SUPPORT_PACK_FILENAME;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(href), 0);

      const id = response.headers.get(ORG_ADMIN_SUPPORT_PACK_RECEIPT_HEADER);
      setResult(id ? { kind: "receipt", id } : { kind: "missing-receipt" });
    } catch {
      if (!controller.signal.aborted) setResult({ kind: "unknown" });
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setDownloading(false);
    }
  }

  const messages = english
    ? {
        denied: "Download denied. Check your session and export permissions.",
        "workspace-changed": "Active workspace changed. Refresh this page before downloading.",
        unknown: "Download interrupted. Export registration could not be confirmed.",
        "missing-receipt": "Download started. No export receipt was returned.",
      }
    : {
        denied: "下载被拒绝，请检查登录状态和导出权限。",
        "workspace-changed": "当前工作区已切换，请刷新页面后再下载。",
        unknown: "下载中断，无法确认本次导出是否已登记。",
        "missing-receipt": "已发起下载，服务器未返回导出回执。",
      };

  return (
    <div className="max-w-full space-y-2">
      <Button
        type="button"
        variant="secondary"
        size="sm"
        loading={downloading}
        onClick={() => void download()}
        data-testid="organization-support-pack-download"
      >
        {english ? "Download support pack" : "下载支持包"}
      </Button>
      {result?.kind === "receipt" ? (
        <label className="block space-y-1 text-xs">
          <span role="status">
            {english ? "Export receipt (select to copy)" : "导出回执（选中后复制）"}
          </span>
          <input
            value={result.id}
            readOnly
            onFocus={event => event.currentTarget.select()}
            data-testid="organization-support-pack-receipt"
            className="block max-w-full rounded border border-[color:var(--border)] bg-transparent px-2 py-1 font-mono"
            size={28}
          />
        </label>
      ) : result && (
        <p role="status" className="text-xs text-[color:var(--muted-foreground)]">
          {messages[result.kind]}
        </p>
      )}
    </div>
  );
}
