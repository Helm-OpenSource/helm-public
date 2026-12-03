import { ImapFlow, type FetchMessageObject, type ImapFlowOptions, type MessageStructureObject } from "imapflow";

/**
 * Read-only IMAP port for the member mail sync, and its imapflow implementation. The port has no call that changes a
 * mailbox: folders are opened with EXAMINE and message data is fetched with BODY.PEEK, so flags stay as they are.
 *
 * Every failure leaves here as a MailImapError whose message is the closed code alone. imapflow's own errors can carry
 * the server's reply text, which may name the account, and are never passed on, not even as a cause.
 */

export type MailImapErrorCode = "auth_failed" | "unreachable" | "timeout" | "protocol_error";

export class MailImapError extends Error {
  constructor(readonly code: MailImapErrorCode) {
    super(code);
    this.name = "MailImapError";
  }
}

/**
 * A server answer over the client's bounds (MAX_LITERAL_BYTES, MAX_LINE_BYTES below). It is recorded like any garbled
 * answer, as `protocol_error`; the client has dropped the connection, so every later call on the session fails too.
 */
export class MailImapAnswerTooLarge extends MailImapError {
  constructor() {
    super("protocol_error");
    this.name = "MailImapAnswerTooLarge";
  }
}

/**
 * The server gave no data for a message it listed: the message was expunged meanwhile, or the answer was one the client
 * drops (imapflow discards a whole FETCH answer nested deeper than its parser allows, as a crafted BODYSTRUCTURE can
 * be). Recorded as `protocol_error`; the session is still usable.
 */
export class MailImapMessageUnreadable extends MailImapError {
  constructor() {
    super("protocol_error");
    this.name = "MailImapMessageUnreadable";
  }
}

/** What the server itself records for a message; nothing in it is written by the sender. */
export type MailImapHeader = { uid: number; sizeBytes: number; internalDate: Date };
export type MailImapAttachment = { filename: string; contentType: string; sizeBytes: number };
/**
 * A message too large to fetch whole, reduced to its header block and one text part, as a message source the parser
 * reads like any other. `truncated` is true when the text part was longer than the limit. Attachments are listed from
 * BODYSTRUCTURE; their sizes are estimated decoded sizes.
 */
export type MailImapTextParts = { source: Buffer; truncated: boolean; attachments: MailImapAttachment[] };

export interface MailImapSession {
  listFolders(): Promise<ReadonlyArray<{ path: string; specialUse: string | null }>>;
  openReadOnly(path: string): Promise<{ uidValidity: bigint; uidNext: number }>;
  /** UIDs whose internal date is on or after the day of `since`; IMAP SEARCH SINCE compares whole days. */
  searchUidsSince(since: Date): Promise<number[]>;
  /** Drain this before the next call on the same session: IMAP runs one command at a time. */
  fetchHeaders(range: { fromUid: number } | { uids: readonly number[] }): AsyncIterable<MailImapHeader>;
  /**
   * Each message's Message-ID, read from at most the first MESSAGE_ID_HEADER_MAX_BYTES of its header block; null when
   * it has none there. Drain it like fetchHeaders.
   */
  fetchMessageIds(range: { fromUid: number } | { uids: readonly number[] }): AsyncIterable<{ uid: number; rfcMessageId: string | null }>;
  /** The whole message, at most `maxBytes` of it. */
  fetchSource(uid: number, maxBytes: number): Promise<{ source: Buffer; truncated: boolean }>;
  /** The header block and the first readable text part, together at most `maxBytes`. */
  fetchTextParts(uid: number, maxBytes: number): Promise<MailImapTextParts>;
  /** Drops the connection now, without a LOGOUT: the call in flight and every later one fail with a MailImapError. */
  abort(): void;
  close(): Promise<void>;
}

/** `signal`: aborting it gives up a connection still being made; the connector closes it and fails with `timeout`. */
export type MailImapConnector = (input: {
  host: string;
  port: number;
  address: string;
  password: string;
  signal?: AbortSignal;
}) => Promise<MailImapSession>;

/** The part of imapflow the port uses; tests inject a stand-in. */
export type ImapflowClient = Pick<ImapFlow, "connect" | "logout" | "close" | "list" | "mailboxOpen" | "search" | "fetch" | "fetchOne" | "on">;

/** Room for the header block of a message fetched by parts; anything longer is cut at a line end. */
const HEADER_FETCH_MAX_BYTES = 256 * 1024;
/** Room for the header block a Message-ID is read from; a Message-ID further down is not found. */
const MESSAGE_ID_HEADER_MAX_BYTES = 64 * 1024;

// imapflow's stream errors for an answer over maxLiteralSize or maxLineLength (handler/imap-stream.js).
const OVER_BOUND_CODES = new Set(["LiteralTooLarge", "LineTooLarge"]);
// imapflow error codes (imap-flow.js) and Node socket errors.
const TIMEOUT_CODES = new Set(["CONNECT_TIMEOUT", "GREETING_TIMEOUT", "UPGRADE_TIMEOUT", "ETIMEOUT", "ETIMEDOUT"]);
const UNREACHABLE_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "NoConnection",
  "EConnectionClosed",
  "ClosedAfterConnectTLS",
  "ClosedAfterConnectText",
]);

/**
 * imapflow sets `authenticationFailed` on every error raised while LOGIN or AUTHENTICATE runs, a dropped connection
 * or socket timeout included, and on its own refusals when no login method fits. Only the server's tagged NO to the
 * login says the password was not accepted, so transport codes are checked first. A NO carrying the RFC 5530
 * UNAVAILABLE code is a temporary server failure, not a wrong password.
 */
export function classifyImapError(error: unknown): MailImapErrorCode {
  if (error instanceof MailImapError) return error.code;
  const fields = (typeof error === "object" && error !== null ? error : {}) as {
    code?: unknown;
    authenticationFailed?: unknown;
    responseStatus?: unknown;
    serverResponseCode?: unknown;
  };
  const code = typeof fields.code === "string" ? fields.code : "";
  if (TIMEOUT_CODES.has(code)) return "timeout";
  if (UNREACHABLE_CODES.has(code)) return "unreachable";
  if (fields.authenticationFailed === true && fields.responseStatus === "NO") {
    return fields.serverResponseCode === "UNAVAILABLE" ? "unreachable" : "auth_failed";
  }
  return "protocol_error";
}

function internalDateOf(message: FetchMessageObject): Date {
  const date = message.internalDate instanceof Date ? message.internalDate : new Date(message.internalDate ?? Number.NaN);
  if (Number.isNaN(date.getTime())) throw new MailImapError("protocol_error");
  return date;
}

/**
 * The first Message-ID field of a header block, unfolded, or null. A block cut at the fetch limit is read up to its last
 * complete line, and a field on that line may be folded on past the cut, so it is not taken.
 */
function messageIdOf(block: Buffer): string | null {
  const text = block.toString("utf8");
  const blank = text.search(/\r?\n\r?\n/u);
  const whole = blank >= 0 ? text.slice(0, blank) : text.slice(0, Math.max(0, text.lastIndexOf("\n")));
  const lines = whole.split(/\r?\n/u);
  const start = lines.findIndex((line) => /^message-id[ \t]*:/iu.test(line));
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && /^[ \t]/u.test(lines[end]!)) end += 1;
  if (blank < 0 && end === lines.length) return null;
  const value = [lines[start]!.slice(lines[start]!.indexOf(":") + 1), ...lines.slice(start + 1, end)].join("").trim();
  return value || null;
}

type Leaf = { node: MessageStructureObject; related: boolean };

/** Leaf parts in document order; an attached message is one leaf, not opened up. */
function leavesOf(node: MessageStructureObject, related = false): Leaf[] {
  if (node.childNodes?.length && node.type.startsWith("multipart/")) {
    return node.childNodes.flatMap((child) => leavesOf(child, node.type === "multipart/related"));
  }
  return [{ node, related }];
}

const isAttachmentDisposition = (node: MessageStructureObject) => node.disposition?.toLowerCase() === "attachment";
const isBodyText = (node: MessageStructureObject, type: string) => node.type.toLowerCase() === type && !isAttachmentDisposition(node);

function cutChars(value: string, max: number): string {
  const chars = Array.from(value);
  return chars.length <= max ? value : chars.slice(0, max).join("");
}

/**
 * The body text to fetch (plain text before HTML) and the attachments, as the parser would list them: neither text
 * rendering of the body, nor an inline image with a Content-ID inside multipart/related (the HTML shows it), is an
 * attachment. Whether the HTML really references such an image is not known without fetching it.
 */
function planTextParts(structure: MessageStructureObject): { text: MessageStructureObject | null; attachments: MailImapAttachment[] } {
  const leaves = leavesOf(structure);
  const text =
    leaves.find(({ node }) => isBodyText(node, "text/plain"))?.node ?? leaves.find(({ node }) => isBodyText(node, "text/html"))?.node ?? null;
  const attachments = leaves
    .filter(({ node, related }) => {
      if (node === text) return false;
      if (isAttachmentDisposition(node)) return true;
      if (isBodyText(node, "text/plain") || isBodyText(node, "text/html")) return false;
      return !(related && node.id);
    })
    .map(({ node }) => ({
      // The same column widths the parser's values are cut to, and well-formed like them (a decoded name can carry a
      // lone surrogate).
      filename: cutChars((node.dispositionParameters?.filename ?? node.parameters?.name ?? "").toWellFormed(), 255),
      contentType: cutChars((node.type || "application/octet-stream").toWellFormed(), 127),
      // BODYSTRUCTURE gives the encoded size; base64 carries three bytes in four.
      sizeBytes: node.encoding?.toLowerCase() === "base64" ? Math.floor(((node.size ?? 0) * 3) / 4) : (node.size ?? 0),
    }));
  return { text, attachments };
}

const MIME_HEADERS = new Set(["content-type", "content-transfer-encoding", "content-disposition", "mime-version"]);
const TRANSFER_ENCODINGS = new Set(["7bit", "8bit", "binary", "base64", "quoted-printable"]);

/** Header block without its MIME headers (folded continuation lines included) and without the closing blank line. */
function headersWithoutMime(block: Buffer): string {
  // latin1 keeps every byte as it was, so raw 8-bit header text survives the round trip.
  let text = block.toString("latin1");
  const blank = text.search(/\r?\n\r?\n/u);
  // A cut block ends at its last complete line.
  text = blank >= 0 ? text.slice(0, blank) : text.slice(0, Math.max(0, text.lastIndexOf("\n")));
  const kept: string[] = [];
  let keep = true;
  for (const line of text.split(/\r?\n/u)) {
    if (/^[ \t]/u.test(line)) {
      if (keep) kept.push(line);
      continue;
    }
    keep = !MIME_HEADERS.has(line.slice(0, line.indexOf(":")).trim().toLowerCase());
    if (keep && line) kept.push(line);
  }
  return kept.map((line) => `${line}\r\n`).join("");
}

/** A part cut at the fetch limit ends at its last line break, so no base64 quantum or quoted-printable escape is split. */
function cutAtLineEnd(body: Buffer, encoding: string): Buffer {
  const end = body.lastIndexOf(0x0a);
  if (end >= 0) return body.subarray(0, end + 1);
  return encoding === "base64" ? body.subarray(0, body.length - (body.length % 4)) : body;
}

/**
 * The part's type as a MIME header value. A BODYSTRUCTURE string can hold any byte, a line break included, so a type
 * not shaped like type/subtype is not written into the header.
 */
function contentTypeOf(part: MessageStructureObject): string {
  const type = part.type.toLowerCase();
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/u.test(type) ? type : "text/plain";
}

/** One message source of the kept headers and the text part, labelled with the part's own type, charset and encoding. */
function textMessage(headerBlock: Buffer, part: MessageStructureObject | null, body: Buffer): Buffer {
  if (!part) return Buffer.concat([Buffer.from(headersWithoutMime(headerBlock), "latin1"), Buffer.from("MIME-Version: 1.0\r\n\r\n")]);
  const charset = part.parameters?.charset;
  const encoding = part.encoding?.toLowerCase() ?? "7bit";
  const mime = [
    "MIME-Version: 1.0",
    `Content-Type: ${contentTypeOf(part)}${charset && /^[A-Za-z0-9._:+-]{1,40}$/u.test(charset) ? `; charset="${charset}"` : ""}`,
    `Content-Transfer-Encoding: ${TRANSFER_ENCODINGS.has(encoding) ? encoding : "8bit"}`,
  ];
  return Buffer.concat([Buffer.from(headersWithoutMime(headerBlock), "latin1"), Buffer.from(`${mime.join("\r\n")}\r\n\r\n`), body]);
}

/**
 * The largest literal (a counted block of bytes) and the longest line one server answer may hold; imapflow's defaults
 * are 1 GiB each. Every partial fetch asks for at most the sync's MAIL_NORMALIZE_SOURCE_MAX_BYTES (2 MiB), so a larger
 * literal there means the server ignored the limit. BODYSTRUCTURE cannot be fetched in part: a name the sender wrote
 * into it can exceed either bound. A line also grows with a long SEARCH answer. An answer over either bound drops the
 * connection and fails the call with MailImapAnswerTooLarge.
 */
const MAX_LITERAL_BYTES = 2 * 1024 * 1024 + 64 * 1024;
const MAX_LINE_BYTES = 8 * 1024 * 1024;

/** A server may ignore a partial fetch and send everything; what is over the limit is cut here. */
function cutTo(bytes: Buffer, maxBytes: number): { bytes: Buffer; cut: boolean } {
  return bytes.length > maxBytes ? { bytes: bytes.subarray(0, maxBytes), cut: true } : { bytes, cut: false };
}

const CONNECTION_TIMEOUT_MS = 30_000;
// imapflow's default is five minutes, half the sync lease; a healthy server answers well within a minute.
const SOCKET_TIMEOUT_MS = 60_000;

function openSession(client: ImapflowClient, state: { lastError: unknown }): MailImapSession {
  /**
   * An error event (a socket timeout, say) explains the failure of the call that follows it better than that call's own
   * error. It explains that one failure only, so it is used up there.
   */
  const guard = async <T>(operation: () => Promise<T>): Promise<T> => {
    try {
      return await operation();
    } catch (error) {
      const event = state.lastError;
      state.lastError = null;
      if ([event, error].some((cause) => OVER_BOUND_CODES.has((cause as { code?: unknown } | null)?.code as string))) throw new MailImapAnswerTooLarge();
      if (event === null && error instanceof MailImapMessageUnreadable) throw error;
      throw new MailImapError(classifyImapError(event ?? error));
    }
  };
  /** Every message of the range, collected inside the guard so a failure part way through is classified too. */
  const fetchEach = <T>(range: { fromUid: number } | { uids: readonly number[] }, query: Parameters<ImapflowClient["fetch"]>[1], row: (message: FetchMessageObject) => T) =>
    (async function* () {
      const target = "fromUid" in range ? `${range.fromUid}:*` : range.uids.join(",");
      if (!target) return;
      const rows: T[] = [];
      await guard(async () => {
        for await (const message of client.fetch(target, query, { uid: true })) rows.push(row(message));
      });
      yield* rows;
    })();
  const fetchOne = async (uid: number, query: Parameters<ImapflowClient["fetchOne"]>[1]) => {
    const message = await client.fetchOne(String(uid), query, { uid: true });
    // false: no FETCH answer for the message.
    if (!message) throw new MailImapMessageUnreadable();
    return message;
  };

  return {
    listFolders: () => guard(async () => (await client.list()).map((folder) => ({ path: folder.path, specialUse: folder.specialUse ?? null }))),
    openReadOnly: (path) =>
      guard(async () => {
        const opened = await client.mailboxOpen(path, { readOnly: true });
        // The sync places its first watermark from UIDNEXT; without one it cannot tell new mail from old.
        if (!Number.isSafeInteger(opened.uidNext) || opened.uidNext < 1) throw new MailImapError("protocol_error");
        return { uidValidity: BigInt(opened.uidValidity), uidNext: opened.uidNext };
      }),
    searchUidsSince: (since) =>
      guard(async () => {
        const uids = await client.search({ since }, { uid: true });
        // imapflow answers a failed SEARCH with false; read as "nothing found" it would end the back-fill for good.
        if (!Array.isArray(uids)) throw new MailImapError("protocol_error");
        return uids;
      }),
    // Server-side attributes only. The envelope is left out: the sender writes it, and it cannot be fetched in part.
    fetchHeaders: (range) =>
      fetchEach(range, { uid: true, size: true, internalDate: true }, (message) => ({
        uid: message.uid,
        sizeBytes: message.size ?? 0,
        internalDate: internalDateOf(message),
      })),
    fetchMessageIds: (range) =>
      fetchEach(range, { uid: true, bodyParts: [{ key: "HEADER", maxLength: MESSAGE_ID_HEADER_MAX_BYTES }] }, (message) => ({
        uid: message.uid,
        // A server that ignores the partial fetch sends more; only the bound is read.
        rfcMessageId: message.headers ? messageIdOf(cutTo(message.headers, MESSAGE_ID_HEADER_MAX_BYTES).bytes) : null,
      })),
    fetchSource: (uid, maxBytes) =>
      guard(async () => {
        const message = await fetchOne(uid, { uid: true, size: true, source: { maxLength: maxBytes } });
        if (!message.source) throw new MailImapMessageUnreadable();
        const source = cutTo(message.source, maxBytes);
        return { source: source.bytes, truncated: source.cut || (message.size ?? 0) > source.bytes.length };
      }),
    fetchTextParts: (uid, maxBytes) =>
      guard(async () => {
        const meta = await fetchOne(uid, { uid: true, bodyStructure: true, bodyParts: [{ key: "HEADER", maxLength: HEADER_FETCH_MAX_BYTES }] });
        if (!meta.bodyStructure || !meta.headers) throw new MailImapMessageUnreadable();
        const { text, attachments } = planTextParts(meta.bodyStructure);
        if (!text) return { source: textMessage(meta.headers, null, Buffer.alloc(0)), truncated: false, attachments };

        // A message that is not multipart has no part number; its body is TEXT.
        const key = text.part ?? "TEXT";
        const maxLength = Math.max(1, maxBytes - meta.headers.length);
        const message = await fetchOne(uid, { uid: true, bodyParts: [{ key, maxLength }] });
        // An empty part ("", a zero-length literal or NIL) keeps its key with no buffer; a part not answered has no key.
        if (!message.bodyParts?.has(key.toLowerCase())) throw new MailImapMessageUnreadable();
        const fetched = message.bodyParts.get(key.toLowerCase()) || Buffer.alloc(0);
        const body = cutTo(fetched, maxLength);
        const truncated = body.cut || (text.size ?? 0) > body.bytes.length;
        const kept = truncated ? cutAtLineEnd(body.bytes, text.encoding?.toLowerCase() ?? "") : body.bytes;
        return { source: textMessage(meta.headers, text, kept), truncated, attachments };
      }),
    // imapflow's close() destroys the socket and rejects the commands it was waiting on.
    abort: () => client.close(),
    close: async () => {
      try {
        await client.logout();
      } catch {
        // The connection is already gone; drop the socket so nothing is left open.
        client.close();
      }
    },
  };
}

export function createImapflowConnector(createClient: (options: ImapFlowOptions) => ImapflowClient): MailImapConnector {
  return async ({ host, port, address, password, signal }) => {
    const client = createClient({
      host,
      port,
      secure: true,
      auth: { user: address, pass: password },
      // imapflow's default logger records the account name.
      logger: false,
      disableAutoIdle: true,
      connectionTimeout: CONNECTION_TIMEOUT_MS,
      socketTimeout: SOCKET_TIMEOUT_MS,
      maxLiteralSize: MAX_LITERAL_BYTES,
      maxLineLength: MAX_LINE_BYTES,
    });
    const state: { lastError: unknown } = { lastError: null };
    // Without a listener an error event after connecting would be thrown out of the event loop and end the process.
    client.on("error", (error: unknown) => {
      state.lastError = error;
    });
    // Closing the socket fails a connect still in progress.
    const cancel = () => client.close();
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      if (signal?.aborted) throw new MailImapError("timeout");
      await client.connect();
      if (signal?.aborted) throw new MailImapError("timeout");
    } catch (error) {
      client.close();
      throw new MailImapError(signal?.aborted ? "timeout" : classifyImapError(error));
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
    return openSession(client, state);
  };
}

export const connectImapflow: MailImapConnector = createImapflowConnector((options) => new ImapFlow(options));
