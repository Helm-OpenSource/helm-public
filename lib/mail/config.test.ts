import { describe, expect, it } from "vitest";
import {
  MAIL_AUTH_FAILURE_LIMIT,
  MAIL_DISCONNECT_PURGE_DEADLINE_HOURS,
  MailConfigError,
  readMailConfig,
} from "@/lib/mail/config";

const HOST = { HELM_MEMBER_MAIL_IMAP_HOST: "imap.example.com" };

function expectConfigError(env: Record<string, string | undefined>, key: string) {
  let caught: unknown;
  try {
    readMailConfig(env);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(MailConfigError);
  expect((caught as MailConfigError).code).toBe("mail_config_invalid");
  expect((caught as MailConfigError).message).toContain(key);
}

describe("mail / config", () => {
  it("defaults are 180 / 365 / 1095 days, 300 seconds, concurrency 2", () => {
    expect(readMailConfig(HOST)).toEqual({
      imapHost: "imap.example.com",
      imapPort: 993,
      allowedDomains: [],
      backfillDays: 180,
      bodyRetentionDays: 365,
      headerRetentionDays: 1095,
      syncIntervalSeconds: 300,
      syncConcurrency: 2,
      fetchMaxBytes: 26214400,
      bodyMaxBytes: 1048576,
      noticeUrl: null,
    });
    expect(MAIL_AUTH_FAILURE_LIMIT).toBe(3);
    expect(MAIL_DISCONNECT_PURGE_DEADLINE_HOURS).toBe(24);
  });

  it("empty values fall back to the defaults, as in the env example", () => {
    const config = readMailConfig({
      ...HOST,
      HELM_MEMBER_MAIL_IMAP_PORT: "",
      HELM_MEMBER_MAIL_ALLOWED_DOMAINS: "",
      HELM_MEMBER_MAIL_BACKFILL_DAYS: " ",
      HELM_MEMBER_MAIL_NOTICE_URL: "",
    });
    expect(config.imapPort).toBe(993);
    expect(config.allowedDomains).toEqual([]);
    expect(config.backfillDays).toBe(180);
    expect(config.noticeUrl).toBeNull();
  });

  it("configured values override the defaults", () => {
    const config = readMailConfig({
      ...HOST,
      HELM_MEMBER_MAIL_IMAP_PORT: "1993",
      HELM_MEMBER_MAIL_BACKFILL_DAYS: "90",
      HELM_MEMBER_MAIL_BODY_RETENTION_DAYS: "730",
      HELM_MEMBER_MAIL_HEADER_RETENTION_DAYS: "730",
      HELM_MEMBER_MAIL_SYNC_INTERVAL_SECONDS: "600",
      HELM_MEMBER_MAIL_SYNC_CONCURRENCY: "4",
      HELM_MEMBER_MAIL_FETCH_MAX_BYTES: "52428800",
      HELM_MEMBER_MAIL_BODY_MAX_BYTES: "2097152",
      HELM_MEMBER_MAIL_NOTICE_URL: "https://intranet.example.com/mail-notice",
    });
    expect(config).toMatchObject({
      imapPort: 1993,
      backfillDays: 90,
      bodyRetentionDays: 730,
      headerRetentionDays: 730,
      syncIntervalSeconds: 600,
      syncConcurrency: 4,
      fetchMaxBytes: 52428800,
      bodyMaxBytes: 2097152,
      noticeUrl: "https://intranet.example.com/mail-notice",
    });
  });

  it("a missing IMAP host is a configuration error", () => {
    expectConfigError({}, "HELM_MEMBER_MAIL_IMAP_HOST");
    expectConfigError({ HELM_MEMBER_MAIL_IMAP_HOST: "  " }, "HELM_MEMBER_MAIL_IMAP_HOST");
  });

  it("header retention shorter than body retention is refused", () => {
    expectConfigError(
      {
        ...HOST,
        HELM_MEMBER_MAIL_BODY_RETENTION_DAYS: "400",
        HELM_MEMBER_MAIL_HEADER_RETENTION_DAYS: "399",
      },
      "HELM_MEMBER_MAIL_HEADER_RETENTION_DAYS",
    );
  });

  it("a look-back window longer than body retention is refused", () => {
    expectConfigError(
      {
        ...HOST,
        HELM_MEMBER_MAIL_BACKFILL_DAYS: "366",
        HELM_MEMBER_MAIL_BODY_RETENTION_DAYS: "365",
      },
      "HELM_MEMBER_MAIL_BACKFILL_DAYS",
    );
  });

  it("a body limit larger than the fetch limit is refused", () => {
    expectConfigError(
      {
        ...HOST,
        HELM_MEMBER_MAIL_FETCH_MAX_BYTES: "1048575",
        HELM_MEMBER_MAIL_BODY_MAX_BYTES: "1048576",
      },
      "HELM_MEMBER_MAIL_BODY_MAX_BYTES",
    );
  });

  it("the defaults satisfy the cross-key rules, and equal values are allowed", () => {
    const defaults = readMailConfig(HOST);
    expect(defaults.backfillDays).toBeLessThanOrEqual(defaults.bodyRetentionDays);
    expect(defaults.bodyMaxBytes).toBeLessThanOrEqual(defaults.fetchMaxBytes);

    const equal = readMailConfig({
      ...HOST,
      HELM_MEMBER_MAIL_BACKFILL_DAYS: "365",
      HELM_MEMBER_MAIL_FETCH_MAX_BYTES: "1048576",
    });
    expect(equal.backfillDays).toBe(equal.bodyRetentionDays);
    expect(equal.bodyMaxBytes).toBe(equal.fetchMaxBytes);
  });

  it("a host with a scheme or path is refused", () => {
    for (const host of [
      "imaps://imap.example.com",
      "imap.example.com/inbox",
      "imap.example.com:993",
      "imap example.com",
    ]) {
      expectConfigError({ HELM_MEMBER_MAIL_IMAP_HOST: host }, "HELM_MEMBER_MAIL_IMAP_HOST");
    }
  });

  it("domains are lower-cased and trimmed", () => {
    const config = readMailConfig({
      ...HOST,
      HELM_MEMBER_MAIL_ALLOWED_DOMAINS: " Example.COM , ,mail.Example.com ",
    });
    expect(config.allowedDomains).toEqual(["example.com", "mail.example.com"]);
    expect(Object.isFrozen(config.allowedDomains)).toBe(true);

    expectConfigError(
      { ...HOST, HELM_MEMBER_MAIL_ALLOWED_DOMAINS: "user@example.com" },
      "HELM_MEMBER_MAIL_ALLOWED_DOMAINS",
    );
  });

  it("numbers must be positive whole numbers", () => {
    for (const raw of ["0", "-1", "180abc", "1.5", "1e3"]) {
      expectConfigError({ ...HOST, HELM_MEMBER_MAIL_BACKFILL_DAYS: raw }, "HELM_MEMBER_MAIL_BACKFILL_DAYS");
    }
    expectConfigError({ ...HOST, HELM_MEMBER_MAIL_IMAP_PORT: "70000" }, "HELM_MEMBER_MAIL_IMAP_PORT");
  });

  it("the notice link must be an http(s) URL", () => {
    for (const raw of ["javascript:alert(1)", "notice.example.com", "ftp://example.com/notice"]) {
      expectConfigError({ ...HOST, HELM_MEMBER_MAIL_NOTICE_URL: raw }, "HELM_MEMBER_MAIL_NOTICE_URL");
    }
  });

  it("the error names the key but never echoes the configured value", () => {
    let caught: unknown;
    try {
      readMailConfig({ ...HOST, HELM_MEMBER_MAIL_ALLOWED_DOMAINS: "someone@example.com" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(MailConfigError);
    expect((caught as Error).message).not.toContain("someone");
  });
});
