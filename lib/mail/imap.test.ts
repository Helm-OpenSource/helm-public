import { EventEmitter } from "node:events";
import net from "node:net";

import { ImapFlow, type ImapFlowOptions, type MessageStructureObject } from "imapflow";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  MailImapAnswerTooLarge,
  MailImapError,
  MailImapMessageUnreadable,
  classifyImapError,
  connectImapflow,
  createImapflowConnector,
  type ImapflowClient,
  type MailImapConnector,
} from "./imap";
import { hashRfcMessageId, normalizeMailSource } from "./normalize";
import { MAIL_NORMALIZE_SOURCE_MAX_BYTES } from "./sync";

const INPUT = { host: "imap.example.com", port: 993, address: "alice@example.com", password: "app-secret-alice" };

/** Stands in for ImapFlow: records every call and answers from queues the test fills. */
class FakeClient extends EventEmitter {
  calls: unknown[][] = [];
  connectError: unknown = null;
  searchResult: number[] | false = [];
  fetchRows: unknown[] = [];
  fetchOneResults: unknown[] = [];
  failNext: unknown = null;

  constructor(readonly options: ImapFlowOptions) {
    super();
  }
  private take() {
    const failure = this.failNext;
    this.failNext = null;
    if (failure) throw failure;
  }
  async connect() {
    this.calls.push(["connect"]);
    if (this.connectError) throw this.connectError;
  }
  async logout() {
    this.calls.push(["logout"]);
  }
  close() {
    this.calls.push(["close"]);
  }
  async list() {
    this.calls.push(["list"]);
    this.take();
    return [{ path: "INBOX", specialUse: "\\Inbox" }, { path: "已发送", specialUse: "\\Sent" }, { path: "Notes" }];
  }
  async mailboxOpen(path: string, options: unknown) {
    this.calls.push(["mailboxOpen", path, options]);
    this.take();
    return { path, uidValidity: 9n, uidNext: 42, exists: 3 };
  }
  async search(query: unknown, options: unknown) {
    this.calls.push(["search", query, options]);
    return this.searchResult;
  }
  fetch(range: unknown, query: unknown, options: unknown) {
    this.calls.push(["fetch", range, query, options]);
    const rows = this.fetchRows;
    return (async function* () {
      yield* rows;
    })();
  }
  async fetchOne(seq: unknown, query: unknown, options: unknown) {
    this.calls.push(["fetchOne", seq, query, options]);
    this.take();
    return this.fetchOneResults.shift();
  }
}

function fakeConnector(setup: (client: FakeClient) => void = () => {}): { connector: MailImapConnector; client: () => FakeClient } {
  let created: FakeClient | null = null;
  const connector = createImapflowConnector((options) => {
    created = new FakeClient(options);
    setup(created);
    return created as unknown as ImapflowClient;
  });
  return { connector, client: () => created! };
}

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
}

const imapError = (fields: Record<string, unknown>) => Object.assign(new Error("Command failed"), fields);

describe("mail / imap port over imapflow (injected client)", () => {
  it("connects over TLS with the deployment's host, no logger and no automatic IDLE", async () => {
    const { connector, client } = fakeConnector();
    await connector(INPUT);
    expect(client().options).toMatchObject({
      host: "imap.example.com",
      port: 993,
      secure: true,
      auth: { user: "alice@example.com", pass: "app-secret-alice" },
      logger: false,
      disableAutoIdle: true,
    });
    expect(client().options.socketTimeout).toBeGreaterThan(0);
    expect(client().listenerCount("error")).toBeGreaterThan(0);
  });

  it("bounds what one server answer may hold: a literal just over the parser's limit, a line of a few MiB", async () => {
    const { connector, client } = fakeConnector();
    await connector(INPUT);
    expect(client().options.maxLiteralSize).toBe(MAIL_NORMALIZE_SOURCE_MAX_BYTES + 64 * 1024);
    expect(client().options.maxLineLength).toBe(8 * 1024 * 1024);
  });

  it("a server that sends more than was asked for is cut to the limit and marked truncated", async () => {
    const header = Buffer.from("Subject: long\r\nContent-Type: text/plain\r\n\r\n");
    const { connector } = fakeConnector((fake) => {
      fake.fetchOneResults = [
        // A partial fetch of 100 bytes answered with the whole 300-byte message.
        { seq: 1, uid: 5, size: 300, source: Buffer.alloc(300, 0x61) },
        { seq: 1, uid: 6, bodyStructure: { type: "text/plain", encoding: "8bit", size: 40 }, headers: header },
        // The structure says 40 bytes, the part comes back far longer than the 100 asked for.
        { seq: 1, uid: 6, bodyParts: new Map([["text", Buffer.from("line one\r\n".repeat(50))]]) },
      ];
    });
    const session = await connector(INPUT);
    expect(await session.fetchSource(5, 100)).toEqual({ source: Buffer.alloc(100, 0x61), truncated: true });
    const parts = await session.fetchTextParts(6, 100);
    expect(parts.truncated).toBe(true);
    expect(parts.source.length).toBeLessThanOrEqual(100 + 200);
    expect(parts.source.toString()).toMatch(/line one\r\n$/u);
  });

  it("opens folders read-only and addresses every message by UID", async () => {
    const { connector, client } = fakeConnector((fake) => {
      fake.fetchRows = [
        { seq: 1, uid: 5, size: 300, internalDate: new Date("2026-12-01T00:00:00Z") },
        { seq: 2, uid: 6, size: 400, internalDate: "01-Dec-2026 01:00:00 +0000" },
      ];
      fake.searchResult = [3, 9];
      fake.fetchOneResults = [{ seq: 1, uid: 7, size: 120, source: Buffer.from("abc") }];
    });
    const session = await connector(INPUT);

    expect(await session.listFolders()).toEqual([
      { path: "INBOX", specialUse: "\\Inbox" },
      { path: "已发送", specialUse: "\\Sent" },
      { path: "Notes", specialUse: null },
    ]);
    expect(await session.openReadOnly("已发送")).toEqual({ uidValidity: 9n, uidNext: 42 });
    const since = new Date("2026-06-06T08:00:00Z");
    expect(await session.searchUidsSince(since)).toEqual([3, 9]);
    expect(await collect(session.fetchHeaders({ fromUid: 5 }))).toEqual([
      { uid: 5, sizeBytes: 300, internalDate: new Date("2026-12-01T00:00:00Z") },
      { uid: 6, sizeBytes: 400, internalDate: new Date("2026-12-01T01:00:00Z") },
    ]);
    await collect(session.fetchHeaders({ uids: [3, 9] }));
    expect(await collect(session.fetchHeaders({ uids: [] }))).toEqual([]);
    expect(await session.fetchSource(7, 100)).toEqual({ source: Buffer.from("abc"), truncated: true });
    await session.close();

    const calls = client().calls;
    expect(calls).toContainEqual(["mailboxOpen", "已发送", { readOnly: true }]);
    expect(calls).toContainEqual(["search", { since }, { uid: true }]);
    // Server-side attributes only: nothing the sender wrote, so no message can make the listing fail.
    const headerQuery = { uid: true, size: true, internalDate: true };
    expect(calls).toContainEqual(["fetch", "5:*", headerQuery, { uid: true }]);
    expect(calls).toContainEqual(["fetch", "3,9", headerQuery, { uid: true }]);
    expect(calls.filter((call) => call[0] === "fetch")).toHaveLength(2);
    expect(calls).toContainEqual(["fetchOne", "7", { uid: true, size: true, source: { maxLength: 100 } }, { uid: true }]);
    expect(calls.at(-1)).toEqual(["logout"]);
    expect(calls.some((call) => typeof call[0] === "string" && /store|flag|move|delete|expunge|append|copy/iu.test(call[0]))).toBe(false);
  });

  it("a listed message without the server's own date is a protocol error; the sender's Date header does not stand in", async () => {
    const { connector } = fakeConnector((fake) => {
      fake.fetchRows = [{ seq: 1, uid: 5, size: 300, envelope: { date: new Date("2026-12-01T00:00:00Z") } }];
    });
    const session = await connector(INPUT);
    await expect(collect(session.fetchHeaders({ fromUid: 5 }))).rejects.toMatchObject({ code: "protocol_error" });
  });

  it("reads each Message-ID from the header block within a bound, unfolded, and only from a field known to be whole", async () => {
    const folded = "Received: from relay\r\nmessage-ID:\r\n <folded@example.com>\r\nSubject: s\r\n\r\n";
    const { connector, client } = fakeConnector();
    const session = await connector(INPUT);
    client().fetchRows = [
      { seq: 1, uid: 5, headers: Buffer.from(folded) },
      // No Message-ID field: the server sends the blank line only.
      { seq: 2, uid: 6, headers: Buffer.from("\r\n") },
      // Cut at the bound: the last complete line may be folded on past the cut, a partial line is never read.
      { seq: 3, uid: 7, headers: Buffer.from("Subject: s\r\nMessage-ID: <cut@example.com>\r\n") },
      { seq: 4, uid: 8, headers: Buffer.from("Subject: s\r\nMessage-ID: <partial@exam") },
      // Cut further down: the field is followed by another, so it is whole.
      { seq: 5, uid: 9, headers: Buffer.from("Message-ID: <whole@example.com>\r\nSubject: s\r\nX-Long: aaa") },
      { seq: 6, uid: 10, headers: Buffer.from("Message-ID: <first@example.com>\r\nMessage-ID: <second@example.com>\r\n\r\n") },
    ];
    expect(await collect(session.fetchMessageIds({ fromUid: 5 }))).toEqual([
      { uid: 5, rfcMessageId: "<folded@example.com>" },
      { uid: 6, rfcMessageId: null },
      { uid: 7, rfcMessageId: null },
      { uid: 8, rfcMessageId: null },
      { uid: 9, rfcMessageId: "<whole@example.com>" },
      { uid: 10, rfcMessageId: "<first@example.com>" },
    ]);
    client().fetchRows = [];
    expect(await collect(session.fetchMessageIds({ uids: [] }))).toEqual([]);
    await collect(session.fetchMessageIds({ uids: [7] }));
    const query = { uid: true, bodyParts: [{ key: "HEADER", maxLength: 65_536 }] };
    expect(client().calls.filter((call) => call[0] === "fetch")).toEqual([
      ["fetch", "5:*", query, { uid: true }],
      ["fetch", "7", query, { uid: true }],
    ]);
    // The same key the parser derives from the whole message.
    const parsed = await normalizeMailSource(Buffer.from(`${folded}body\r\n`), { bodyMaxBytes: 1000, sourceTruncated: false });
    expect(hashRfcMessageId("<folded@example.com>")).toBe(parsed.rfcMessageIdHash);
  });

  it("an answer over either bound is told apart from other failures, and still reports protocol_error", async () => {
    const { connector, client } = fakeConnector();
    const session = await connector(INPUT);
    for (const code of ["LiteralTooLarge", "LineTooLarge"]) {
      // imapflow emits the stream's error, then the command in flight fails on the closed connection.
      client().emit("error", imapError({ code }));
      client().failNext = imapError({ code: "NoConnection" });
      const error = await session.fetchSource(7, 100).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(MailImapAnswerTooLarge);
      expect(error).toMatchObject({ code: "protocol_error", message: "protocol_error" });
    }
    client().failNext = imapError({ code: "CERT_HAS_EXPIRED" });
    const other = await session.fetchSource(7, 100).catch((caught: unknown) => caught);
    expect(other).toMatchObject({ code: "protocol_error" });
    expect(other).not.toBeInstanceOf(MailImapAnswerTooLarge);
  });

  it("a failed search is an error, never an empty result", async () => {
    const { connector } = fakeConnector((fake) => {
      fake.searchResult = false;
    });
    const session = await connector(INPUT);
    await expect(session.searchUidsSince(new Date())).rejects.toMatchObject({ code: "protocol_error" });
  });

  it("a message the server gives no data for is unreadable, recorded as a protocol error", async () => {
    const { connector } = fakeConnector((fake) => {
      // Expunged since it was listed, or an answer the client dropped; then a source fetch answered without the source.
      fake.fetchOneResults = [false, { seq: 1, uid: 7, size: 120 }];
    });
    const session = await connector(INPUT);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const error = await session.fetchSource(7, 100).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(MailImapMessageUnreadable);
      expect(error).toMatchObject({ code: "protocol_error", message: "protocol_error" });
    }
  });

  it("only a server's NO to the login is an authentication failure", () => {
    const cases: Array<[unknown, string]> = [
      [imapError({ authenticationFailed: true, responseStatus: "NO", serverResponseCode: "AUTHENTICATIONFAILED" }), "auth_failed"],
      [imapError({ authenticationFailed: true, responseStatus: "NO" }), "auth_failed"],
      // RFC 5530: a temporary failure, not a wrong password.
      [imapError({ authenticationFailed: true, responseStatus: "NO", serverResponseCode: "UNAVAILABLE" }), "unreachable"],
      // imapflow marks every LOGIN error as an authentication failure, a dropped connection included.
      [imapError({ authenticationFailed: true, code: "NoConnection" }), "unreachable"],
      [imapError({ authenticationFailed: true, code: "ETIMEOUT" }), "timeout"],
      [imapError({ authenticationFailed: true, responseStatus: "BAD" }), "protocol_error"],
      // Thrown by imapflow when no login method fits (LOGINDISABLED and the like): not the member's password.
      [Object.assign(new Error("Login is disabled"), { authenticationFailed: true }), "protocol_error"],
      [imapError({ code: "CONNECT_TIMEOUT" }), "timeout"],
      [imapError({ code: "GREETING_TIMEOUT" }), "timeout"],
      [imapError({ code: "ETIMEDOUT" }), "timeout"],
      [imapError({ code: "ECONNREFUSED" }), "unreachable"],
      [imapError({ code: "ENOTFOUND" }), "unreachable"],
      [imapError({ code: "EConnectionClosed" }), "unreachable"],
      [imapError({ code: "ClosedAfterConnectTLS" }), "unreachable"],
      [imapError({ code: "CERT_HAS_EXPIRED" }), "protocol_error"],
      [new Error("anything else"), "protocol_error"],
      [new MailImapError("timeout"), "timeout"],
    ];
    expect(cases.map(([error]) => classifyImapError(error))).toEqual(cases.map(([, code]) => code));
  });

  it("a connection error carries the closed code only, never the server text, address or password", async () => {
    const leak = imapError({ authenticationFailed: true, responseStatus: "NO", responseText: `bad password ${INPUT.password} for ${INPUT.address}` });
    const { connector, client } = fakeConnector((fake) => {
      fake.connectError = leak;
    });
    const error = await connector(INPUT).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MailImapError);
    expect(error).toMatchObject({ code: "auth_failed", message: "auth_failed" });
    expect((error as Error).cause).toBeUndefined();
    expect(JSON.stringify(error) + String(error) + (error as Error).stack).not.toMatch(/app-secret|alice@/u);
    expect(client().calls.at(-1)).toEqual(["close"]);
  });

  it("an error event after connecting does not escape and fails the next call with its own code", async () => {
    const { connector, client } = fakeConnector();
    const session = await connector(INPUT);
    client().emit("error", imapError({ code: "ETIMEOUT" }));
    client().failNext = imapError({ code: "NoConnection" });
    await expect(session.openReadOnly("INBOX")).rejects.toMatchObject({ code: "timeout" });
    // The event explains that one failure only; a later failure is classified by its own error.
    client().failNext = imapError({ code: "CERT_HAS_EXPIRED" });
    await expect(session.listFolders()).rejects.toMatchObject({ code: "protocol_error" });
  });

  it("abort drops the connection at once, without a LOGOUT round trip", async () => {
    const { connector, client } = fakeConnector();
    const session = await connector(INPUT);
    session.abort();
    expect(client().calls.at(-1)).toEqual(["close"]);
    expect(client().calls.some((call) => call[0] === "logout")).toBe(false);
  });

  describe("text parts of a message too large to fetch whole", () => {
    // multipart/mixed
    //   1   multipart/related
    //   1.1   multipart/alternative: 1.1.1 text/plain (GBK, base64), 1.1.2 text/html
    //   1.2   image/png, inline with a Content-ID (a logo the HTML shows)
    //   2   application/pdf attachment (base64)
    //   3   text/plain attachment
    const structure: MessageStructureObject = {
      type: "multipart/mixed",
      childNodes: [
        {
          part: "1",
          type: "multipart/related",
          childNodes: [
            {
              part: "1.1",
              type: "multipart/alternative",
              childNodes: [
                // BODYSTRUCTURE sizes are encoded sizes: 14 GBK bytes are 20 base64 characters.
                { part: "1.1.1", type: "text/plain", parameters: { charset: "GBK" }, encoding: "base64", size: 20 },
                { part: "1.1.2", type: "text/html", parameters: { charset: "utf-8" }, encoding: "quoted-printable", size: 500 },
              ],
            },
            { part: "1.2", type: "image/png", id: "<logo@example.com>", encoding: "base64", size: 4000, disposition: "inline" },
          ],
        },
        { part: "2", type: "application/pdf", encoding: "base64", size: 40_000, disposition: "attachment", dispositionParameters: { filename: "报告.pdf" } },
        { part: "3", type: "text/plain", encoding: "7bit", size: 120, disposition: "attachment", parameters: { name: "notes.txt" } },
      ],
    };
    const headers = Buffer.from(
      "Message-ID: <big@example.com>\r\nFrom: sender@example.com\r\nTo: alice@example.com\r\nSubject: =?UTF-8?B?5aSn5L+h?=\r\n" +
        "MIME-Version: 1.0\r\nContent-Type: multipart/mixed;\r\n boundary=\"outer\"\r\n\r\n",
    );
    // "您好，請查收。" in GBK, base64.
    const gbkBase64 = Buffer.from(Buffer.from("c4fabac3a3acd588b2e9cad5a1a3", "hex").toString("base64"));

    it("fetches the header and the plain-text part only, within the limit, and lists attachments from the structure", async () => {
      const { connector, client } = fakeConnector((fake) => {
        fake.fetchOneResults = [
          { seq: 1, uid: 7, bodyStructure: structure, headers },
          { seq: 1, uid: 7, bodyParts: new Map([["1.1.1", gbkBase64]]) },
        ];
      });
      const session = await connector(INPUT);
      const parts = await session.fetchTextParts(7, 2_000_000);

      const [first, second] = client().calls.filter((call) => call[0] === "fetchOne");
      expect(first).toEqual(["fetchOne", "7", { uid: true, bodyStructure: true, bodyParts: [{ key: "HEADER", maxLength: 262_144 }] }, { uid: true }]);
      expect(second).toEqual(["fetchOne", "7", { uid: true, bodyParts: [{ key: "1.1.1", maxLength: 2_000_000 - headers.length }] }, { uid: true }]);
      expect(parts.truncated).toBe(false);
      expect(parts.attachments).toEqual([
        { filename: "报告.pdf", contentType: "application/pdf", sizeBytes: 30_000 },
        { filename: "notes.txt", contentType: "text/plain", sizeBytes: 120 },
      ]);

      const mail = await normalizeMailSource(parts.source, { bodyMaxBytes: 1_048_576, sourceTruncated: parts.truncated });
      expect(mail).toMatchObject({ subject: "大信", textBody: "您好，請查收。", fromAddress: "sender@example.com", attachments: [] });
      expect(mail.rfcMessageIdHash).not.toBeNull();
    });

    it("a part longer than the limit is cut at a line end and marked truncated", async () => {
      const longPlain: MessageStructureObject = { type: "text/plain", parameters: { charset: "utf-8" }, encoding: "8bit", size: 50_000 };
      const body = Buffer.from("first line\r\nsecond line\r\nthird li");
      const header = Buffer.from("Subject: long\r\nContent-Type: text/plain\r\n\r\n");
      const { connector, client } = fakeConnector((fake) => {
        fake.fetchOneResults = [
          { seq: 1, uid: 8, bodyStructure: longPlain, headers: header },
          { seq: 1, uid: 8, bodyParts: new Map([["text", body]]) },
        ];
      });
      const session = await connector(INPUT);
      const parts = await session.fetchTextParts(8, 1000);
      // A single-part message has no part number: its body is TEXT.
      expect(client().calls.filter((call) => call[0] === "fetchOne")[1]![2]).toEqual({ uid: true, bodyParts: [{ key: "TEXT", maxLength: 1000 - header.length }] });
      expect(parts.truncated).toBe(true);
      expect(parts.attachments).toEqual([]);
      const mail = await normalizeMailSource(parts.source, { bodyMaxBytes: 1_048_576, sourceTruncated: true });
      expect(mail.textBody).toBe("first line\nsecond line\n");
      expect(mail.subject).toBe("long");
    });

    it("a body part the server answers empty is an empty body; a structure, header or part not answered at all is unreadable", async () => {
      const plain: MessageStructureObject = { type: "text/plain", parameters: { charset: "utf-8" }, encoding: "7bit", size: 0 };
      const header = Buffer.from("Subject: empty\r\n\r\n");
      const { connector } = fakeConnector((fake) => {
        fake.fetchOneResults = [
          // imapflow keeps the part's key for "", {0} and NIL, with no buffer as its value.
          { seq: 1, uid: 12, bodyStructure: plain, headers: header },
          { seq: 1, uid: 12, bodyParts: new Map([["text", undefined]]) },
          { seq: 1, uid: 13, bodyStructure: plain, headers: header },
          { seq: 1, uid: 13, bodyParts: new Map([["text", false]]) },
          { seq: 1, uid: 14, headers: header },
          { seq: 1, uid: 15, bodyStructure: plain },
          { seq: 1, uid: 16, bodyStructure: plain, headers: header },
          { seq: 1, uid: 16, bodyParts: new Map() },
        ];
      });
      const session = await connector(INPUT);
      for (const uid of [12, 13]) {
        const parts = await session.fetchTextParts(uid, 10_000);
        expect(parts.truncated).toBe(false);
        expect((await normalizeMailSource(parts.source, { bodyMaxBytes: 1000, sourceTruncated: false })).textBody).toBe("");
      }
      for (const uid of [14, 15, 16]) {
        await expect(session.fetchTextParts(uid, 10_000)).rejects.toBeInstanceOf(MailImapMessageUnreadable);
      }
    });

    it("attachment names and types from the structure are well-formed text", async () => {
      const lone: MessageStructureObject = {
        type: "multipart/mixed",
        childNodes: [{ part: "1", type: "application/x-\uD800", encoding: "base64", size: 8, disposition: "attachment", dispositionParameters: { filename: "\uD800A.pdf" } }],
      };
      const { connector } = fakeConnector((fake) => {
        fake.fetchOneResults = [{ seq: 1, uid: 11, bodyStructure: lone, headers: Buffer.from("Subject: s\r\n\r\n") }];
      });
      const session = await connector(INPUT);
      expect((await session.fetchTextParts(11, 10_000)).attachments).toEqual([{ filename: "\uFFFDA.pdf", contentType: "application/x-\uFFFD", sizeBytes: 6 }]);
    });

    it("uses the HTML part when there is no plain text, and still lists a message with no text at all", async () => {
      const htmlOnly: MessageStructureObject = {
        type: "multipart/mixed",
        childNodes: [
          { part: "1", type: "text/html", parameters: { charset: "utf-8" }, encoding: "7bit", size: 60 },
          { part: "2", type: "application/zip", encoding: "base64", size: 400, disposition: "attachment", dispositionParameters: { filename: "a.zip" } },
        ],
      };
      const { connector, client } = fakeConnector((fake) => {
        fake.fetchOneResults = [
          { seq: 1, uid: 9, bodyStructure: htmlOnly, headers: Buffer.from("Subject: notice\r\n\r\n") },
          { seq: 1, uid: 9, bodyParts: new Map([["1", Buffer.from("<p>Hello <b>there</b></p>")]]) },
          { seq: 1, uid: 10, bodyStructure: { type: "application/zip", encoding: "base64", size: 800 }, headers: Buffer.from("Subject: zip\r\n\r\n") },
        ];
      });
      const session = await connector(INPUT);
      const html = await session.fetchTextParts(9, 10_000);
      expect((await normalizeMailSource(html.source, { bodyMaxBytes: 1000, sourceTruncated: false })).textBody).toContain("Hello there");
      expect(html.attachments).toEqual([{ filename: "a.zip", contentType: "application/zip", sizeBytes: 300 }]);

      const none = await session.fetchTextParts(10, 10_000);
      expect(client().calls.filter((call) => call[0] === "fetchOne")).toHaveLength(3);
      expect(none.attachments).toEqual([{ filename: "", contentType: "application/zip", sizeBytes: 600 }]);
      expect((await normalizeMailSource(none.source, { bodyMaxBytes: 1000, sourceTruncated: false })).textBody).toBe("");
    });
  });
});

/**
 * A minimal IMAP server on loopback, enough for imapflow's real client to log in, list, EXAMINE, search and fetch.
 * It checks the wire protocol the sync relies on, which a fake client cannot.
 */
/**
 * stall: logs in and answers everything except a message source fetch, which it never answers.
 * huge: announces a message source far larger than the partial fetch asked for.
 * mute: greets, then never answers the login.
 */
type ServerMode = "ok" | "reject" | "drop" | "silent" | "stall" | "huge" | "mute";
const SOURCE = "Message-ID: <m3@example.com>\r\nSubject: hello\r\n\r\nbody\r\n";

async function startServer(mode: ServerMode): Promise<{ port: number; commands: string[]; connections: () => number; close: () => Promise<void> }> {
  const commands: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    if (mode === "silent") return;
    socket.write("* OK [CAPABILITY IMAP4rev1] ready\r\n");
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("latin1");
      for (let end = buffer.indexOf("\r\n"); end >= 0; end = buffer.indexOf("\r\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const [tag, ...rest] = line.split(" ");
        const command = rest.join(" ");
        commands.push(command.startsWith("LOGIN") ? "LOGIN" : command);
        const verb = command.toUpperCase();
        const reply = (text: string) => socket.write(`${text}\r\n`);
        if (verb.startsWith("LOGIN")) {
          if (mode === "mute") continue;
          if (mode === "drop") socket.destroy();
          else if (mode === "reject") reply(`${tag} NO [AUTHENTICATIONFAILED] invalid credentials`);
          else reply(`${tag} OK [CAPABILITY IMAP4rev1] logged in`);
        } else if (verb.startsWith("CAPABILITY")) {
          reply("* CAPABILITY IMAP4rev1");
          reply(`${tag} OK done`);
        } else if (verb === 'LIST "" ""') {
          // imapflow first asks for the hierarchy delimiter.
          reply('* LIST (\\Noselect) "/" ""');
          reply(`${tag} OK done`);
        } else if (verb.startsWith("LIST")) {
          reply('* LIST (\\HasNoChildren) "/" INBOX');
          reply('* LIST (\\HasNoChildren \\Sent) "/" Sent');
          reply(`${tag} OK done`);
        } else if (verb.startsWith("EXAMINE") || verb.startsWith("SELECT")) {
          reply("* FLAGS (\\Seen)");
          reply("* 1 EXISTS");
          reply("* OK [UIDVALIDITY 77] ok");
          reply("* OK [UIDNEXT 4] ok");
          reply(`${tag} OK [${verb.startsWith("EXAMINE") ? "READ-ONLY" : "READ-WRITE"}] done`);
        } else if (verb.startsWith("UID SEARCH")) {
          reply("* SEARCH 3");
          reply(`${tag} OK done`);
        } else if (verb.startsWith("UID FETCH") && verb.includes("BODY.PEEK[]")) {
          if (mode === "stall") continue;
          if (mode === "huge") {
            reply(`* 1 FETCH (UID 3 RFC822.SIZE 50000000 BODY[]<0> {50000000}`);
            continue;
          }
          reply(`* 1 FETCH (UID 3 RFC822.SIZE ${SOURCE.length} BODY[]<0> {${SOURCE.length}}\r\n${SOURCE})`);
          reply(`${tag} OK done`);
        } else if (verb.startsWith("UID FETCH") && verb.includes("BODY.PEEK[HEADER]")) {
          const header = SOURCE.slice(0, SOURCE.indexOf("\r\n\r\n") + 4);
          reply(`* 1 FETCH (UID 3 BODY[HEADER]<0> {${header.length}}\r\n${header})`);
          reply(`${tag} OK done`);
        } else if (verb.startsWith("UID FETCH")) {
          // Answers what was asked: the envelope only when it is requested.
          const envelope = verb.includes("ENVELOPE") ? ' ENVELOPE ("Thu, 03 Dec 2026 08:00:00 +0000" "hello" NIL NIL NIL NIL NIL NIL NIL "<m3@example.com>")' : "";
          reply(`* 1 FETCH (UID 3 RFC822.SIZE ${SOURCE.length} INTERNALDATE "03-Dec-2026 08:00:00 +0000"${envelope})`);
          reply(`${tag} OK done`);
        } else if (verb.startsWith("LOGOUT")) {
          reply("* BYE bye");
          reply(`${tag} OK done`);
          socket.end();
        } else {
          reply(`${tag} OK done`);
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    port,
    commands,
    connections: () => sockets.size,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

/** The production connector's options, pointed at the loopback server without TLS and with short timeouts. */
const loopbackConnector = (port: number) =>
  createImapflowConnector((options) => new ImapFlow({ ...options, host: "127.0.0.1", port, secure: false, greetingTimeout: 300, connectionTimeout: 1000 }));

describe("mail / imap port against a loopback IMAP server", () => {
  let stop: (() => Promise<void>) | null = null;
  afterEach(async () => {
    await stop?.();
    stop = null;
  });

  it("opens with EXAMINE, searches and fetches by UID, and fetches the source with BODY.PEEK", async () => {
    const server = await startServer("ok");
    stop = server.close;
    const session = await loopbackConnector(server.port)(INPUT);
    expect((await session.listFolders()).find((folder) => folder.path === "Sent")?.specialUse).toBe("\\Sent");
    expect(await session.openReadOnly("INBOX")).toEqual({ uidValidity: 77n, uidNext: 4 });
    expect(await session.searchUidsSince(new Date("2026-06-06T08:00:00Z"))).toEqual([3]);
    expect(await collect(session.fetchHeaders({ fromUid: 3 }))).toEqual([{ uid: 3, sizeBytes: SOURCE.length, internalDate: new Date("2026-12-03T08:00:00Z") }]);
    expect(await collect(session.fetchMessageIds({ uids: [3] }))).toEqual([{ uid: 3, rfcMessageId: "<m3@example.com>" }]);
    const fetched = await session.fetchSource(3, 1000);
    expect(fetched).toEqual({ source: Buffer.from(SOURCE), truncated: false });
    await session.close();

    expect(server.commands).toContainEqual("EXAMINE INBOX");
    expect(server.commands.some((command) => /^SELECT\b/iu.test(command))).toBe(false);
    expect(server.commands).toContainEqual("UID SEARCH SINCE 06-Jun-2026");
    expect(server.commands).toContainEqual("UID FETCH 3:* (UID INTERNALDATE RFC822.SIZE)");
    expect(server.commands).toContainEqual("UID FETCH 3 (UID BODY.PEEK[HEADER]<0.65536>)");
    expect(server.commands.find((command) => command.includes("BODY.PEEK[]"))).toMatch(/^UID FETCH 3 .*BODY\.PEEK\[\]<0\.1000>/u);
    expect(server.commands.some((command) => /\b(STORE|COPY|MOVE|EXPUNGE|APPEND)\b/u.test(command))).toBe(false);
  });

  it("a rejected login is auth_failed; a dropped login, a closed port and a silent server are not", async () => {
    for (const [mode, code] of [["reject", "auth_failed"], ["drop", "unreachable"], ["silent", "timeout"]] as const) {
      const server = await startServer(mode);
      stop = server.close;
      await expect(loopbackConnector(server.port)(INPUT)).rejects.toMatchObject({ code });
      await server.close();
      stop = null;
    }
    const closed = await startServer("ok");
    await closed.close();
    await expect(loopbackConnector(closed.port)(INPUT)).rejects.toMatchObject({ code: "unreachable" });
  });

  it("abort fails a fetch the server never answers at once, and close then returns", { timeout: 10_000 }, async () => {
    const server = await startServer("stall");
    stop = server.close;
    const session = await loopbackConnector(server.port)(INPUT);
    await session.openReadOnly("INBOX");
    const fetching = session.fetchSource(3, 1000).catch((error: unknown) => error);
    while (!server.commands.some((command) => command.includes("BODY.PEEK[]"))) await new Promise((resolve) => setTimeout(resolve, 10));

    const started = Date.now();
    session.abort();
    const error = await fetching;
    expect(error).toBeInstanceOf(MailImapError);
    // Later calls fail too, rather than answering "nothing found" from a client that still thinks a folder is open.
    await expect(collect(session.fetchHeaders({ fromUid: 1 }))).rejects.toBeInstanceOf(MailImapError);
    await expect(session.searchUidsSince(new Date())).rejects.toBeInstanceOf(MailImapError);
    await expect(session.fetchSource(3, 1000)).rejects.toBeInstanceOf(MailImapError);
    await expect(session.openReadOnly("INBOX")).rejects.toBeInstanceOf(MailImapError);
    await session.close();
    // Well inside the socket timeout: nothing waited for the server.
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("a literal over the bound fails the fetch at once instead of being read into memory", { timeout: 10_000 }, async () => {
    const server = await startServer("huge");
    stop = server.close;
    const session = await loopbackConnector(server.port)(INPUT);
    await session.openReadOnly("INBOX");
    const started = Date.now();
    await expect(session.fetchSource(3, 1000)).rejects.toBeInstanceOf(MailImapAnswerTooLarge);
    expect(Date.now() - started).toBeLessThan(2000);
    // The client dropped the connection: the next call fails as well, for that reason and not as another answer too large.
    const next = await session.openReadOnly("INBOX").catch((caught: unknown) => caught);
    expect(next).toBeInstanceOf(MailImapError);
    expect(next).not.toBeInstanceOf(MailImapAnswerTooLarge);
    await session.close();
  });

  it("aborting the signal gives up a login the server never answers, and drops the socket", { timeout: 10_000 }, async () => {
    const server = await startServer("mute");
    stop = server.close;
    const expired = new AbortController();
    const connecting = loopbackConnector(server.port)({ ...INPUT, signal: expired.signal }).catch((error: unknown) => error);
    while (!server.commands.includes("LOGIN")) await new Promise((resolve) => setTimeout(resolve, 10));

    const started = Date.now();
    expired.abort();
    expect(await connecting).toMatchObject({ code: "timeout" });
    expect(Date.now() - started).toBeLessThan(2000);
    await vi.waitFor(() => expect(server.connections()).toBe(0));
  });

  it("the exported connector is built from the same factory", () => {
    expect(typeof connectImapflow).toBe("function");
  });
});
