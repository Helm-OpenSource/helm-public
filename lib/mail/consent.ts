/**
 * Consent text shown on the connect page.
 *
 * Generated from the deployment's MailConfig so that what the page states
 * (folders, look-back window, retention, purge deadline) is what the system
 * does. The full member notice lives with the deployment and is linked
 * through `noticeUrl`. Bump MAIL_CONSENT_VERSION whenever the wording changes
 * in substance; members whose recorded version differs must confirm again.
 */

import { MAIL_DISCONNECT_PURGE_DEADLINE_HOURS, type MailConfig } from "@/lib/mail/config";

export const MAIL_CONSENT_VERSION = "2026-12-v1";

const DAYS_PER_YEAR = 365;

// Whole years read as years ("1 年", "3 years"); anything else stays in days.
function zhRetention(days: number): string {
  return days % DAYS_PER_YEAR === 0 ? `${days / DAYS_PER_YEAR} 年` : `${days} 天`;
}

function enCount(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

function enRetention(days: number): string {
  return days % DAYS_PER_YEAR === 0 ? enCount(days / DAYS_PER_YEAR, "year") : enCount(days, "day");
}

function zhParagraphs(config: MailConfig): string[] {
  return [
    `接入后，系统以只读方式同步你这个企业邮箱的「收件箱」和「已发送」两个文件夹，首次接入回看最近 ${config.backfillDays} 天。系统不会在邮箱里改标记、移动或删除任何邮件。`,
    `系统只保存邮件正文的纯文本；附件只记录文件名、类型和大小，不保存附件内容。正文保留 ${zhRetention(config.bodyRetentionDays)}，发件人、收件人、主题和时间等信头保留 ${zhRetention(config.headerRetentionDays)}，到期自动删除。你在邮箱里删掉的邮件，系统里要到保留期满才删除。`,
    "除你本人外，任何人（包括工作区所有者和管理员）都不能在系统里查看这个邮箱的邮件。",
    "接入即表示你同时同意 CAIO 读取这个邮箱的邮件正文，用来发现谁在等谁、哪件事卡住。不同意就不要接入。",
    `你可以随时断开。断开后系统立即停止同步、删除保存的专用密码，并在 ${MAIL_DISCONNECT_PURGE_DEADLINE_HOURS} 小时内删除这个邮箱在系统里的全部邮件数据。专用密码还需要你自己到企业邮箱网页端撤销。`,
  ];
}

function enParagraphs(config: MailConfig): string[] {
  return [
    `Once connected, the system syncs the "Inbox" and "Sent" folders of your company mailbox read-only, looking back ${enCount(config.backfillDays, "day")} on the first sync. It never changes flags, moves or deletes any message in your mailbox.`,
    `Only the plain-text body of each message is stored; for attachments only the file name, type and size are recorded, never their content. Bodies are kept for ${enRetention(config.bodyRetentionDays)} and headers (sender, recipients, subject and time) for ${enRetention(config.headerRetentionDays)}, then deleted automatically. Messages you delete in your mailbox stay in the system until their retention period ends.`,
    "No one but you, including workspace owners and administrators, can view this mailbox's messages in the system.",
    "Connecting also means you consent to CAIO reading the message bodies of this mailbox to find who is waiting on whom and what is stuck. If you do not agree, do not connect.",
    `You can disconnect at any time. The system then stops syncing at once, deletes the stored app password, and deletes all of this mailbox's mail data in the system within ${enCount(MAIL_DISCONNECT_PURGE_DEADLINE_HOURS, "hour")}. You also need to revoke the app password yourself in your mailbox's web settings.`,
  ];
}

export function buildMailConsentText(
  config: MailConfig,
  locale: "zh-CN" | "en-US",
): { version: string; paragraphs: string[]; noticeUrl: string | null } {
  return {
    version: MAIL_CONSENT_VERSION,
    paragraphs: locale === "en-US" ? enParagraphs(config) : zhParagraphs(config),
    noticeUrl: config.noticeUrl,
  };
}
