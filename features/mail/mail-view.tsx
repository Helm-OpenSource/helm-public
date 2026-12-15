// Rendered on the server only: as a client component it would ship the whole MailPageData, every loaded body
// included, to the browser a second time.
import "server-only";

import Link from "next/link";

import type { MailboxView, MailMessageBodyView, MailMessageView } from "@/lib/mail/types";
import { cn } from "@/lib/utils";

import type { MailPageData, MailPageThread } from "./page-loader";

const SETTINGS_HREF = "/settings/mailbox";
// Mail text is outside content: a long address, subject or unbroken line must break anywhere rather than widen the page.
const WRAP = "[overflow-wrap:anywhere]";
const MUTED = "text-[color:var(--muted-foreground)]";
// Same fixed display zone as the other server-rendered Core times (features/caio/inference-review-section.tsx); the
// server process's own zone is not configured anywhere.
const TIME_ZONE = "Asia/Shanghai";
// Directional embeddings, overrides and isolates plus the LRM/RLM marks: in a sender-controlled name, subject or file
// name they can make the text read differently from what it is (a reversed extension, a name that looks like another).
const BIDI_CONTROLS = /[\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;

const COPY = {
  zh: {
    locale: "zh-CN",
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
    bodyNotLoaded: "这封信的正文未在本页加载。",
    openBody: "打开正文",
    cursorRejected: "翻页位置已失效。",
    bodyPurged: "正文已超过保留期，已删除。",
    bodyParseFailed: "这封信的正文无法解析。",
    truncated: "正文过长，后面的内容已截断。",
    unknownSender: "未知发件人",
  },
  en: {
    locale: "en-US",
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
    bodyNotLoaded: "The body of this message is not loaded on this page.",
    openBody: "Open the body",
    cursorRejected: "This page position is no longer valid.",
    bodyPurged: "The body was deleted after its retention period.",
    bodyParseFailed: "The body of this message could not be read.",
    truncated: "The body was too long; the rest of it was cut off.",
    unknownSender: "Unknown sender",
  },
};

type Copy = (typeof COPY)["zh"];

function mailHref(input: { mailboxId: string; threadKey?: string; cursor?: string | null; messageId?: string }): string {
  const search = new URLSearchParams({ mailboxId: input.mailboxId });
  if (input.cursor) search.set("cursor", input.cursor);
  if (input.threadKey) search.set("threadKey", input.threadKey);
  if (input.messageId) search.set("messageId", input.messageId);
  return `/mail?${search.toString()}`;
}

function formatTime(value: Date, copy: Copy): string {
  return value.toLocaleString(copy.locale, {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
}

const clean = (text: string) => text.replace(BIDI_CONTROLS, "");

function formatAddress(entry: { name: string | null; address: string }): string {
  const name = entry.name === null ? "" : clean(entry.name);
  const address = clean(entry.address);
  return name ? `${name} <${address}>` : address;
}

/** Sender as shown everywhere: the address always appears, since the display name is whatever the sender chose. */
function formatSender(name: string | null, address: string | null, unknown: string): string {
  if (address) return formatAddress({ name, address });
  return name ? clean(name) || unknown : unknown;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * /mail, read only. Every piece of mail text (subject, names, addresses, attachment names, body) is rendered as a
 * React text node, so markup in a message is shown as characters and never parsed. No link is prefetched: each one
 * opens mail, and only a click should read it.
 */
export function MailView(props: {
  english: boolean;
  /** null: the page could not be loaded because the mail configuration is invalid. */
  data: MailPageData | null;
  /** The thread list cursor of the current page, kept when a thread or a body is opened from it. */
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
          <Link className="underline" href={SETTINGS_HREF} prefetch={false}>{copy.connect}</Link>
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
              prefetch={false}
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
            {data.thread ? <ThreadView copy={copy} thread={data.thread} cursor={cursor} /> : null}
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
        {copy.lastSync}：{mailbox.lastSyncAt ? formatTime(mailbox.lastSyncAt, copy) : copy.neverSynced}
      </p>
      {mailbox.status === "AUTH_FAILED" && mailbox.isOwner ? (
        <p>
          {copy.authFailedOwner}{" "}
          <Link className="underline" href={SETTINGS_HREF} prefetch={false}>{copy.reconnect}</Link>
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
  const firstPage = <Link className="underline" href={mailHref({ mailboxId: mailbox.id })} prefetch={false}>{copy.firstPage}</Link>;
  return (
    <section className="min-w-0 space-y-3" data-mail-thread-list aria-label={copy.threads}>
      {data.cursorRejected ? (
        <p className="text-sm">{copy.cursorRejected} {firstPage}</p>
      ) : data.threads.length === 0 ? (
        <p className={cn("text-sm", MUTED)}>{copy.noThreads}</p>
      ) : (
        <ul className="min-w-0 divide-y divide-[color:var(--border)] rounded-[16px] border border-[color:var(--border)]">
          {data.threads.map((thread) => (
            <li key={thread.threadKey} className="min-w-0">
              <Link
                href={mailHref({ mailboxId: mailbox.id, threadKey: thread.threadKey, cursor })}
                prefetch={false}
                aria-current={data.thread?.threadKey === thread.threadKey ? "true" : undefined}
                className={cn(
                  "block min-w-0 px-3 py-2 text-sm hover:bg-[color:var(--surface-subtle)]",
                  WRAP,
                  data.thread?.threadKey === thread.threadKey && "bg-[color:var(--surface-subtle)]",
                )}
              >
                <span className="block font-medium text-[color:var(--foreground)]">{clean(thread.subject)}</span>
                <span className={cn("block text-xs", MUTED)}>
                  {thread.direction === "OUTBOUND" ? `${copy.sent} · ` : ""}
                  {formatSender(thread.fromName, thread.fromAddress, copy.unknownSender)} · {formatTime(thread.lastReceivedAt, copy)}
                  {thread.messageCount > 1 ? ` · ${thread.messageCount}` : ""}
                  {thread.hasAttachments ? ` · ${copy.attachmentMark}` : ""}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      {(cursor && !data.cursorRejected) || data.nextCursor ? (
        <div className="flex gap-4 text-sm">
          {cursor && !data.cursorRejected ? firstPage : null}
          {data.nextCursor ? (
            <Link className="underline" href={mailHref({ mailboxId: mailbox.id, cursor: data.nextCursor })} prefetch={false}>{copy.nextPage}</Link>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function ThreadView({ copy, thread, cursor }: { copy: Copy; thread: MailPageThread; cursor: string | null }) {
  return (
    <article className="min-w-0 space-y-4" data-mail-thread>
      <h2 className={cn("text-lg font-semibold text-[color:var(--foreground)]", WRAP)}>{clean(thread.subject)}</h2>
      {thread.messages.map((message) => (
        <MessageView
          key={message.id}
          copy={copy}
          message={message}
          body={thread.bodies[message.id]}
          openHref={mailHref({ mailboxId: thread.mailboxId, threadKey: thread.threadKey, cursor, messageId: message.id })}
        />
      ))}
    </article>
  );
}

function MessageView(props: { copy: Copy; message: MailMessageView; body: MailMessageBodyView | undefined; openHref: string }) {
  const { copy, message, body } = props;
  return (
    <section className="min-w-0 space-y-2 rounded-[16px] border border-[color:var(--border)] p-4" data-mail-message={message.id}>
      <div className={cn("space-y-1 text-xs", MUTED)}>
        <p className={cn("text-sm font-medium text-[color:var(--foreground)]", WRAP)} data-testid="mail-message-from">
          {formatSender(message.fromName, message.fromAddress, copy.unknownSender)}
        </p>
        <p>
          {message.direction === "OUTBOUND" ? `${copy.sent} · ` : ""}
          {formatTime(message.sentAt ?? message.receivedAt, copy)}
        </p>
        {message.to.length > 0 ? <p className={WRAP}>{copy.to}：{message.to.map(formatAddress).join(", ")}</p> : null}
        {message.cc.length > 0 ? <p className={WRAP}>{copy.cc}：{message.cc.map(formatAddress).join(", ")}</p> : null}
      </div>
      {message.attachments.length > 0 ? (
        <ul className={cn("space-y-1 text-xs", MUTED)} aria-label={copy.attachments}>
          {message.attachments.map((attachment) => (
            <li key={attachment.id} className={WRAP}>
              {clean(attachment.filename)} · {attachment.contentType} · {formatSize(attachment.sizeBytes)}
            </li>
          ))}
        </ul>
      ) : null}
      <MessageBody copy={copy} state={body?.bodyState ?? message.bodyState} body={body} openHref={props.openHref} />
    </section>
  );
}

function MessageBody(props: { copy: Copy; state: MailMessageView["bodyState"]; body: MailMessageBodyView | undefined; openHref: string }) {
  const { copy, state, body } = props;
  const placeholder = cn("text-sm", MUTED);
  if (state === "PURGED") return <p className={placeholder}>{copy.bodyPurged}</p>;
  if (state === "PARSE_FAILED") return <p className={placeholder}>{copy.bodyParseFailed}</p>;
  if (!body || body.text === null) {
    return (
      <p className={placeholder}>
        {copy.bodyNotLoaded}{" "}
        <Link className="underline" href={props.openHref} prefetch={false}>{copy.openBody}</Link>
      </p>
    );
  }
  return (
    <>
      <div className={cn("whitespace-pre-wrap text-sm text-[color:var(--foreground)]", WRAP)} data-testid="mail-message-body">
        {body.text}
      </div>
      {body.truncated ? <p className={placeholder}>{copy.truncated}</p> : null}
    </>
  );
}
