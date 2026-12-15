/**
 * Shapes returned by the member mail access module (lib/mail/access.ts). Every value here was read under the
 * viewer's own roster entry; none of them carries a credential reference.
 */

export type MailViewer = Readonly<{ workspaceId: string; userId: string }>;

export type MailboxKind = "PERSONAL" | "SHARED";
/** DISCONNECTING is never returned: a mailbox being disconnected is unreadable. */
export type MailboxReadableStatus = "PENDING_VERIFY" | "ACTIVE" | "AUTH_FAILED";
export type MailFolderRole = "INBOX" | "SENT";
export type MailDirection = "INBOUND" | "OUTBOUND";
export type MailBodyState = "STORED" | "PARSE_FAILED" | "PURGED";

/** One recipient as stored in MailMessage.toJson / ccJson, which hold a JSON array of these. */
export type MailAddress = { name: string | null; address: string };

export type MailboxView = {
  id: string;
  kind: MailboxKind;
  address: string;
  status: MailboxReadableStatus;
  lastSyncAt: Date | null;
  lastSyncErrorCode: string | null;
  /** True only for the owner of a personal mailbox. */
  isOwner: boolean;
};

/** One thread in a mailbox's thread list: its newest message plus counts over the whole thread. */
export type MailThreadSummary = {
  threadKey: string;
  /** Subject, sender and direction of the newest message (latest receivedAt, ties broken by message id). */
  subject: string;
  fromName: string | null;
  fromAddress: string | null;
  direction: MailDirection;
  lastReceivedAt: Date;
  messageCount: number;
  /** True when any message in the thread has attachments. */
  hasAttachments: boolean;
};

export type MailAttachmentView = { id: string; filename: string; contentType: string; sizeBytes: number };

/** A message header in a thread; the body is fetched separately with getMailMessageBody. */
export type MailMessageView = {
  id: string;
  folderRole: MailFolderRole;
  direction: MailDirection;
  subject: string;
  fromName: string | null;
  fromAddress: string | null;
  to: MailAddress[];
  cc: MailAddress[];
  sentAt: Date | null;
  receivedAt: Date;
  bodyState: MailBodyState;
  attachments: MailAttachmentView[];
};

export type MailThreadView = {
  mailboxId: string;
  threadKey: string;
  /** Subject of the newest message, as in MailThreadSummary. */
  subject: string;
  /** Oldest first (receivedAt, then message id). */
  messages: MailMessageView[];
};

export type MailMessageBodyView = { bodyState: MailBodyState; text: string | null; truncated: boolean };
