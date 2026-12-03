import { createHash } from "node:crypto";
import { simpleParser, type AddressObject, type Attachment, type ParsedMail, type SimpleParserOptions } from "mailparser";
import type { MailAddress } from "./types";

/**
 * Turns one raw message source into the values the sync stores. Pure: no database, no network, no logging.
 * Addresses are trimmed and lower-cased, like Mailbox.address. Error messages never quote the source.
 */

export type NormalizedMail = {
  /** sha256 of the normalized Message-ID; null when the header is missing or empty. */
  rfcMessageIdHash: string | null;
  threadKey: string;
  subject: string;
  fromName: string | null;
  fromAddress: string | null;
  to: MailAddress[];
  cc: MailAddress[];
  /** From the Date header; null when it is missing or unparseable. */
  sentAt: Date | null;
  textBody: string;
  /** UTF-8 byte length of textBody as stored (after any cut). */
  bodyBytes: number;
  /** True when the body was cut here or the source was already cut at fetch time. */
  truncated: boolean;
  attachments: Array<{ filename: string; contentType: string; sizeBytes: number }>;
};

export class MailParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MailParseError";
  }
}

export const MAIL_SUBJECT_MAX_CHARS = 1000;

// Widths of the MailMessage / MailAttachment columns these values go into.
const FROM_NAME_MAX_CHARS = 255;
const FROM_ADDRESS_MAX_CHARS = 320;
const ATTACHMENT_FILENAME_MAX_CHARS = 255;
const ATTACHMENT_CONTENT_TYPE_MAX_CHARS = 127;

// simpleParser never rejects on arbitrary bytes, so a source carrying none of these is not a mail message.
const MESSAGE_HEADERS = ["from", "sender", "to", "cc", "subject", "date", "message-id", "content-type", "mime-version", "received"];

// Keep inline images as cid: links (not base64 data URIs) and skip the HTML renderings of the text we never use. The
// message itself is parsed without turning HTML into text: that conversion is done in htmlToText, on a bounded input.
const MESSAGE_PARSER_OPTIONS: SimpleParserOptions = {
  keepCidLinks: true,
  skipImageLinks: true,
  skipTextToHtml: true,
  skipTextLinks: true,
  skipHtmlToText: true,
};
const HTML_TO_TEXT_OPTIONS: SimpleParserOptions = { keepCidLinks: true, skipImageLinks: true, skipTextToHtml: true, skipTextLinks: true };
/**
 * The most HTML handed to the text converter. Its cost grows faster than the input on deeply nested markup: measured
 * on nested divs, 256 KiB took about 0.56 s, 512 KiB 3.6 s and 1.9 MiB about a minute, with the event loop blocked
 * throughout; the slowest of ten pathological shapes cut to 250 KiB, nested inline tags, took about 1.5 s. Longer HTML
 * is cut here and the body marked truncated.
 */
export const MAIL_HTML_TO_TEXT_MAX_BYTES = 256 * 1024;

/** MailMessage.sentAt and receivedAt are DATETIME columns, which hold the years 1000 to 9999. */
const DATETIME_MIN_MS = Date.UTC(1000, 0, 1);
const DATETIME_MAX_MS = Date.UTC(10000, 0, 1) - 1;
export function isStorableDateTime(date: Date): boolean {
  const time = date.getTime();
  return time >= DATETIME_MIN_MS && time <= DATETIME_MAX_MS;
}

const REPLY_PREFIX = /^\s*(?:re|fw|fwd|回复|答复|转发)\s*(?:\[\d+\])?\s*[:：]\s*/i;

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * sha256 of the id without angle brackets and surrounding blanks, lower-cased. "<>" or blank is no id (null):
 * hashing it would make unrelated messages collide on (mailbox, folder, hash).
 */
export function hashRfcMessageId(raw: string): string | null {
  const id = raw.trim().replace(/[<>]/g, "").trim().toLowerCase();
  return id ? sha256(id) : null;
}

function normalizeThreadSubject(subject: string): string {
  let rest = subject;
  for (let stripped = rest.replace(REPLY_PREFIX, ""); stripped !== rest; stripped = rest.replace(REPLY_PREFIX, "")) {
    rest = stripped;
  }
  return rest.replace(/\s+/g, " ").trim().toLowerCase();
}

export function deriveThreadKey(input: {
  references: string[];
  inReplyTo: string | null;
  messageId: string | null;
  subject: string;
  participants: string[];
}): string {
  for (const id of [...input.references, input.inReplyTo, input.messageId]) {
    const key = id === null ? null : hashRfcMessageId(id);
    if (key) return key;
  }
  const participants = [...new Set(input.participants.map((participant) => participant.trim().toLowerCase()).filter(Boolean))].sort();
  return sha256(JSON.stringify(["subject+participants", normalizeThreadSubject(input.subject), participants]));
}

function cutToChars(value: string, maxChars: number): string {
  const chars = Array.from(value);
  return chars.length <= maxChars ? value : chars.slice(0, maxChars).join("");
}

/** Cuts at the last UTF-8 character start at or before maxBytes, so no character is split. */
function cutToBytes(text: string, maxBytes: number): { text: string; bytes: number; cut: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return { text, bytes: bytes.length, cut: false };
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return { text: bytes.subarray(0, end).toString("utf8"), bytes: end, cut: true };
}

async function parse(source: Buffer): Promise<ParsedMail> {
  if (source.length === 0) throw new MailParseError("mail source is empty");
  const mail = await simpleParser(source, MESSAGE_PARSER_OPTIONS);
  // A header block over the parser's 1 MiB limit per part comes back with no headers at all.
  if (!mail.headers || !MESSAGE_HEADERS.some((key) => mail.headers.has(key))) throw new MailParseError("mail source has no message headers");
  return mail;
}

function addressesOf(field: AddressObject | AddressObject[] | undefined): MailAddress[] {
  const entries = (Array.isArray(field) ? field : field ? [field] : []).flatMap((object) => object.value);
  return entries
    .flatMap((entry) => entry.group ?? [entry])
    .flatMap((entry) => {
      const address = (entry.address ?? "").trim().toLowerCase();
      return address ? [{ name: entry.name.trim().toWellFormed() || null, address: address.toWellFormed() }] : [];
    });
}

/**
 * mailparser replaces an unparseable Date header with the time of parsing, so the raw header is read instead. The
 * sender writes this header; a date the column cannot hold is no date.
 */
function sentAtOf(mail: ParsedMail): Date | null {
  const line = mail.headerLines.find((header) => header.key === "date")?.line;
  if (!line) return null;
  const sentAt = new Date(line.slice(line.indexOf(":") + 1).replace(/\s+/g, " ").trim());
  return isStorableDateTime(sentAt) ? sentAt : null;
}

/**
 * mailparser turns HTML into text only when the root part is HTML; an HTML part inside a multipart (a notification
 * with an inline logo or an attachment) comes back as html alone. Re-parsing it as a one-part HTML message runs the
 * same converter, which drops tags, script and style.
 */
async function htmlToText(html: string): Promise<{ text: string; cut: boolean }> {
  const bounded = cutToBytes(html, MAIL_HTML_TO_TEXT_MAX_BYTES);
  const wrapped = Buffer.from(
    `Content-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from(bounded.text, "utf8").toString("base64")}\r\n`,
  );
  return { text: (await simpleParser(wrapped, HTML_TO_TEXT_OPTIONS)).text ?? "", cut: bounded.cut };
}

/** Content-IDs the HTML points at with cid: links (the same pattern mailparser uses to inline images). */
function cidsReferencedBy(html: string | false): Set<string> {
  return new Set(html ? Array.from(html.matchAll(/\bcid:([^'"\s]{1,256})/g), (match) => match[1]!) : []);
}

/**
 * A part of a multipart/related that the HTML shows in place (a logo, a signature image) is not something the
 * member sees as an attachment. mailparser's `related` only says the part has a Content-ID under multipart/related,
 * so the HTML must also reference it; an unreferenced one is still listed.
 */
function isEmbeddedImage(attachment: Attachment, embeddedCids: Set<string>): boolean {
  return attachment.related === true && attachment.cid !== undefined && embeddedCids.has(attachment.cid);
}

async function bodyTextOf(mail: ParsedMail): Promise<{ text: string; cut: boolean }> {
  if (mail.text?.trim()) return { text: mail.text, cut: false };
  if (mail.html) return htmlToText(mail.html);
  return { text: mail.text ?? "", cut: false };
}

/**
 * Any failure after the bytes are read (the parser's, or this module's on a shape it did not expect) is a parse error,
 * so one odd message becomes a placeholder rather than an error that stops the mailbox's sync on it for good. The
 * parser's own message can quote the source; it is not carried.
 */
export async function normalizeMailSource(
  source: Buffer,
  options: { bodyMaxBytes: number; sourceTruncated: boolean },
): Promise<NormalizedMail> {
  try {
    return await normalize(source, options);
  } catch (error) {
    if (error instanceof MailParseError) throw error;
    throw new MailParseError("mail source could not be parsed");
  }
}

/**
 * Text the sender controls can carry a lone surrogate (an encoded word in UTF-16, say), which the database driver may
 * refuse; it is replaced with U+FFFD before anything is stored.
 */
async function normalize(source: Buffer, options: { bodyMaxBytes: number; sourceTruncated: boolean }): Promise<NormalizedMail> {
  const mail = await parse(source);

  const from = addressesOf(mail.from)[0] ?? null;
  const to = addressesOf(mail.to);
  const cc = addressesOf(mail.cc);
  const subject = cutToChars((mail.subject ?? "").toWellFormed(), MAIL_SUBJECT_MAX_CHARS);
  const references = typeof mail.references === "string" ? [mail.references] : (mail.references ?? []);
  const bodyText = await bodyTextOf(mail);
  const body = cutToBytes(bodyText.text.toWellFormed(), options.bodyMaxBytes);
  const embeddedCids = cidsReferencedBy(mail.html);

  return {
    rfcMessageIdHash: mail.messageId === undefined ? null : hashRfcMessageId(mail.messageId),
    threadKey: deriveThreadKey({
      references,
      inReplyTo: mail.inReplyTo ?? null,
      messageId: mail.messageId ?? null,
      subject,
      participants: [from, ...to, ...cc].flatMap((participant) => (participant ? [participant.address] : [])),
    }),
    subject,
    fromName: from?.name ? cutToChars(from.name, FROM_NAME_MAX_CHARS) : null,
    // An address longer than the column is not a valid address; cutting it would store a different one.
    fromAddress: from && from.address.length <= FROM_ADDRESS_MAX_CHARS ? from.address : null,
    to,
    cc,
    sentAt: sentAtOf(mail),
    textBody: body.text,
    bodyBytes: body.bytes,
    truncated: options.sourceTruncated || bodyText.cut || body.cut,
    attachments: mail.attachments
      .filter((attachment) => !isEmbeddedImage(attachment, embeddedCids))
      .map((attachment) => ({
        filename: cutToChars((attachment.filename ?? "").toWellFormed(), ATTACHMENT_FILENAME_MAX_CHARS),
        contentType: cutToChars((attachment.contentType || "application/octet-stream").toWellFormed(), ATTACHMENT_CONTENT_TYPE_MAX_CHARS),
        sizeBytes: attachment.size,
      })),
  };
}
