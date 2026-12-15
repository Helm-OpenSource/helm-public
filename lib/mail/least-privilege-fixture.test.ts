import { describe, expect, it } from "vitest";

import { parseMailGrantMatrix, renderMailGrantSql } from "./least-privilege-fixture";

describe("member mail least-privilege fixture", () => {
  it("renders one table-level grant per identity and table, the mail tables in the mail database", () => {
    const main = "helm_member_mail_ci";
    const store = "helm_member_mail_ci_store";
    const grant = (privileges: string, table: string, identity: string) =>
      `GRANT ${privileges} ON \`${["Membership", "AuditLog"].includes(table) ? main : store}\`.\`${table}\` TO '${identity}'@'%';`;
    const sql = renderMailGrantSql(main, store);
    expect(sql).toBe([
      grant("SELECT, INSERT, UPDATE", "Mailbox", "mail_web"),
      grant("SELECT, UPDATE, DELETE", "Mailbox", "mail_worker"),
      grant("SELECT, INSERT", "MailboxAccess", "mail_web"),
      grant("SELECT, DELETE", "MailboxAccess", "mail_worker"),
      grant("SELECT, INSERT, UPDATE, DELETE", "MailboxFolderState", "mail_worker"),
      grant("SELECT", "MailMessage", "mail_web"),
      grant("SELECT, INSERT, UPDATE, DELETE", "MailMessage", "mail_worker"),
      grant("SELECT", "MailMessageBody", "mail_web"),
      grant("SELECT, INSERT, DELETE", "MailMessageBody", "mail_worker"),
      grant("SELECT", "MailAttachment", "mail_web"),
      grant("SELECT, INSERT, DELETE", "MailAttachment", "mail_worker"),
      grant("SELECT", "Membership", "mail_worker"),
      grant("SELECT, INSERT", "AuditLog", "mail_web"),
      grant("SELECT, INSERT", "AuditLog", "mail_worker"),
      "",
    ].join("\n"));
    expect(sql).not.toMatch(/ALL PRIVILEGES|GRANT OPTION|\*\./u);
    expect(renderMailGrantSql(main, store, "127.0.0.1")).toContain("TO 'mail_worker'@'127.0.0.1';");
  });

  it("with one database for both, every grant names it", () => {
    const sql = renderMailGrantSql("helm_member_mail_ci", "helm_member_mail_ci");
    expect(sql.trim().split("\n")).toHaveLength(14);
    expect(sql.trim().split("\n").every((line) => line.includes(" ON `helm_member_mail_ci`.`"))).toBe(true);
  });

  it("refuses a matrix whose shape could change the rendered statements", () => {
    const valid = { identities: ["mail_web"], tables: { Mailbox: { mail_web: ["SELECT"] } } };
    expect(parseMailGrantMatrix(valid)).toEqual(valid);
    const refused: Array<[unknown, RegExp]> = [
      [null, /identities must be lower-case/u],
      [{ ...valid, identities: "mail_web" }, /identities must be lower-case/u],
      [{ ...valid, identities: ["mail_web'@'%"] }, /identities must be lower-case/u],
      [{ identities: ["mail_web"] }, /tables must be an object/u],
      [{ ...valid, tables: [] }, /tables must be an object/u],
      [{ ...valid, tables: { Mailbox: ["SELECT"] } }, /Mailbox must be an object/u],
      [{ ...valid, tables: { Mailbox: { mail_wbe: ["SELECT"] } } }, /unknown identity mail_wbe/u],
      [{ ...valid, tables: { Mailbox: { mail_web: [] } } }, /must list SELECT, INSERT, UPDATE or DELETE/u],
      [{ ...valid, tables: { Mailbox: { mail_web: "SELECT" } } }, /must list SELECT, INSERT, UPDATE or DELETE/u],
      [{ ...valid, tables: { Mailbox: { mail_web: ["ALL PRIVILEGES"] } } }, /must list SELECT, INSERT, UPDATE or DELETE/u],
      [{ ...valid, tables: { Mailbox: { mail_web: ["SELECT", "GRANT OPTION"] } } }, /must list SELECT, INSERT, UPDATE or DELETE/u],
    ];
    for (const [raw, message] of refused) expect(() => parseMailGrantMatrix(raw), JSON.stringify(raw)).toThrow(message);
  });

  it("refuses an unsafe database or host name", () => {
    expect(() => renderMailGrantSql("x`; DROP DATABASE y; --", "helm_member_mail_ci")).toThrow(/unsafe MySQL identifier/u);
    expect(() => renderMailGrantSql("helm_member_mail_ci", "x`; DROP DATABASE y; --")).toThrow(/unsafe MySQL identifier/u);
    expect(() => renderMailGrantSql("helm_member_mail_ci", "helm_member_mail_ci", "%' OR '1")).toThrow(/unsafe MySQL host/u);
  });
});
