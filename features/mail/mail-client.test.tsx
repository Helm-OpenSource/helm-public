// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import type { MailboxView, MailMessageBodyView, MailMessageView } from "@/lib/mail/types";

import { MailClient } from "./mail-client";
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
}): MailPageData {
  const selected = input.mailbox === undefined ? ownMailbox() : input.mailbox;
  const messages = input.messages ?? [message("msg-1")];
  return {
    connection: input.connection === undefined ? connection("ACTIVE") : input.connection,
    mailboxes: selected ? [selected] : [],
    selectedMailbox: selected,
    threads: selected
      ? [{
          threadKey: "thread-1", subject: "Quarterly numbers", fromName: "Sender", fromAddress: "sender@example.com",
          direction: "INBOUND", lastReceivedAt: new Date("2026-12-01T08:00:00.000Z"), messageCount: messages.length,
          hasAttachments: false,
        }]
      : [],
    nextCursor: input.nextCursor ?? null,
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

describe("MailClient", () => {
  it("a body with markup is shown as text and nothing in it is executed", () => {
    const text = '<script>window.__mailPwned = true</script>\n<img src="x" onerror="window.__mailPwned = true">\nPlease see the numbers.';
    const subject = '<img src="y" onerror="window.__mailPwned = true">';
    render(
      <MailClient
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
      <MailClient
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
    render(<MailClient english={false} data={pageWith({ mailbox: null, connection: null })} />);

    const link = screen.getByRole("link", { name: "去设置页接入我的邮箱" });
    expect(link).toHaveAttribute("href", "/settings/mailbox");
    expect(document.querySelector("[data-mail-thread-list]")).toBeNull();
  });

  it("a member whose mailbox is being disconnected is told so, not asked to connect", () => {
    render(<MailClient english={false} data={pageWith({ mailbox: null, connection: connection("DISCONNECTING") })} />);

    expect(screen.getByText("你的邮箱正在断开，邮件数据会被删除。")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "去设置页接入我的邮箱" })).toBeNull();
  });

  it("a failed mailbox tells its owner to reconnect; a pending one says verification is in progress", () => {
    const { unmount } = render(
      <MailClient english={false} data={pageWith({ mailbox: ownMailbox({ status: "AUTH_FAILED" }), connection: connection("AUTH_FAILED") })} />,
    );
    const reconnect = screen.getByRole("link", { name: "去设置页重新接入" });
    expect(reconnect).toHaveAttribute("href", "/settings/mailbox");
    expect(screen.getByText("专用密码验证失败，邮箱已停止同步。")).toBeInTheDocument();
    unmount();

    render(
      <MailClient
        english={false}
        data={pageWith({ mailbox: ownMailbox({ id: "mb-shared", kind: "SHARED", isOwner: false, status: "AUTH_FAILED" }) })}
      />,
    );
    expect(screen.getByText("这个邮箱已停止同步。")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "去设置页重新接入" })).toBeNull();
    cleanup();

    render(
      <MailClient
        english
        data={pageWith({ mailbox: ownMailbox({ status: "PENDING_VERIFY" }), connection: connection("PENDING_VERIFY"), withThread: false })}
      />,
    );
    expect(screen.getByText("Verifying the mailbox. Mail appears after the first sync.")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Reconnect in settings" })).toBeNull();
  });

  it("a purged or unparseable body shows a placeholder, not an error", () => {
    render(
      <MailClient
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
    // msg-old has no body entry: it was not loaded on this page, which is not the same as deleted.
    expect(within(messageSection("msg-old")).getByText("这封较早的信正文未在本页加载。")).toBeInTheDocument();
    expect(within(messageSection("msg-long")).getByTestId("mail-message-body")).toHaveTextContent("前半段");
    expect(within(messageSection("msg-long")).getByText("正文过长，后面的内容已截断。")).toBeInTheDocument();
    for (const id of ["msg-purged", "msg-failed", "msg-old"]) {
      expect(within(messageSection(id)).queryByTestId("mail-message-body")).toBeNull();
    }
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("the thread list offers the next page when there is one", () => {
    const { unmount } = render(<MailClient english={false} data={pageWith({ nextCursor: "cursor-2", withThread: false })} />);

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

    render(<MailClient english={false} data={pageWith({ nextCursor: null, withThread: false })} />);
    expect(screen.queryByRole("link", { name: "下一页" })).toBeNull();
  });

  it("shows a generic notice when the page could not be loaded", () => {
    render(<MailClient english data={null} />);

    expect(screen.getByText("Company mail is unavailable right now. Contact your administrator.")).toBeInTheDocument();
  });
});
