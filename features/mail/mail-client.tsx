import Link from "next/link";

import type { MailAddress, MailboxView, MailMessageBodyView, MailMessageView } from "@/lib/mail/types";
import { cn, formatDateTime } from "@/lib/utils";

import type { MailPageData, MailPageThread } from "./page-loader";

const SETTINGS_HREF = "/settings/mailbox";
// Mail text is outside content: a long address, subject or unbroken line must break anywhere rather than widen the page.
const WRAP = "[overflow-wrap:anywhere]";
const MUTED = "text-[color:var(--muted-foreground)]";

const COPY = {
  zh: {
    title: "公司邮件",
    unavailable: "公司邮件暂时不可用，请联系管理员。",
    noMailbox: "你还没有接入自己的邮箱。",
    connect: "去设置页接入我的邮箱",
    disconnecting: "你的邮箱正在断开，邮件数据会被删除。",
    authFailedOwner: "专用密码验证失败，邮箱已停止同步。",
    reconnect: "去设置页重新接入",
    authFailedShared: "这个邮箱已停止同步。",
    pending: "正在验证邮箱，首次同步完成后才会有邮件。",
    mailboxMissing: "找不到这个邮箱。",
    mailboxes: "邮箱",
    lastSync: "最近同步",
    neverSynced: "尚未同步",
    threads: "邮件",
    noThreads: "这个邮箱里还没有邮件。",
    nextPage: "下一页",
    firstPage: "回到第一页",
    attachmentMark: "有附件",
    from: "发件人",
    to: "收件人",
    cc: "抄送",
    sent: "已发送",
    attachments: "附件",
    bodyNotLoaded: "这封较早的信正文未在本页加载。",
    bodyPurged: "正文已超过保留期，已删除。",
    bodyParseFailed: "这封信的正文无法解析。",
    truncated: "正文过长，后面的内容已截断。",
    unknownSender: "未知发件人",
  },
  en: {
    title: "Company mail",
    unavailable: "Company mail is unavailable right now. Contact your administrator.",
    noMailbox: "You have not connected your mailbox yet.",
    connect: "Connect my mailbox in settings",
    disconnecting: "Your mailbox is being disconnected. Its mail data will be deleted.",
    authFailedOwner: "The app password was rejected. The mailbox has stopped syncing.",
    reconnect: "Reconnect in settings",
    authFailedShared: "This mailbox has stopped syncing.",
    pending: "Verifying the mailbox. Mail appears after the first sync.",
    mailboxMissing: "This mailbox was not found.",
    mailboxes: "Mailboxes",
    lastSync: "Last synced",
    neverSynced: "Not synced yet",
    threads: "Mail",
    noThreads: "There is no mail in this mailbox yet.",
    nextPage: "Next page",
    firstPage: "Back to the first page",
    attachmentMark: "Attachments",
    from: "From",
    to: "To",
    cc: "Cc",
    sent: "Sent",
    attachments: "Attachments",
    bodyNotLoaded: "The body of this older message is not loaded on this page.",
    bodyPurged: "The body was deleted after its retention period.",
    bodyParseFailed: "The body of this message could not be read.",
    truncated: "The body was too long; the rest of it was cut off.",
    unknownSender: "Unknown sender",
  },
};

type Copy = (typeof COPY)["zh"];

function mailHref(input: { mailboxId: string; threadKey?: string; cursor?: string | null }): string {
  const search = new URLSearchParams({ mailboxId: input.mailboxId });
  if (input.cursor) search.set("cursor", input.cursor);
  if (input.threadKey) search.set("threadKey", input.threadKey);
  return `/mail?${search.toString()}`;
}

const formatTime = (value: Date) => formatDateTime(value, "yyyy-MM-dd HH:mm");

function formatAddress(entry: MailAddress): string {
  return entry.name ? `${entry.name} <${entry.address}>` : entry.address;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * /mail, read only. Every piece of mail text (subject, names, addresses, attachment names, body) is rendered as a
 * React text node, so markup in a message is shown as characters and never parsed.
 */
export function MailClient(props: {
  english: boolean;
  /** null: the page could not be loaded because the mail configuration is invalid. */
  data: MailPageData | null;
  /** The thread list cursor of the current page, kept when a thread is opened from it. */
  cursor?: string | null;
}) {
  const copy = props.english ? COPY.en : COPY.zh;
  const { data } = props;

  return (
    <div className="flex min-w-0 flex-col gap-5" data-mail-page>
      <h1 className="text-xl font-semibold text-[color:var(--foreground)]">{copy.title}</h1>
      {data === null ? <p className="text-sm">{copy.unavailable}</p> : <MailPageBody copy={copy} data={data} cursor={props.cursor ?? null} />}
    </div>
  );
}

function MailPageBody({ copy, data, cursor }: { copy: Copy; data: MailPageData; cursor: string | null }) {
  const { connection, mailboxes, selectedMailbox } = data;
  return (
    <>
      {connection === null ? (
        <p className="text-sm">
          {copy.noMailbox}{" "}
          <Link className="underline" href={SETTINGS_HREF}>{copy.connect}</Link>
        </p>
      ) : connection.status === "DISCONNECTING" ? (
        <p className="text-sm">{copy.disconnecting}</p>
      ) : null}

      {mailboxes.length > 1 ? (
        <nav aria-label={copy.mailboxes} className="flex min-w-0 flex-wrap gap-2 text-sm">
          {mailboxes.map((mailbox) => (
            <Link
              key={mailbox.id}
              href={mailHref({ mailboxId: mailbox.id })}
              aria-current={mailbox.id === selectedMailbox?.id ? "page" : undefined}
              className={cn(
                "min-w-0 rounded-full border border-[color:var(--border)] px-3 py-1",
                WRAP,
                mailbox.id === selectedMailbox?.id && "border-[color:var(--border-strong)] font-medium",
              )}
            >
              {mailbox.address}
            </Link>
          ))}
        </nav>
      ) : null}

      {selectedMailbox ? (
        <>
          <MailboxState copy={copy} mailbox={selectedMailbox} />
          <div className="grid min-w-0 gap-5 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
            <ThreadList copy={copy} data={data} mailbox={selectedMailbox} cursor={cursor} />
            {data.thread ? <ThreadView copy={copy} thread={data.thread} /> : null}
          </div>
        </>
      ) : mailboxes.length > 0 ? (
        <p className="text-sm">{copy.mailboxMissing}</p>
      ) : null}
    </>
  );
}

function MailboxState({ copy, mailbox }: { copy: Copy; mailbox: MailboxView }) {
  return (
    <div className="min-w-0 space-y-1 text-sm">
      <p className={cn("font-medium text-[color:var(--foreground)]", WRAP)}>{mailbox.address}</p>
      <p className={MUTED}>
        {copy.lastSync}：{mailbox.lastSyncAt ? formatTime(mailbox.lastSyncAt) : copy.neverSynced}
      </p>
      {mailbox.status === "AUTH_FAILED" && mailbox.isOwner ? (
        <p>
          {copy.authFailedOwner}{" "}
          <Link className="underline" href={SETTINGS_HREF}>{copy.reconnect}</Link>
        </p>
      ) : mailbox.status === "AUTH_FAILED" ? (
        <p>{copy.authFailedShared}</p>
      ) : mailbox.status === "PENDING_VERIFY" ? (
        <p>{copy.pending}</p>
      ) : null}
    </div>
  );
}

function ThreadList({ copy, data, mailbox, cursor }: { copy: Copy; data: MailPageData; mailbox: MailboxView; cursor: string | null }) {
  return (
    <section className="min-w-0 space-y-3" data-mail-thread-list aria-label={copy.threads}>
      {data.threads.length === 0 ? (
        <p className={cn("text-sm", MUTED)}>{copy.noThreads}</p>
      ) : (
        <ul className="min-w-0 divide-y divide-[color:var(--border)] rounded-[16px] border border-[color:var(--border)]">
          {data.threads.map((thread) => (
            <li key={thread.threadKey} className="min-w-0">
              <Link
                href={mailHref({ mailboxId: mailbox.id, threadKey: thread.threadKey, cursor })}
                aria-current={data.thread?.threadKey === thread.threadKey ? "true" : undefined}
                className={cn(
                  "block min-w-0 px-3 py-2 text-sm hover:bg-[color:var(--surface-subtle)]",
                  WRAP,
                  data.thread?.threadKey === thread.threadKey && "bg-[color:var(--surface-subtle)]",
                )}
              >
                <span className="block font-medium text-[color:var(--foreground)]">{thread.subject}</span>
                <span className={cn("block text-xs", MUTED)}>
                  {thread.direction === "OUTBOUND" ? `${copy.sent} · ` : ""}
                  {thread.fromName ?? thread.fromAddress ?? copy.unknownSender} · {formatTime(thread.lastReceivedAt)}
                  {thread.messageCount > 1 ? ` · ${thread.messageCount}` : ""}
                  {thread.hasAttachments ? ` · ${copy.attachmentMark}` : ""}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      <div className="flex gap-4 text-sm">
        {cursor ? <Link className="underline" href={mailHref({ mailboxId: mailbox.id })}>{copy.firstPage}</Link> : null}
        {data.nextCursor ? (
          <Link className="underline" href={mailHref({ mailboxId: mailbox.id, cursor: data.nextCursor })}>{copy.nextPage}</Link>
        ) : null}
      </div>
    </section>
  );
}

function ThreadView({ copy, thread }: { copy: Copy; thread: MailPageThread }) {
  return (
    <article className="min-w-0 space-y-4" data-mail-thread>
      <h2 className={cn("text-lg font-semibold text-[color:var(--foreground)]", WRAP)}>{thread.subject}</h2>
      {thread.messages.map((message) => (
        <MessageView key={message.id} copy={copy} message={message} body={thread.bodies[message.id]} />
      ))}
    </article>
  );
}

function MessageView({ copy, message, body }: { copy: Copy; message: MailMessageView; body: MailMessageBodyView | undefined }) {
  const sender = message.fromAddress
    ? formatAddress({ name: message.fromName, address: message.fromAddress })
    : message.fromName ?? copy.unknownSender;
  return (
    <section className="min-w-0 space-y-2 rounded-[16px] border border-[color:var(--border)] p-4" data-mail-message={message.id}>
      <div className={cn("space-y-1 text-xs", MUTED)}>
        <p className={cn("text-sm font-medium text-[color:var(--foreground)]", WRAP)} data-testid="mail-message-from">
          {sender}
        </p>
        <p>
          {message.direction === "OUTBOUND" ? `${copy.sent} · ` : ""}
          {formatTime(message.sentAt ?? message.receivedAt)}
        </p>
        {message.to.length > 0 ? <p className={WRAP}>{copy.to}：{message.to.map(formatAddress).join(", ")}</p> : null}
        {message.cc.length > 0 ? <p className={WRAP}>{copy.cc}：{message.cc.map(formatAddress).join(", ")}</p> : null}
      </div>
      {message.attachments.length > 0 ? (
        <ul className={cn("space-y-1 text-xs", MUTED)} aria-label={copy.attachments}>
          {message.attachments.map((attachment) => (
            <li key={attachment.id} className={WRAP}>
              {attachment.filename} · {attachment.contentType} · {formatSize(attachment.sizeBytes)}
            </li>
          ))}
        </ul>
      ) : null}
      <MessageBody copy={copy} state={body?.bodyState ?? message.bodyState} body={body} />
    </section>
  );
}

function MessageBody({ copy, state, body }: { copy: Copy; state: MailMessageView["bodyState"]; body: MailMessageBodyView | undefined }) {
  const placeholder = cn("text-sm", MUTED);
  if (state === "PURGED") return <p className={placeholder}>{copy.bodyPurged}</p>;
  if (state === "PARSE_FAILED") return <p className={placeholder}>{copy.bodyParseFailed}</p>;
  if (!body || body.text === null) return <p className={placeholder}>{copy.bodyNotLoaded}</p>;
  return (
    <>
      <div className={cn("whitespace-pre-wrap text-sm text-[color:var(--foreground)]", WRAP)} data-testid="mail-message-body">
        {body.text}
      </div>
      {body.truncated ? <p className={placeholder}>{copy.truncated}</p> : null}
    </>
  );
}
