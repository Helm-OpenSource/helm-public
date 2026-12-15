import { describe, expect, it } from "vitest";
import {
  MAIL_HTML_TO_TEXT_MAX_BYTES,
  MAIL_SUBJECT_MAX_CHARS,
  MailParseError,
  deriveThreadKey,
  hashRfcMessageId,
  normalizeMailSource,
} from "@/lib/mail/normalize";

const LIMITS = { bodyMaxBytes: 1_048_576, sourceTruncated: false };

/** Raw message bytes: header lines, a blank line, then the body (a string is written as UTF-8). */
function message(headers: string[], body: string | Buffer = ""): Buffer {
  return Buffer.concat([Buffer.from(`${headers.join("\r\n")}\r\n\r\n`), typeof body === "string" ? Buffer.from(body) : body]);
}

/** A UTF-8 subject as a run of encoded words on folded lines, so no single header line is over-long. */
function encodedSubject(subject: string): string {
  const chars = Array.from(subject);
  const words: string[] = [];
  for (let start = 0; start < chars.length; start += 20) {
    words.push(`=?UTF-8?B?${Buffer.from(chars.slice(start, start + 20).join("")).toString("base64")}?=`);
  }
  return `Subject: ${words.join("\r\n ")}`;
}

const BASE = ["From: Sender <sender@example.com>", "To: reader@example.com", "Subject: plain", "MIME-Version: 1.0"];
const PLAIN = "Content-Type: text/plain; charset=utf-8";
const SHA256_HEX = /^[0-9a-f]{64}$/;

describe("mail / normalize", () => {
  it("a GB2312 subject and a GBK body decode to the right Chinese text", async () => {
    // "季度对账单" in GB2312; "您好，請查收。" in GBK (請 is outside GB2312).
    const subject = Buffer.from("bcbeb6c8b6d4d5cbb5a5", "hex").toString("base64");
    const body = Buffer.from("c4fabac3a3acd588b2e9cad5a1a3", "hex");
    const mail = await normalizeMailSource(
      message(
        ["From: sender@example.com", `Subject: =?GB2312?B?${subject}?=`, "MIME-Version: 1.0", "Content-Type: text/plain; charset=GBK", "Content-Transfer-Encoding: 8bit"],
        body,
      ),
      LIMITS,
    );
    expect(mail.subject).toBe("季度对账单");
    expect(mail.textBody.trim()).toBe("您好，請查收。");
    expect(mail.textBody).not.toContain("�");
  });

  it("a GB18030 body decodes without replacement characters", async () => {
    // "𠀀中文€": a four-byte GB18030 sequence for a supplementary character, then two-byte ones.
    const body = Buffer.from("95328236d6d0cec4a2e3", "hex");
    const mail = await normalizeMailSource(
      message(["From: sender@example.com", "Subject: s", "Content-Type: text/plain; charset=GB18030", "Content-Transfer-Encoding: 8bit"], body),
      LIMITS,
    );
    expect(mail.textBody.trim()).toBe("𠀀中文€");
    expect(mail.textBody).not.toContain("�");
  });

  it("an HTML-only message becomes plain text without tags or script content", async () => {
    const html =
      "<html><head><style>p{color:red}</style><script>alert('secret-script')</script></head>" +
      "<body><p>通知&amp;提醒</p><div>第二行</div><img src=\"cid:logo\" alt=\"\"></body></html>";
    const single = message([...BASE, "Content-Type: text/html; charset=utf-8"], html);
    // The usual notification shape: the HTML part sits inside a multipart with an inline image.
    const related = message(
      [...BASE, "Content-Type: multipart/related; boundary=B"],
      [
        "--B",
        "Content-Type: text/html; charset=utf-8",
        "Content-Transfer-Encoding: base64",
        "",
        Buffer.from(html).toString("base64"),
        "--B",
        "Content-Type: image/png",
        "Content-ID: <logo>",
        "Content-Transfer-Encoding: base64",
        "",
        "iVBORw0KGgo=",
        "--B--",
        "",
      ].join("\r\n"),
    );
    for (const source of [single, related]) {
      const mail = await normalizeMailSource(source, LIMITS);
      expect(mail.textBody).toContain("通知&提醒");
      expect(mail.textBody).toContain("第二行");
      expect(mail.textBody).not.toMatch(/<[a-z/]/i);
      expect(mail.textBody).not.toContain("secret-script");
      expect(mail.textBody).not.toContain("color:red");
      expect(mail.textBody).not.toContain("iVBORw0KGgo");
    }
    // The logo the HTML shows in place is part of the body, not an attachment.
    expect((await normalizeMailSource(related, LIMITS)).attachments).toEqual([]);
  });

  it("an inline image the HTML does not reference is still listed as an attachment", async () => {
    const html = "<p>正文</p><img src=\"cid:shown\">";
    const mail = await normalizeMailSource(
      message(
        [...BASE, "Content-Type: multipart/related; boundary=B"],
        [
          "--B",
          "Content-Type: text/html; charset=utf-8",
          "",
          html,
          "--B",
          "Content-Type: image/png",
          "Content-ID: <shown>",
          "Content-Transfer-Encoding: base64",
          "",
          "iVBORw0KGgo=",
          "--B",
          "Content-Type: image/jpeg; name=photo.jpg",
          "Content-Disposition: inline; filename=photo.jpg",
          "Content-ID: <not-shown>",
          "Content-Transfer-Encoding: base64",
          "",
          "/9j/4AAQ",
          "--B--",
          "",
        ].join("\r\n"),
      ),
      LIMITS,
    );
    expect(mail.attachments).toEqual([{ filename: "photo.jpg", contentType: "image/jpeg", sizeBytes: 6 }]);
  });

  it("an ordinary attachment next to an embedded image is listed", async () => {
    const html = "<p>正文</p><img src=\"cid:logo\">";
    const mail = await normalizeMailSource(
      message(
        [...BASE, "Content-Type: multipart/mixed; boundary=OUT"],
        [
          "--OUT",
          "Content-Type: multipart/related; boundary=IN",
          "",
          "--IN",
          "Content-Type: text/html; charset=utf-8",
          "",
          html,
          "--IN",
          "Content-Type: image/png",
          "Content-ID: <logo>",
          "Content-Transfer-Encoding: base64",
          "",
          "iVBORw0KGgo=",
          "--IN--",
          "--OUT",
          "Content-Type: application/pdf",
          "Content-Disposition: attachment; filename=report.pdf",
          "Content-Transfer-Encoding: base64",
          "",
          Buffer.alloc(100, 1).toString("base64"),
          "--OUT--",
          "",
        ].join("\r\n"),
      ),
      LIMITS,
    );
    expect(mail.attachments).toEqual([{ filename: "report.pdf", contentType: "application/pdf", sizeBytes: 100 }]);
  });

  it("a body over the limit is cut on a character boundary and marked truncated", async () => {
    const cases = [
      { body: "汉".repeat(10), bodyMaxBytes: 10 }, // three-byte characters: 10 is not a multiple of 3
      { body: "𠀀".repeat(10), bodyMaxBytes: 10 }, // four-byte characters (surrogate pairs in JS)
      { body: "a𠀀".repeat(10), bodyMaxBytes: 7 },
    ];
    for (const { body, bodyMaxBytes } of cases) {
      const mail = await normalizeMailSource(message([...BASE, PLAIN, "Content-Transfer-Encoding: 8bit"], body), { bodyMaxBytes, sourceTruncated: false });
      expect(mail.truncated).toBe(true);
      expect(Buffer.byteLength(mail.textBody)).toBeLessThanOrEqual(bodyMaxBytes);
      expect(mail.bodyBytes).toBe(Buffer.byteLength(mail.textBody));
      expect(mail.textBody.length).toBeGreaterThan(0);
      expect(mail.textBody).not.toContain("�");
      expect(body.startsWith(mail.textBody)).toBe(true);
      // No lone high surrogate at the end: the last code point is whole.
      expect(Array.from(mail.textBody).every((char) => char.codePointAt(0)! < 0xd800 || char.codePointAt(0)! > 0xdfff)).toBe(true);
    }

    const exact = await normalizeMailSource(message([...BASE, PLAIN], "abcdef"), { bodyMaxBytes: 1_000, sourceTruncated: false });
    const atLimit = await normalizeMailSource(message([...BASE, PLAIN], "abcdef"), { bodyMaxBytes: exact.bodyBytes, sourceTruncated: false });
    expect(atLimit.truncated).toBe(false);
    expect(atLimit.textBody).toBe(exact.textBody);
  });

  it("a source that was cut at fetch time is marked truncated", async () => {
    const whole = message(
      [...BASE, "Content-Type: multipart/mixed; boundary=B"],
      [
        "--B",
        PLAIN,
        "",
        "正文开头",
        "--B",
        "Content-Type: application/pdf; name=report.pdf",
        "Content-Disposition: attachment; filename=report.pdf",
        "Content-Transfer-Encoding: base64",
        "",
        Buffer.alloc(3_000, 7).toString("base64"),
        "--B--",
        "",
      ].join("\r\n"),
    );
    const cut = whole.subarray(0, whole.length - 1_500);
    const mail = await normalizeMailSource(cut, { bodyMaxBytes: 1_048_576, sourceTruncated: true });
    expect(mail.truncated).toBe(true);
    expect(mail.textBody).toContain("正文开头");
    expect(mail.subject).toBe("plain");
    expect(mail.attachments.map((attachment) => attachment.filename)).toEqual(["report.pdf"]);
  });

  it("the thread key prefers the first reference, then in-reply-to, then the message id", async () => {
    const root = "<Root.1@Example.com>";
    const withReferences = await normalizeMailSource(
      message([...BASE, PLAIN, `Message-ID: <self.3@example.com>`, `In-Reply-To: <parent.2@example.com>`, `References: ${root} <parent.2@example.com>`], "x"),
      LIMITS,
    );
    const withInReplyTo = await normalizeMailSource(
      message([...BASE, PLAIN, `Message-ID: <self.2@example.com>`, `In-Reply-To: ${root}`], "x"),
      LIMITS,
    );
    const rootMessage = await normalizeMailSource(message([...BASE, PLAIN, `Message-ID: ${root}`], "x"), LIMITS);

    expect(withReferences.threadKey).toBe(hashRfcMessageId("<root.1@example.com>"));
    expect(withInReplyTo.threadKey).toBe(hashRfcMessageId(root));
    expect(rootMessage.threadKey).toBe(hashRfcMessageId(root));
    // A root and its replies land in one thread; the root's key is its own message id hash.
    expect(rootMessage.threadKey).toBe(rootMessage.rfcMessageIdHash);
    expect(withReferences.rfcMessageIdHash).toBe(hashRfcMessageId("self.3@example.com"));

    expect(hashRfcMessageId("root.1@example.com")).toMatch(SHA256_HEX);
    expect(hashRfcMessageId("  <Root.1@Example.com> ")).toBe(hashRfcMessageId("root.1@example.com"));

    const fallback = { references: [], inReplyTo: null, messageId: null, subject: "s", participants: ["a@example.com"] };
    expect(deriveThreadKey({ ...fallback, references: ["<a@example.com>", "<b@example.com>"], inReplyTo: "<c@example.com>", messageId: "<d@example.com>" })).toBe(
      hashRfcMessageId("a@example.com"),
    );
    expect(deriveThreadKey({ ...fallback, inReplyTo: "<c@example.com>", messageId: "<d@example.com>" })).toBe(hashRfcMessageId("c@example.com"));
    expect(deriveThreadKey({ ...fallback, messageId: "<d@example.com>" })).toBe(hashRfcMessageId("d@example.com"));

    // Both keys are stored, so their format is pinned to digests worked out apart from this code (sha256 of
    // "root.1@example.com", and of ["subject+participants","quarterly report",["a@example.com","b@example.com"]] as JSON):
    // a change to either rule must fail here, not quietly split threads already on disk.
    expect(hashRfcMessageId("<Root.1@Example.com>")).toBe("0a9ac72e060247f1a3703a8d67de1adaf828b049c81bc9ca90c2804a71899e42");
    expect(deriveThreadKey({ ...fallback, subject: "Re: Quarterly  Report", participants: ["B@example.com", "a@example.com", " a@example.com"] })).toBe(
      "6e6f7ed876c0da06f9724477d44647ab2ccd34117f595691257b1fcf1ec5bcca",
    );
  });

  it("a blank or bracket-only message id hashes to null", () => {
    for (const blank of ["", "   ", "<>", " < > ", "<<>>", "\r\n<>\t"]) {
      expect(hashRfcMessageId(blank)).toBeNull();
    }
    expect(hashRfcMessageId("<a@example.com>")).toMatch(SHA256_HEX);
  });

  it("a message with no message id and no date is still normalized", async () => {
    const mail = await normalizeMailSource(
      message(["From: Sender <Sender@Example.com>", "To: team: Reader <reader@example.com>, other@example.com;", "Cc: copy@example.com", "Subject: Re: 季度对账", PLAIN], "hello"),
      LIMITS,
    );
    expect(mail.rfcMessageIdHash).toBeNull();
    expect(mail.sentAt).toBeNull();
    expect(mail.fromName).toBe("Sender");
    expect(mail.fromAddress).toBe("sender@example.com");
    expect(mail.to).toEqual([
      { name: "Reader", address: "reader@example.com" },
      { name: null, address: "other@example.com" },
    ]);
    expect(mail.cc).toEqual([{ name: null, address: "copy@example.com" }]);
    expect(mail.threadKey).toMatch(SHA256_HEX);

    const participants = ["copy@example.com", "other@example.com", "reader@example.com", "sender@example.com"];
    const subjectKey = (subject: string, people: string[]) =>
      deriveThreadKey({ references: [], inReplyTo: null, messageId: null, subject, participants: people });
    expect(mail.threadKey).toBe(subjectKey("季度对账", participants));
    // Reply and forward prefixes, case, and participant order do not split a thread; other participants do.
    expect(subjectKey("回复：Re: 季度对账", ["SENDER@example.com", ...participants.slice(0, 3).reverse()])).toBe(mail.threadKey);
    expect(subjectKey("Fwd: 季度对账", participants)).toBe(mail.threadKey);
    expect(subjectKey("季度对账", participants.slice(1))).not.toBe(mail.threadKey);
    expect(subjectKey("另一件事", participants)).not.toBe(mail.threadKey);

    // An empty Message-ID is no id at all; an unparseable Date is no date (not the time of parsing).
    const blank = await normalizeMailSource(message([...BASE, PLAIN, "Message-ID: <>", "Date: not a date"], "x"), LIMITS);
    expect(blank.rfcMessageIdHash).toBeNull();
    expect(blank.sentAt).toBeNull();
    const dated = await normalizeMailSource(message([...BASE, PLAIN, "Date: Tue, 01 Dec 2026 09:30:00 +0800"], "x"), LIMITS);
    expect(dated.sentAt?.toISOString()).toBe("2026-12-01T01:30:00.000Z");
    // The trailing zone comment many mail servers add does not stop the date from parsing.
    const commented = await normalizeMailSource(message([...BASE, PLAIN, "Date: Tue, 01 Dec 2026 09:30:00 +0800 (CST)"], "x"), LIMITS);
    expect(commented.sentAt?.toISOString()).toBe("2026-12-01T01:30:00.000Z");
  });

  it("attachments yield metadata only", async () => {
    const pdf = Buffer.alloc(1_234, 1);
    const mail = await normalizeMailSource(
      message(
        [...BASE, "Content-Type: multipart/mixed; boundary=B"],
        [
          "--B",
          PLAIN,
          "",
          "见附件",
          "--B",
          "Content-Type: application/pdf",
          `Content-Disposition: attachment; filename="=?UTF-8?B?${Buffer.from("对账单.pdf").toString("base64")}?="`,
          "Content-Transfer-Encoding: base64",
          "",
          pdf.toString("base64"),
          "--B",
          "Content-Type: application/octet-stream",
          "Content-Disposition: attachment",
          "Content-Transfer-Encoding: base64",
          "",
          Buffer.from("abc").toString("base64"),
          "--B--",
          "",
        ].join("\r\n"),
      ),
      LIMITS,
    );
    expect(mail.attachments).toEqual([
      { filename: "对账单.pdf", contentType: "application/pdf", sizeBytes: 1_234 },
      { filename: "", contentType: "application/octet-stream", sizeBytes: 3 },
    ]);
    expect(mail.textBody.trim()).toBe("见附件");
  });

  it("an over-long subject is cut to 1000 characters", async () => {
    expect(MAIL_SUBJECT_MAX_CHARS).toBe(1000);
    const long = "主".repeat(1_500);
    const mail = await normalizeMailSource(message([encodedSubject(long), "From: sender@example.com", PLAIN], "x"), LIMITS);
    expect(mail.subject).toBe("主".repeat(1_000));

    // A supplementary character sitting on the limit is kept whole, not halved.
    const edge = `${"a".repeat(999)}𠀀${"b".repeat(10)}`;
    const cut = await normalizeMailSource(message([encodedSubject(edge), "From: sender@example.com", PLAIN], "x"), LIMITS);
    expect(Array.from(cut.subject)).toHaveLength(1_000);
    expect(cut.subject.endsWith("𠀀")).toBe(true);
  });

  it("sender name, sender address and attachment fields fit their storage columns", async () => {
    const longName = "名".repeat(300);
    const longAddress = `${"a".repeat(330)}@example.com`;
    const mail = await normalizeMailSource(
      message(
        [`From: =?UTF-8?B?${Buffer.from(longName).toString("base64")}?= <${longAddress}>`, "Subject: s", "Content-Type: multipart/mixed; boundary=B"],
        [
          "--B",
          PLAIN,
          "",
          "x",
          "--B",
          `Content-Type: application/x-${"z".repeat(200)}`,
          `Content-Disposition: attachment; filename="${"f".repeat(300)}.txt"`,
          "",
          "y",
          "--B--",
          "",
        ].join("\r\n"),
      ),
      LIMITS,
    );
    expect(mail.fromName).toBe("名".repeat(255));
    // An address longer than any valid one is not cut into a different address.
    expect(mail.fromAddress).toBeNull();
    expect(mail.attachments[0]!.filename).toHaveLength(255);
    expect(mail.attachments[0]!.contentType.length).toBeLessThanOrEqual(127);
  });

  it("names, subject and file names are well-formed text even when an encoded word carries a lone surrogate", async () => {
    // UTF-16BE bytes D8 00 00 41: a high surrogate with nothing after it, then "A".
    const lone = "=?UTF-16BE?B?2AAAQQ==?=";
    const mail = await normalizeMailSource(
      message(
        [`From: ${lone} <sender@example.com>`, `To: ${lone} <reader@example.com>`, `Subject: ${lone}`, "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="b"'],
        ["--b", PLAIN, "", "hello", "--b", `Content-Type: application/pdf; name="${lone}"`, `Content-Disposition: attachment; filename="${lone}"`,
          "Content-Transfer-Encoding: base64", "", "AAAA", "--b--", ""].join("\r\n"),
      ),
      LIMITS,
    );
    expect(mail.subject).toBe("\uFFFDA");
    expect(mail.fromName).toBe("\uFFFDA");
    expect(mail.to).toEqual([{ name: "\uFFFDA", address: "reader@example.com" }]);
    expect(mail.attachments.map((attachment) => attachment.filename)).toEqual(["\uFFFDA"]);
  });

  it("a Date header outside the years the database can store gives no date", async () => {
    const sentAt = async (date: string) => (await normalizeMailSource(message([...BASE, PLAIN, `Date: ${date}`], "x"), LIMITS)).sentAt;
    expect(await sentAt("Fri, 01 Jan 10000 00:00:00 +0000")).toBeNull();
    expect(await sentAt("Tue, 31 Dec 0999 23:59:59 +0000")).toBeNull();
    expect(await sentAt("Fri, 31 Dec 9999 23:59:59 +0000")).toEqual(new Date("9999-12-31T23:59:59.000Z"));
    expect(await sentAt("Wed, 01 Jan 1000 00:00:00 +0000")).toEqual(new Date("1000-01-01T00:00:00.000Z"));
  });

  it("a header block over the parser's per-part limit is a parse error, not a crash", async () => {
    // About 1.1 MiB of To addresses: the parser returns such a message without any headers at all.
    const to = `To: ${Array.from({ length: 56_000 }, (_unused, n) => `r${n}@example.com`).join(",\r\n ")}`;
    const error = await normalizeMailSource(message(["From: sender@example.com", to, "Subject: s", PLAIN], "x"), LIMITS).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(MailParseError);
  });

  it("deeply nested HTML is cut before it is turned into text, so a large one is done in seconds", { timeout: 120_000 }, async () => {
    const html = `<html><body>${"<div>".repeat(380_000)}deep text</body></html>`;
    expect(Buffer.byteLength(html)).toBeGreaterThan(1_800_000);
    const started = Date.now();
    const outcome = await normalizeMailSource(message([...BASE, "Content-Type: text/html; charset=utf-8"], html), LIMITS).then(
      (mail) => mail,
      (caught: unknown) => caught,
    );
    expect(Date.now() - started).toBeLessThan(3000);
    // Whether the converter gets through 256 KiB of nesting depends on the runtime's stack size: with Node's default it
    // runs out of stack and the message is unreadable (stored as a placeholder); with a larger stack it is converted and
    // marked truncated. Either way it no longer holds up the worker for a minute.
    if (outcome instanceof MailParseError) return;
    expect(outcome).toMatchObject({ truncated: true });
  });

  it("HTML longer than the converter's limit is cut and the body marked truncated", async () => {
    const html = `<p>${"word ".repeat(80_000)}</p><p>tail marker</p>`;
    expect(Buffer.byteLength(html)).toBeGreaterThan(MAIL_HTML_TO_TEXT_MAX_BYTES);
    const mail = await normalizeMailSource(message([...BASE, "Content-Type: text/html; charset=utf-8"], html), LIMITS);
    expect(mail.truncated).toBe(true);
    expect(mail.textBody).toContain("word word");
    expect(mail.textBody).not.toContain("tail marker");
  });

  it("garbage input raises a parse error", async () => {
    const binary = Buffer.from(Array.from({ length: 256 }, (_, index) => (index * 37) % 256));
    const sources = [
      Buffer.alloc(0),
      binary,
      Buffer.from("this is not an email at all, secret-content"),
      // A header-shaped line alone does not make a message.
      Buffer.concat([Buffer.from("zz: secret-content\r\n\r\n"), binary]),
    ];
    for (const source of sources) {
      const error = await normalizeMailSource(source, LIMITS).then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(MailParseError);
      expect((error as Error).message).not.toContain("secret-content");
    }
  });
});
