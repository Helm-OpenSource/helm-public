import { describe, expect, it } from "vitest";

import { MailConfigError, readMailDatabaseName } from "./config";
import { MAIL_TABLE_NAMES, mailDatabaseLayout, mailTables } from "./tables";

const KEY = "HELM_MEMBER_MAIL_DATABASE";

function configError(run: () => unknown): MailConfigError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(MailConfigError);
    return error as MailConfigError;
  }
  throw new Error("expected a MailConfigError");
}

describe("mail / tables", () => {
  it("names every mail table in the configured database", () => {
    const tables = mailTables({ [KEY]: "helm_member_mail" });
    expect(Object.keys(tables)).toEqual([...MAIL_TABLE_NAMES]);
    expect(MAIL_TABLE_NAMES).toEqual(["Mailbox", "MailboxAccess", "MailboxFolderState", "MailMessage", "MailMessageBody", "MailAttachment"]);
    for (const name of MAIL_TABLE_NAMES) {
      expect(tables[name].sql).toBe(`\`helm_member_mail\`.\`${name}\``);
      expect(tables[name].values).toEqual([]);
    }
  });

  it("a missing or empty key is a configuration error, never the main database", () => {
    for (const env of [{}, { [KEY]: "" }, { [KEY]: "   " }]) {
      expect(readMailDatabaseName(env)).toBeNull();
      const error = configError(() => mailTables(env));
      expect(error.code).toBe("mail_config_invalid");
      expect(error.message).toContain(KEY);
    }
  });

  it("only a plain MySQL identifier of at most 64 characters is accepted, and the message never echoes it", () => {
    expect(readMailDatabaseName({ [KEY]: " Helm_Member_Mail_2 " })).toBe("Helm_Member_Mail_2");
    expect(readMailDatabaseName({ [KEY]: "a".repeat(64) })).toBe("a".repeat(64));
    for (const value of ["a".repeat(65), "helm-mail", "helm.mail", "helm`mail", "helm mail", "helm_mail;DROP", "mail%", "邮件"]) {
      const error = configError(() => readMailDatabaseName({ [KEY]: value }));
      expect(error.message).toContain(KEY);
      expect(error.message).not.toContain(value);
      configError(() => mailTables({ [KEY]: value }));
    }
  });

  it("the layout is same only when the key names the main database", () => {
    expect(mailDatabaseLayout("helm_main", "helm_main")).toBe("same");
    expect(mailDatabaseLayout("helm_member_mail", "helm_main")).toBe("separate");
    // MySQL database names are case-sensitive on the servers this runs on.
    expect(mailDatabaseLayout("Helm_Main", "helm_main")).toBe("separate");
    expect(mailDatabaseLayout("helm_member_mail", undefined)).toBe("unknown");
  });
});
