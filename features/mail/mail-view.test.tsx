// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { MailboxView, MailMessageBodyView, MailMessageView, MailThreadSummary } from "@/lib/mail/types";

// next/link puts nothing about prefetching into the DOM, so the stand-in records the prop the page passed.
vi.mock("next/link", () => ({
  default: ({ prefetch, href, children, ...rest }: ComponentProps<"a"> & { prefetch?: boolean | null; href: string }) => (
    <a href={href} data-prefetch={String(prefetch)} {...rest}>{children}</a>
  ),
}));

import { MailView } from "./mail-view";
import type { MailPageData } from "./page-loader";

const ownMailbox = (overrides: Partial<MailboxView> = {}): MailboxView => ({
  id: "mb-own",
  kind: "PERSONAL",
  address: "member@example.com",
  status: "ACTIVE",
  lastSyncAt: new Date("2026-12-01T08:00:00.000Z"),
  lastSyncErrorCode: null,
  isOwner: true,
  ...overrides,
});

const connection = (status: string): NonNullable<MailPageData["connection"]> => ({
  id: "mb-own",
  address: "member@example.com",
  status,
  consentVersion: "v1",
  lastSyncAt: null,
  lastSyncErrorCode: null,
  disconnectRequestedAt: status === "DISCONNECTING" ? new Date("2026-12-01T09:00:00.000Z") : null,
});

const message = (id: string, overrides: Partial<MailMessageView> = {}): MailMessageView => ({
  id,
  folderRole: "INBOX",
  direction: "INBOUND",
  subject: "Quarterly numbers",
  fromName: "Sender",
  fromAddress: "sender@example.com",
  to: [{ name: null, address: "member@example.com" }],
  cc: [],
  sentAt: null,
  receivedAt: new Date("2026-12-01T08:00:00.000Z"),
  bodyState: "STORED",
  attachments: [],
  ...overrides,
});

function pageWith(input: {
  messages?: MailMessageView[];
  bodies?: Record<string, MailMessageBodyView>;
  mailbox?: MailboxView | null;
  connection?: MailPageData["connection"];
  nextCursor?: string | null;
  withThread?: boolean;
  mailboxes?: MailboxView[];
  threads?: MailThreadSummary[];
  cursorRejected?: boolean;
}): MailPageData {
  const selected = input.mailbox === undefined ? ownMailbox() : input.mailbox;
  const messages = input.messages ?? [message("msg-1")];
  return {
    connection: input.connection === undefined ? connection("ACTIVE") : input.connection,
    mailboxes: input.mailboxes ?? (selected ? [selected] : []),
    selectedMailbox: selected,
    threads: input.threads ?? (selected
      ? [{
          threadKey: "thread-1", subject: "Quarterly numbers", fromName: "Sender", fromAddress: "sender@example.com",
          direction: "INBOUND", lastReceivedAt: new Date("2026-12-01T08:00:00.000Z"), messageCount: messages.length,
          hasAttachments: false,
        }]
      : []),
    nextCursor: input.nextCursor ?? null,
    cursorRejected: input.cursorRejected ?? false,
    thread: input.withThread === false || !selected
      ? null
      : {
          mailboxId: selected.id,
          threadKey: "thread-1",
          subject: messages[messages.length - 1].subject,
          messages,
          bodies: input.bodies ?? {},
        },
  };
}

function messageSection(id: string) {
  const section = document.querySelector(`[data-mail-message="${id}"]`);
  if (!(section instanceof HTMLElement)) throw new Error(`message ${id} not rendered`);
  return section;
}

afterEach(cleanup);

describe("MailView", () => {
  it("a body with markup is shown as text and nothing in it is executed", () => {
    const text = '<script>window.__mailPwned = true</script>\n<img src="x" onerror="window.__mailPwned = true">\nPlease see the numbers.';
    const subject = '<img src="y" onerror="window.__mailPwned = true">';
    render(
      <MailView
        english={false}
        data={pageWith({
          messages: [message("msg-1", { subject, fromName: "<b>Sender</b>" })],
          bodies: { "msg-1": { bodyState: "STORED", text, truncated: false } },
        })}
      />,
    );

    const body = within(messageSection("msg-1")).getByTestId("mail-message-body");
    expect(body.textContent).toBe(text);
    expect(document.querySelector("script")).toBeNull();
    expect(document.querySelector("img")).toBeNull();
    expect(document.querySelector("b")).toBeNull();
    expect(document.querySelector("[onerror]")).toBeNull();
    expect(screen.getAllByText(subject).length).toBeGreaterThan(0);
    expect((window as unknown as { __mailPwned?: boolean }).__mailPwned).toBeUndefined();
  });

  it("a very long unbroken string wraps instead of widening the page", () => {
    const unbroken = "x".repeat(4000);
    render(
      <MailView
        english={false}
        data={pageWith({
          messages: [message("msg-1", { subject: unbroken, fromAddress: `${"y".repeat(300)}@example.com` })],
          bodies: { "msg-1": { bodyState: "STORED", text: unbroken, truncated: false } },
        })}
      />,
    );

    const body = within(messageSection("msg-1")).getByTestId("mail-message-body");
    expect(body).toHaveClass("whitespace-pre-wrap", "[overflow-wrap:anywhere]");
    for (const element of [
      within(messageSection("msg-1")).getByTestId("mail-message-from"),
      document.querySelector("[data-mail-thread] h2"),
      document.querySelector('[data-mail-thread-list] a[href*="threadKey"]'),
    ]) {
      expect(element).toHaveClass("[overflow-wrap:anywhere]");
    }
    // The grid columns must be allowed to shrink below their content, or the wrapped text still widens them.
    expect(document.querySelector("[data-mail-thread]")).toHaveClass("min-w-0");
    expect(document.querySelector("[data-mail-thread-list]")).toHaveClass("min-w-0");
    expect(document.querySelector("[data-mail-page]")).toHaveClass("min-w-0");
  });

  it("a member with no mailbox is pointed to the settings page", () => {
    render(<MailView english={false} data={pageWith({ mailbox: null, connection: null })} />);

    const link = screen.getByRole("link", { name: "去设置页接入我的邮箱" });
    expect(link).toHaveAttribute("href", "/settings/mailbox");
    expect(document.querySelector("[data-mail-thread-list]")).toBeNull();
  });

  it("a member whose mailbox is being disconnected is told so, not asked to connect", () => {
    render(<MailView english={false} data={pageWith({ mailbox: null, connection: connection("DISCONNECTING") })} />);

    expect(screen.getByText("你的邮箱正在断开，邮件数据会被删除。")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "去设置页接入我的邮箱" })).toBeNull();
  });

  it("a failed mailbox tells its owner to reconnect; a pending one says verification is in progress", () => {
    const { unmount } = render(
      <MailView english={false} data={pageWith({ mailbox: ownMailbox({ status: "AUTH_FAILED" }), connection: connection("AUTH_FAILED") })} />,
    );
    const reconnect = screen.getByRole("link", { name: "去设置页重新接入" });
    expect(reconnect).toHaveAttribute("href", "/settings/mailbox");
    expect(screen.getByText("专用密码验证失败，邮箱已停止同步。")).toBeInTheDocument();
    unmount();

    render(
      <MailView
        english={false}
        data={pageWith({ mailbox: ownMailbox({ id: "mb-shared", kind: "SHARED", isOwner: false, status: "AUTH_FAILED" }) })}
      />,
    );
    expect(screen.getByText("这个邮箱已停止同步。")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "去设置页重新接入" })).toBeNull();
    cleanup();

    render(
      <MailView
        english
        data={pageWith({ mailbox: ownMailbox({ status: "PENDING_VERIFY" }), connection: connection("PENDING_VERIFY"), withThread: false })}
      />,
    );
    expect(screen.getByText("Verifying the mailbox. Mail appears after the first sync.")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Reconnect in settings" })).toBeNull();
  });

  it("a purged or unparseable body shows a placeholder, not an error", () => {
    render(
      <MailView
        english={false}
        data={pageWith({
          messages: [
            message("msg-old"),
            message("msg-purged", { bodyState: "PURGED" }),
            message("msg-failed", { bodyState: "PARSE_FAILED" }),
            message("msg-long"),
          ],
          bodies: {
            "msg-purged": { bodyState: "PURGED", text: null, truncated: false },
            "msg-failed": { bodyState: "PARSE_FAILED", text: null, truncated: false },
            "msg-long": { bodyState: "STORED", text: "前半段", truncated: true },
          },
        })}
      />,
    );

    expect(within(messageSection("msg-purged")).getByText("正文已超过保留期，已删除。")).toBeInTheDocument();
    expect(within(messageSection("msg-failed")).getByText("这封信的正文无法解析。")).toBeInTheDocument();
    // msg-old has no body entry: it was not loaded on this page, which is not the same as deleted. It can be opened.
    expect(within(messageSection("msg-old")).getByText("这封信的正文未在本页加载。")).toBeInTheDocument();
    const open = new URL(within(messageSection("msg-old")).getByRole("link", { name: "打开正文" }).getAttribute("href") ?? "", "https://helm.example.com");
    expect(Object.fromEntries(open.searchParams)).toEqual({ mailboxId: "mb-own", threadKey: "thread-1", messageId: "msg-old" });
    for (const id of ["msg-purged", "msg-failed"]) {
      expect(within(messageSection(id)).queryByRole("link", { name: "打开正文" })).toBeNull();
    }
    expect(within(messageSection("msg-long")).getByTestId("mail-message-body")).toHaveTextContent("前半段");
    expect(within(messageSection("msg-long")).getByText("正文过长，后面的内容已截断。")).toBeInTheDocument();
    for (const id of ["msg-purged", "msg-failed", "msg-old"]) {
      expect(within(messageSection(id)).queryByTestId("mail-message-body")).toBeNull();
    }
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("the thread list offers the next page when there is one", () => {
    const { unmount } = render(<MailView english={false} data={pageWith({ nextCursor: "cursor-2", withThread: false })} />);

    const next = screen.getByRole("link", { name: "下一页" });
    const href = new URL(next.getAttribute("href") ?? "", "https://helm.example.com");
    expect(href.pathname).toBe("/mail");
    expect(href.searchParams.get("mailboxId")).toBe("mb-own");
    expect(href.searchParams.get("cursor")).toBe("cursor-2");
    expect(href.searchParams.get("threadKey")).toBeNull();

    const thread = within(document.querySelector("[data-mail-thread-list]") as HTMLElement).getByRole("link", { name: /Quarterly numbers/ });
    const threadHref = new URL(thread.getAttribute("href") ?? "", "https://helm.example.com");
    expect(threadHref.searchParams.get("mailboxId")).toBe("mb-own");
    expect(threadHref.searchParams.get("threadKey")).toBe("thread-1");
    unmount();

    render(<MailView english={false} data={pageWith({ nextCursor: null, withThread: false })} />);
    expect(screen.queryByRole("link", { name: "下一页" })).toBeNull();
  });

  it("no mail link is prefetched", () => {
    const shared = ownMailbox({ id: "mb-shared", kind: "SHARED", address: "team@example.com", isOwner: false });
    render(
      <MailView
        english={false}
        cursor="cursor-1"
        data={pageWith({
          mailboxes: [ownMailbox(), shared],
          nextCursor: "cursor-2",
          messages: [message("msg-1")],
          connection: null,
        })}
      />,
    );

    const links = Array.from(document.querySelectorAll("a"));
    expect(links.length).toBeGreaterThanOrEqual(6);
    for (const link of links) expect(link, link.getAttribute("href") ?? "").toHaveAttribute("data-prefetch", "false");
  });

  it("strips bidirectional controls from names, recipients, subjects and attachment names, and lists the address beside the name", () => {
    const bidi = "\u202A\u202B\u202C\u202D\u202E\u2066\u2067\u2068\u2069\u200E\u200F";
    const spoof = (text: string) => `${text.slice(0, 2)}${bidi}${text.slice(2)}`;
    render(
      <MailView
        english={false}
        data={pageWith({
          threads: [{
            threadKey: "thread-1", subject: spoof("Invoice due"), fromName: spoof("Finance desk"), fromAddress: "sender@example.com",
            direction: "INBOUND", lastReceivedAt: new Date("2026-12-01T08:00:00.000Z"), messageCount: 1, hasAttachments: true,
          }],
          messages: [message("msg-1", {
            subject: spoof("Invoice due"),
            fromName: spoof("Finance desk"),
            to: [{ name: spoof("Member"), address: "member@example.com" }],
            cc: [{ name: spoof("Team"), address: "team@example.com" }],
            attachments: [{ id: "att-1", filename: spoof("invoice.pdf"), contentType: "application/pdf", sizeBytes: 2048 }],
          })],
        })}
      />,
    );

    const page = document.querySelector("[data-mail-page]")?.textContent ?? "";
    expect(page).not.toMatch(/[\u200E\u200F\u202A-\u202E\u2066-\u2069]/u);
    const item = within(document.querySelector("[data-mail-thread-list]") as HTMLElement).getByRole("link", { name: /Invoice due/ });
    expect(item).toHaveTextContent("Finance desk <sender@example.com>");
    const section = messageSection("msg-1");
    expect(within(section).getByTestId("mail-message-from")).toHaveTextContent("Finance desk <sender@example.com>");
    expect(section).toHaveTextContent("收件人：Member <member@example.com>");
    expect(section).toHaveTextContent("抄送：Team <team@example.com>");
    expect(within(section).getByText("invoice.pdf · application/pdf · 2 KB")).toBeInTheDocument();
    expect(document.querySelector("[data-mail-thread] h2")).toHaveTextContent(/^Invoice due$/);
  });

  it("shows times in the deployment time zone whatever the server's own zone is", () => {
    const zone = process.env.TZ;
    process.env.TZ = "UTC";
    try {
      render(
        <MailView
          english={false}
          data={pageWith({
            mailbox: ownMailbox({ lastSyncAt: new Date("2026-12-01T16:30:00.000Z") }),
            messages: [message("msg-1", { receivedAt: new Date("2026-12-01T16:45:00.000Z") })],
          })}
        />,
      );
      expect(screen.getByText(/最近同步/)).toHaveTextContent("2026/12/2 00:30");
      expect(messageSection("msg-1")).toHaveTextContent("2026/12/2 00:45");
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  it("a thread opened from a later page keeps that page's cursor, and the first page is one link away", () => {
    render(<MailView english={false} cursor="cursor-2" data={pageWith({ withThread: false })} />);

    const thread = within(document.querySelector("[data-mail-thread-list]") as HTMLElement).getByRole("link", { name: /Quarterly numbers/ });
    const href = new URL(thread.getAttribute("href") ?? "", "https://helm.example.com");
    expect(Object.fromEntries(href.searchParams)).toEqual({ mailboxId: "mb-own", cursor: "cursor-2", threadKey: "thread-1" });
    expect(screen.getByRole("link", { name: "回到第一页" })).toHaveAttribute("href", "/mail?mailboxId=mb-own");
  });

  it("several readable mailboxes get a switcher, and a mailbox that cannot be read says it was not found", () => {
    const shared = ownMailbox({ id: "mb-shared", kind: "SHARED", address: "team@example.com", isOwner: false });
    const { unmount } = render(<MailView english={false} data={pageWith({ mailboxes: [ownMailbox(), shared], withThread: false })} />);

    const switcher = screen.getByRole("navigation", { name: "邮箱" });
    const links = within(switcher).getAllByRole("link");
    expect(links.map((link) => [link.textContent, link.getAttribute("href"), link.getAttribute("aria-current")])).toEqual([
      ["member@example.com", "/mail?mailboxId=mb-own", "page"],
      ["team@example.com", "/mail?mailboxId=mb-shared", null],
    ]);
    unmount();

    render(<MailView english={false} data={pageWith({ mailbox: null, mailboxes: [ownMailbox(), shared] })} />);
    expect(screen.getByText("找不到这个邮箱。")).toBeInTheDocument();
    expect(document.querySelector("[data-mail-thread-list]")).toBeNull();
  });

  it("lists each attachment by name, type and size", () => {
    render(
      <MailView
        english
        data={pageWith({
          messages: [message("msg-1", {
            attachments: [
              { id: "att-1", filename: "notes.txt", contentType: "text/plain", sizeBytes: 512 },
              { id: "att-2", filename: "deck.pdf", contentType: "application/pdf", sizeBytes: 3 * 1024 * 1024 },
            ],
          })],
        })}
      />,
    );

    const list = within(messageSection("msg-1")).getByRole("list", { name: "Attachments" });
    expect(within(list).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "notes.txt · text/plain · 512 B",
      "deck.pdf · application/pdf · 3.0 MB",
    ]);
    // Metadata only: an attachment offers nothing to download.
    expect(within(list).queryByRole("link")).toBeNull();
  });

  it("a cursor that no longer decodes says the page position expired and offers the first page", () => {
    render(<MailView english={false} cursor="stale" data={pageWith({ threads: [], cursorRejected: true, withThread: false })} />);

    expect(screen.getByText("翻页位置已失效。")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "回到第一页" })).toHaveAttribute("href", "/mail?mailboxId=mb-own");
    expect(screen.queryByText("这个邮箱里还没有邮件。")).toBeNull();
  });

  it("shows a generic notice when the page could not be loaded", () => {
    render(<MailView english data={null} />);

    expect(screen.getByText("Company mail is unavailable right now. Contact your administrator.")).toBeInTheDocument();
  });
});
