import { describe, expect, it } from "vitest";
import { readMailConfig, type MailConfig } from "@/lib/mail/config";
import { MAIL_CONSENT_VERSION, buildMailConsentText } from "@/lib/mail/consent";

const BASE: MailConfig = readMailConfig({ HELM_MEMBER_MAIL_IMAP_HOST: "imap.example.com" });

function text(config: MailConfig, locale: "zh-CN" | "en-US"): string {
  return buildMailConsentText(config, locale).paragraphs.join("\n");
}

describe("mail / consent text", () => {
  it("the text states inbox and sent, 180 days, 1 year, 3 years and 24 hours from the configuration", () => {
    const zh = text(BASE, "zh-CN");
    for (const fragment of ["收件箱", "已发送", "180 天", "1 年", "3 年", "24 小时"]) {
      expect(zh).toContain(fragment);
    }
    const en = text(BASE, "en-US");
    for (const fragment of ["Inbox", "Sent", "180 days", "1 year", "3 years", "24 hours"]) {
      expect(en).toContain(fragment);
    }
  });

  it("only syncing stops at once; the app password goes with the mail data within the deadline", () => {
    // The web side only marks the mailbox for disconnect; the worker destroys
    // the credential, so the text must not promise immediate deletion.
    expect(text(BASE, "zh-CN")).toContain("立即停止同步，并在 24 小时内删除保存的专用密码");
    expect(text(BASE, "en-US")).toContain("stops syncing at once, and within 24 hours deletes the stored app password");
  });

  it("changing a configured number changes the text", () => {
    const changed: MailConfig = {
      ...BASE,
      backfillDays: 90,
      bodyRetentionDays: 730,
      headerRetentionDays: 1000,
    };
    const zh = text(changed, "zh-CN");
    expect(zh).toContain("90 天");
    expect(zh).toContain("2 年");
    expect(zh).toContain("1000 天");
    expect(zh).not.toContain("180 天");
    expect(zh).not.toContain("1 年");
    expect(zh).not.toContain("3 年");

    const en = text(changed, "en-US");
    expect(en).toContain("90 days");
    expect(en).toContain("2 years");
    expect(en).toContain("1000 days");
    expect(en).not.toContain("180 days");
    expect(en).not.toContain("1 year");
    expect(en).not.toContain("3 years");
  });

  it("the text says connecting also consents to CAIO reading", () => {
    expect(text(BASE, "zh-CN")).toContain("接入即表示你同时同意 CAIO 读取");
    expect(text(BASE, "en-US")).toContain("Connecting also means you consent to CAIO reading");
  });

  it("each locale gets its own text, with the version and the notice link", () => {
    const withNotice: MailConfig = { ...BASE, noticeUrl: "https://intranet.example.com/mail-notice" };
    const zh = buildMailConsentText(withNotice, "zh-CN");
    const en = buildMailConsentText(withNotice, "en-US");

    expect(MAIL_CONSENT_VERSION).toBe("2026-12-v1");
    for (const result of [zh, en]) {
      expect(result.version).toBe(MAIL_CONSENT_VERSION);
      expect(result.noticeUrl).toBe("https://intranet.example.com/mail-notice");
      expect(result.paragraphs.length).toBeGreaterThan(0);
      expect(result.paragraphs.every((paragraph) => paragraph.trim().length > 0)).toBe(true);
    }
    expect(zh.paragraphs.join("")).toMatch(/[一-鿿]/u);
    expect(en.paragraphs.join("")).not.toMatch(/[一-鿿]/u);
    expect(en.paragraphs).not.toEqual(zh.paragraphs);

    expect(buildMailConsentText(BASE, "zh-CN").noticeUrl).toBeNull();
  });
});
