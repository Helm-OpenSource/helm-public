import type { PrismaClient } from "@prisma/client";

import { getMailMessageBody, getMailThread, listMailThreads, listReadableMailboxes } from "@/lib/mail/access";
import { getMyMailboxConnection } from "@/lib/mail/connect";
import type { MailboxView, MailMessageBodyView, MailThreadSummary, MailThreadView, MailViewer } from "@/lib/mail/types";

/**
 * Bodies loaded for one open thread, newest first. getMailThread returns every header of a thread, but each body is
 * its own query and may be as large as HELM_MEMBER_MAIL_BODY_MAX_BYTES (1 MiB by default), so a long thread would
 * otherwise cost one query and up to that much text per message on a single page. 20 bounds a page at 20 queries and
 * 20 times the body limit; the older messages keep their headers and say their body was not loaded here.
 */
export const MAX_THREAD_BODIES = 20;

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
  /** Only when a thread was requested and is readable in the selected mailbox. */
  thread: MailPageThread | null;
};

/**
 * Everything /mail shows, read only through the mail access module under the viewer's own roster entry. A mailbox id
 * that is not among the viewer's readable mailboxes selects nothing, the same as one that does not exist.
 */
export async function loadMailPage(
  db: PrismaClient,
  viewer: MailViewer,
  params: { mailboxId?: string; threadKey?: string; cursor?: string },
): Promise<MailPageData> {
  const [connection, mailboxes] = await Promise.all([
    getMyMailboxConnection(db, viewer),
    listReadableMailboxes(db, viewer),
  ]);
  const selectedMailbox = params.mailboxId === undefined
    ? mailboxes[0] ?? null
    : mailboxes.find((mailbox) => mailbox.id === params.mailboxId) ?? null;
  if (!selectedMailbox) {
    return { connection, mailboxes, selectedMailbox: null, threads: [], nextCursor: null, thread: null };
  }

  // null: the mailbox stopped being readable after it was listed, or the cursor does not decode.
  const page = await listMailThreads(db, viewer, { mailboxId: selectedMailbox.id, cursor: params.cursor ?? null });
  const thread = params.threadKey === undefined
    ? null
    : await loadThread(db, viewer, { mailboxId: selectedMailbox.id, threadKey: params.threadKey });
  return {
    connection,
    mailboxes,
    selectedMailbox,
    threads: page?.threads ?? [],
    nextCursor: page?.nextCursor ?? null,
    thread,
  };
}

async function loadThread(
  db: PrismaClient,
  viewer: MailViewer,
  input: { mailboxId: string; threadKey: string },
): Promise<MailPageThread | null> {
  const thread = await getMailThread(db, viewer, input);
  if (!thread) return null;
  const bodies: Record<string, MailMessageBodyView> = {};
  // One at a time, so a long thread does not take a page's worth of pool connections at once.
  for (const message of thread.messages.slice(-MAX_THREAD_BODIES)) {
    const body = await getMailMessageBody(db, viewer, { messageId: message.id });
    if (body) bodies[message.id] = body;
  }
  return { ...thread, bodies };
}
