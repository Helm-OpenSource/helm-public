#!/usr/bin/env tsx
/** Prints the member mail least-privilege fixture GRANTs for an isolated test database (see the fixture module). */
import { renderMailGrantSql } from "@/lib/mail/least-privilege-fixture";

const [database, host] = process.argv.slice(2);
if (!database?.startsWith("helm_member_mail_")) {
  console.error("usage: mail-grant-fixture.ts <helm_member_mail_* database> [host]");
  process.exit(2);
}
process.stdout.write(renderMailGrantSql(database, host ?? "%"));
