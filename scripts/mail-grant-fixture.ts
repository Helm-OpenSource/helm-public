#!/usr/bin/env tsx
/**
 * Prints the member mail least-privilege fixture GRANTs for isolated test databases (see the fixture module): the main
 * database and the mail database, which may be the same one.
 */
import { renderMailGrantSql } from "@/lib/mail/least-privilege-fixture";

const [mainDatabase, mailDatabase, host] = process.argv.slice(2);
if (!mainDatabase?.startsWith("helm_member_mail_") || !mailDatabase?.startsWith("helm_member_mail_")) {
  console.error("usage: mail-grant-fixture.ts <helm_member_mail_* main database> <helm_member_mail_* mail database> [host]");
  process.exit(2);
}
process.stdout.write(renderMailGrantSql(mainDatabase, mailDatabase, host ?? "%"));
