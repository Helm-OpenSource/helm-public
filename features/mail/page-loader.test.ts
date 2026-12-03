import { Prisma, type PrismaClient } from "@prisma/client";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { MailConfigError } from "@/lib/mail/config";
import type { MailboxView, MailMessageView, MailThreadView, MailViewer } from "@/lib/mail/types";

const mail = vi.hoisted(() => ({
  listReadableMailboxes: vi.fn(),
  listMailThreads: vi.fn(),
  getMailThread: vi.fn(),
  getMailMessageBody: vi.fn(),
  getMyMailboxConnection: vi.fn(),
}));
const page = vi.hoisted(() => ({ enabled: true }));

vi.mock("@/lib/mail/access", () => ({
  listReadableMailboxes: mail.listReadableMailboxes,
  listMailThreads: mail.listMailThreads,
  getMailThread: mail.getMailThread,
  getMailMessageBody: mail.getMailMessageBody,
}));
vi.mock("@/lib/mail/connect", () => ({ getMyMailboxConnection: mail.getMyMailboxConnection }));
vi.mock("next/navigation", () => ({ notFound: () => { throw new Error("NEXT_NOT_FOUND"); } }));
vi.mock("@/lib/auth/session", () => ({
  getCurrentWorkspaceSession: async () => ({
    user: { id: "user-1" },
    workspace: { id: "ws-1", defaultLocale: "zh-CN" },
  }),
}));
vi.mock("@/lib/feature-flags", () => ({ isMemberMailEnabledForUser: () => page.enabled }));
vi.mock("@/lib/db", () => ({ db: untouchableDb() }));

import { loadMailPage, MAX_THREAD_BODIES } from "./page-loader";

/**
 * Any direct use of the client fails the test: a raw query, a transaction or a model delegate. The loader may only hand
 * it to the access functions. Other reads (symbols, `$$typeof`) come from the test matchers inspecting the value.
 */
function untouchableDb(): PrismaClient {
  const delegates = new Set(Object.values(Prisma.ModelName).map((name) => name[0].toLowerCase() + name.slice(1)));
  return new Proxy({}, {
    get(_target, property) {
      if (typeof property === "string" && ((property.startsWith("$") && property !== "$$typeof") || delegates.has(property))) {
        throw new Error(`page loader touched db.${property} directly`);
      }
      return undefined;
    },
  }) as PrismaClient;
}

const viewer: MailViewer = { workspaceId: "ws-1", userId: "user-1" };

const mailbox = (overrides: Partial<MailboxView> = {}): MailboxView => ({
  id: "mb-own",
  kind: "PERSONAL",
  address: "member@example.com",
  status: "ACTIVE",
  lastSyncAt: new Date("2026-12-01T08:00:00.000Z"),
  lastSyncErrorCode: null,
  isOwner: true,
  ...overrides,
});

const message = (index: number): MailMessageView => ({
  id: `msg-${index}`,
  folderRole: "INBOX",
  direction: "INBOUND",
  subject: `Subject ${index}`,
  fromName: "Sender",
  fromAddress: "sender@example.com",
  to: [{ name: null, address: "member@example.com" }],
  cc: [],
  sentAt: null,
  receivedAt: new Date(Date.UTC(2026, 10, 1, 0, index)),
  bodyState: "STORED",
  attachments: [],
});

const threadOf = (count: number): MailThreadView => ({
  mailboxId: "mb-own",
  threadKey: "thread-1",
  subject: `Subject ${count - 1}`,
  messages: Array.from({ length: count }, (_, index) => message(index)),
});

beforeEach(() => {
  for (const fn of Object.values(mail)) fn.mockReset();
  page.enabled = true;
  mail.getMyMailboxConnection.mockResolvedValue(null);
  mail.listReadableMailboxes.mockResolvedValue([mailbox()]);
  mail.listMailThreads.mockResolvedValue({ threads: [], nextCursor: null });
  mail.getMailThread.mockResolvedValue(null);
  mail.getMailMessageBody.mockImplementation(async (_db: unknown, _viewer: unknown, input: { messageId: string }) => ({
    bodyState: "STORED",
    text: `body of ${input.messageId}`,
    truncated: false,
  }));
});

describe("loadMailPage", () => {
  it("the page loader reads only through the access module and returns nothing for an unreadable mailbox id", async () => {
    const db = untouchableDb();

    const data = await loadMailPage(db, viewer, { mailboxId: "mb-someone-else", threadKey: "thread-1", cursor: "c1" });

    expect(data).toEqual({
      connection: null,
      mailboxes: [mailbox()],
      selectedMailbox: null,
      threads: [],
      nextCursor: null,
      thread: null,
    });
    expect(mail.listReadableMailboxes).toHaveBeenCalledWith(db, viewer);
    expect(mail.getMyMailboxConnection).toHaveBeenCalledWith(db, viewer);
    expect(mail.listMailThreads).not.toHaveBeenCalled();
    expect(mail.getMailThread).not.toHaveBeenCalled();
    expect(mail.getMailMessageBody).not.toHaveBeenCalled();

    // A mailbox that is listed but turns unreadable before the next read (or a cursor that does not decode) comes back
    // from the access module as null, and the page shows an empty list rather than failing.
    mail.listMailThreads.mockResolvedValue(null);
    const raced = await loadMailPage(db, viewer, { mailboxId: "mb-own", threadKey: "thread-1" });
    expect(raced.selectedMailbox).toEqual(mailbox());
    expect(raced.threads).toEqual([]);
    expect(raced.nextCursor).toBeNull();
    expect(raced.thread).toBeNull();
    expect(mail.getMailThread).toHaveBeenCalledWith(db, viewer, { mailboxId: "mb-own", threadKey: "thread-1" });
    expect(mail.getMailMessageBody).not.toHaveBeenCalled();
  });

  it("opens the first readable mailbox and passes the cursor through to the next page", async () => {
    const db = untouchableDb();
    const shared = mailbox({ id: "mb-shared", kind: "SHARED", address: "team@example.com", isOwner: false });
    mail.listReadableMailboxes.mockResolvedValue([mailbox(), shared]);
    const summary = {
      threadKey: "thread-1", subject: "Hello", fromName: null, fromAddress: "sender@example.com", direction: "INBOUND",
      lastReceivedAt: new Date("2026-12-01T00:00:00.000Z"), messageCount: 2, hasAttachments: false,
    };
    mail.listMailThreads.mockResolvedValue({ threads: [summary], nextCursor: "next-1" });

    const first = await loadMailPage(db, viewer, {});
    expect(first.selectedMailbox?.id).toBe("mb-own");
    expect(mail.listMailThreads).toHaveBeenLastCalledWith(db, viewer, { mailboxId: "mb-own", cursor: null });
    expect(first.threads).toEqual([summary]);
    expect(first.nextCursor).toBe("next-1");
    expect(first.thread).toBeNull();

    const second = await loadMailPage(db, viewer, { mailboxId: "mb-shared", cursor: "next-1" });
    expect(second.selectedMailbox).toEqual(shared);
    expect(mail.listMailThreads).toHaveBeenLastCalledWith(db, viewer, { mailboxId: "mb-shared", cursor: "next-1" });
  });

  it("loads the bodies of the newest messages of a thread only, up to the limit", async () => {
    const db = untouchableDb();
    const long = threadOf(MAX_THREAD_BODIES + 5);
    mail.getMailThread.mockResolvedValue(long);
    mail.getMailMessageBody.mockImplementation(async (_db: unknown, _viewer: unknown, input: { messageId: string }) =>
      input.messageId === "msg-24" ? null : { bodyState: "STORED", text: `body of ${input.messageId}`, truncated: false });

    const data = await loadMailPage(db, viewer, { threadKey: "thread-1" });

    const newest = long.messages.slice(-MAX_THREAD_BODIES).map((entry) => entry.id);
    expect(mail.getMailMessageBody.mock.calls.map(([, , input]) => input.messageId)).toEqual(newest);
    for (const [calledDb, calledViewer] of mail.getMailMessageBody.mock.calls) {
      expect(calledDb).toBe(db);
      expect(calledViewer).toBe(viewer);
    }
    expect(data.thread?.messages).toEqual(long.messages);
    // A body the access module no longer returns is left out, like the older bodies that were not loaded.
    expect(Object.keys(data.thread?.bodies ?? {}).sort()).toEqual(newest.filter((id) => id !== "msg-24").sort());
    expect(data.thread?.bodies["msg-23"]).toEqual({ bodyState: "STORED", text: "body of msg-23", truncated: false });
  });
});

describe("/mail page", () => {
  async function renderPage(searchParams: Record<string, string | string[] | undefined> = {}) {
    const { default: Page } = await import("@/app/(workspace)/mail/page");
    return renderToStaticMarkup(await Page({ searchParams: Promise.resolve(searchParams) }));
  }

  it("is not found while the switch is off and calls no mail function", async () => {
    page.enabled = false;

    await expect(renderPage({ mailboxId: "mb-own" })).rejects.toThrow("NEXT_NOT_FOUND");
    for (const fn of Object.values(mail)) expect(fn).not.toHaveBeenCalled();
  });

  it("shows a generic unavailable notice, without the key or any detail, when the mail configuration is invalid", async () => {
    const detail = "HELM_MEMBER_MAIL_DATABASE must be 1 to 64 lower-case letters, digits or underscores";
    mail.getMyMailboxConnection.mockRejectedValue(new MailConfigError(detail));
    mail.listReadableMailboxes.mockRejectedValue(new MailConfigError(detail));

    const html = await renderPage();

    expect(html).toContain("公司邮件暂时不可用");
    expect(html).not.toContain("HELM_MEMBER_MAIL");
    expect(html).not.toContain("lower-case");
  });

  it("lets any other failure reach the error page", async () => {
    mail.listReadableMailboxes.mockRejectedValue(new Error("connection lost"));

    await expect(renderPage()).rejects.toThrow("connection lost");
  });

  it("takes only single string parameters from the address", async () => {
    await renderPage({ mailboxId: ["mb-own", "mb-other"], threadKey: "thread-1", cursor: ["a", "b"] });

    expect(mail.listMailThreads).toHaveBeenCalledWith(expect.anything(), viewer, { mailboxId: "mb-own", cursor: null });
    expect(mail.getMailThread).toHaveBeenCalledWith(expect.anything(), viewer, { mailboxId: "mb-own", threadKey: "thread-1" });
  });
});
