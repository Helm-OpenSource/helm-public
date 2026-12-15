"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { Button } from "@/components/ui/antd-action-button";
import { connectMyMailboxAction, disconnectMyMailboxAction, reconfirmMyMailConsentAction } from "@/features/mail/actions";

export type MailboxSettingsProps = {
  english: boolean;
  /** The switch is on for this member: connect, reconnect and reconfirm are offered. Disconnect is always offered. */
  canConnect: boolean;
  configInvalid: boolean;
  consent: { version: string; paragraphs: string[]; noticeUrl: string | null } | null;
  connection: {
    id: string;
    address: string;
    status: string;
    consentVersion: string;
    lastSyncAt: string | null;
    lastSyncErrorCode: string | null;
  } | null;
};

const COPY = {
  zh: {
    title: "我的邮箱",
    address: "邮箱地址",
    appPassword: "专用密码",
    appPasswordHint: "在企业邮箱网页端生成的客户端专用密码，不是登录密码。",
    agree: "我已阅读以上内容并同意",
    notice: "查看完整告知书",
    connect: "接入",
    reconnect: "重新接入",
    reconnectTitle: "重新填写专用密码",
    disconnect: "断开",
    disconnectConfirm: "断开这个邮箱？系统会立即停止同步，并删除保存的专用密码和全部邮件数据。",
    reconfirmTitle: "同意文本已更新，请重新阅读并确认",
    reconfirm: "确认",
    lastSync: "最近同步",
    errorCode: "错误码",
    never: "尚未同步",
    revokeHint: "请到企业邮箱网页端撤销这个专用密码，系统只能删除自己保存的那一份。",
    configInvalid: "邮箱接入的部署配置有误，请联系管理员。",
    failed: "操作失败，请稍后重试。",
    status: {
      PENDING_VERIFY: "验证中",
      ACTIVE: "已接入",
      AUTH_FAILED: "需要重新接入",
      DISCONNECTING: "断开处理中",
    } as Record<string, string>,
  },
  en: {
    title: "My mailbox",
    address: "Email address",
    appPassword: "App password",
    appPasswordHint: "The client app password generated in the mail web console, not your login password.",
    agree: "I have read the above and agree",
    notice: "Read the full notice",
    connect: "Connect",
    reconnect: "Reconnect",
    reconnectTitle: "Enter the app password again",
    disconnect: "Disconnect",
    disconnectConfirm: "Disconnect this mailbox? Syncing stops at once, and the stored app password and all mail data are deleted.",
    reconfirmTitle: "The consent text has changed. Read it and confirm again",
    reconfirm: "Confirm",
    lastSync: "Last synced",
    errorCode: "error code",
    never: "Not synced yet",
    revokeHint: "Revoke this app password in the mail web console. The system can only delete the copy it stored.",
    configInvalid: "The mailbox deployment settings are invalid. Contact your administrator.",
    failed: "The action failed. Try again later.",
    status: {
      PENDING_VERIFY: "Verifying",
      ACTIVE: "Connected",
      AUTH_FAILED: "Needs reconnecting",
      DISCONNECTING: "Disconnecting",
    } as Record<string, string>,
  },
};

function ConsentText(props: { consent: NonNullable<MailboxSettingsProps["consent"]>; noticeLabel: string }) {
  return (
    <div className="space-y-2 text-sm">
      {props.consent.paragraphs.map((paragraph) => <p key={paragraph}>{paragraph}</p>)}
      {props.consent.noticeUrl ? (
        <p><a className="underline" href={props.consent.noticeUrl} target="_blank" rel="noreferrer">{props.noticeLabel}</a></p>
      ) : null}
    </div>
  );
}

export function MailboxSettingsClient(props: MailboxSettingsProps) {
  const copy = props.english ? COPY.en : COPY.zh;
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [address, setAddress] = useState(props.connection?.address ?? "");
  const [appPassword, setAppPassword] = useState("");
  const [agreed, setAgreed] = useState(false);
  const [message, setMessage] = useState("");
  const { connection, consent } = props;
  const disconnecting = connection?.status === "DISCONNECTING";
  const canReconnect = connection?.status === "AUTH_FAILED" || connection?.status === "PENDING_VERIFY";
  const showForm = props.canConnect && consent !== null && (!connection || canReconnect);
  // A reconnect records consent again through the form, so the separate confirmation is only for a working mailbox.
  const needsReconfirm = props.canConnect && consent !== null && connection !== null && !disconnecting && !showForm
    && connection.consentVersion !== consent.version;

  function submitConnect() {
    if (!consent) return;
    const input = { address, appPassword, consentVersion: consent.version };
    // The password leaves the page with this request and is not kept in the form.
    setAppPassword("");
    startTransition(async () => {
      const result = await connectMyMailboxAction(input);
      setMessage(result.ok ? "" : result.error ?? copy.failed);
      if (result.ok) {
        setAgreed(false);
        router.refresh();
      }
    });
  }

  function submitDisconnect() {
    if (!connection || !window.confirm(copy.disconnectConfirm)) return;
    startTransition(async () => {
      const result = await disconnectMyMailboxAction({ mailboxId: connection.id });
      setMessage(result.ok ? "" : result.error ?? copy.failed);
      router.refresh();
    });
  }

  function submitReconfirm() {
    startTransition(async () => {
      const result = await reconfirmMyMailConsentAction();
      setMessage(result.ok ? "" : copy.failed);
      router.refresh();
    });
  }

  return (
    <div className="max-w-2xl space-y-6">
      <h1 className="text-xl font-semibold">{copy.title}</h1>

      {connection ? (
        <div className="space-y-2 text-sm">
          <p className="font-medium">{connection.address}</p>
          <p>{copy.status[connection.status] ?? connection.status}</p>
          {!disconnecting ? (
            <p>
              {copy.lastSync}：{connection.lastSyncAt ? new Date(connection.lastSyncAt).toLocaleString(props.english ? "en-US" : "zh-CN", { hour12: false }) : copy.never}
              {connection.lastSyncErrorCode ? `（${copy.errorCode} ${connection.lastSyncErrorCode}）` : null}
            </p>
          ) : null}
          {disconnecting ? <p>{copy.revokeHint}</p> : (
            <Button type="button" size="sm" variant="danger" disabled={pending} onClick={submitDisconnect}>{copy.disconnect}</Button>
          )}
        </div>
      ) : null}

      {props.canConnect && props.configInvalid ? <p className="text-sm">{copy.configInvalid}</p> : null}

      {needsReconfirm && consent ? (
        <div className="space-y-3">
          <h2 className="font-medium">{copy.reconfirmTitle}</h2>
          <ConsentText consent={consent} noticeLabel={copy.notice} />
          <Button type="button" size="sm" disabled={pending} onClick={submitReconfirm}>{copy.reconfirm}</Button>
        </div>
      ) : null}

      {showForm && consent ? (
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            submitConnect();
          }}
        >
          {connection ? <h2 className="font-medium">{copy.reconnectTitle}</h2> : null}
          <ConsentText consent={consent} noticeLabel={copy.notice} />
          <label className="block text-sm">
            {copy.address}
            <input
              className="mt-1 block w-full rounded border px-2 py-1"
              type="email"
              autoComplete="email"
              value={address}
              readOnly={connection !== null}
              onChange={(event) => setAddress(event.target.value)}
              required
            />
          </label>
          <label className="block text-sm">
            {copy.appPassword}
            <input
              className="mt-1 block w-full rounded border px-2 py-1"
              type="password"
              autoComplete="off"
              value={appPassword}
              onChange={(event) => setAppPassword(event.target.value)}
              required
            />
            <span className="mt-1 block text-xs">{copy.appPasswordHint}</span>
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={agreed} onChange={(event) => setAgreed(event.target.checked)} />
            {copy.agree}
          </label>
          <Button type="submit" size="sm" disabled={pending || !agreed}>
            {connection ? copy.reconnect : copy.connect}
          </Button>
        </form>
      ) : null}

      {message ? <p className="text-sm" role="alert">{message}</p> : null}
    </div>
  );
}
