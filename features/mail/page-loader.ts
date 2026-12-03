import type { PrismaClient } from "@prisma/client";

import { getMailMessageBody, getMailThread, listMailThreads, listReadableMailboxes } from "@/lib/mail/access";
import { getMyMailboxConnection } from "@/lib/mail/connect";
import type { MailboxView, MailMessageBodyView, MailThreadSummary, MailThreadView, MailViewer } from "@/lib/mail/types";

/**
 * At most this many bodies are loaded for one open thread, newest first: each body is its own query, while
 * getMailThread returns every header of the thread.
 */
export const MAX_THREAD_BODIES = 20;
/**
 * And at most this many UTF-8 bytes of body text in all. One body may be as large as HELM_MEMBER_MAIL_BODY_MAX_BYTES
 * (1 MiB by default), so a count alone let a page carry 20 MiB of text, which the page then holds twice (HTML and the
 * serialized tree). 2 MiB fits the newest message whole at the default body limit, and ordinary text mail of a few to
 * a few tens of KB per message reaches the 20-message limit long before the budget (not measured). A body that would
 * pass the budget is read but not kept, and nothing older is read after it; each message left out can be opened on
 * its own (params.messageId), bounded by the body limit alone.
 */
export const MAX_THREAD_BODY_BYTES = 2 * 1024 * 1024;

export type MailPageThread = MailThreadView & {
  /** By message id. A message without an entry had its body not loaded on this page. */
  bodies: Record<string, MailMessageBodyView>;
};

export type MailPageData = {
  /** The viewer's own personal mailbox in any state, DISCONNECTING included; null when they have none. */
  connection: Awaited<ReturnType<typeof getMyMailboxConnection>>;
  mailboxes: MailboxView[];
  /** The requested mailbox when it is readable, the first readable one when none was requested, otherwise null. */
  selectedMailbox: MailboxView | null;
  threads: MailThreadSummary[];
  nextCursor: string | null;
  /** A cursor was passed and the thread list came back null for it: the page position no longer holds. */
  cursorRejected: boolean;
  /** Only when a thread was requested and is readable in the selected mailbox. */
  thread: MailPageThread | null;
};

/**
 * Everything /mail shows, read only through the mail access module under the viewer's own roster entry. A mailbox id
 * that is not among the viewer's readable mailboxes selects nothing, the same as one that does not exist; a message id
 * that is not in the open thread is ignored.
 */
export async function loadMailPage(
  db: PrismaClient,
  viewer: MailViewer,
  params: { mailboxId?: string; threadKey?: string; cursor?: string; messageId?: string },
): Promise<MailPageData> {
  const [connection, mailboxes] = await Promise.all([
    getMyMailboxConnection(db, viewer),
    listReadableMailboxes(db, viewer),
  ]);
  const selectedMailbox = params.mailboxId === undefined
    ? mailboxes[0] ?? null
    : mailboxes.find((mailbox) => mailbox.id === params.mailboxId) ?? null;
  if (!selectedMailbox) {
    return { connection, mailboxes, selectedMailbox: null, threads: [], nextCursor: null, cursorRejected: false, thread: null };
  }

  // null: the mailbox stopped being readable after it was listed, or the cursor does not decode.
  const page = await listMailThreads(db, viewer, { mailboxId: selectedMailbox.id, cursor: params.cursor ?? null });
  const thread = params.threadKey === undefined
    ? null
    : await loadThread(db, viewer, { mailboxId: selectedMailbox.id, threadKey: params.threadKey }, params.messageId);
  return {
    connection,
    mailboxes,
    selectedMailbox,
    threads: page?.threads ?? [],
    nextCursor: page?.nextCursor ?? null,
    cursorRejected: page === null && params.cursor !== undefined,
    thread,
  };
}

async function loadThread(
  db: PrismaClient,
  viewer: MailViewer,
  input: { mailboxId: string; threadKey: string },
  messageId: string | undefined,
): Promise<MailPageThread | null> {
  const thread = await getMailThread(db, viewer, input);
  if (!thread) return null;
  const bodies: Record<string, MailMessageBodyView> = {};
  let bytes = 0;
  // Newest first and one at a time, so a long thread does not take a page's worth of pool connections at once.
  for (const message of thread.messages.slice(-MAX_THREAD_BODIES).reverse()) {
    const body = await getMailMessageBody(db, viewer, { messageId: message.id });
    if (!body) continue;
    bytes += Buffer.byteLength(body.text ?? "", "utf8");
    if (bytes > MAX_THREAD_BODY_BYTES) break;
    bodies[message.id] = body;
  }
  if (messageId !== undefined && !Object.hasOwn(bodies, messageId) && thread.messages.some((message) => message.id === messageId)) {
    const body = await getMailMessageBody(db, viewer, { messageId });
    if (body) bodies[messageId] = body;
  }
  return { ...thread, bodies };
}
