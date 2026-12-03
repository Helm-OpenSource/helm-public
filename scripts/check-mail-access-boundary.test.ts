import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { checkMailAccessBoundary } from "./check-mail-access-boundary";

const WIRED_PACKAGE_JSON = JSON.stringify(
  {
    scripts: {
      "check:mail-access-boundary":
        "node --import tsx scripts/check-mail-access-boundary.ts && vitest run scripts/check-mail-access-boundary.test.ts --config vitest.public.config.ts",
      "test:mail:mysql":
        "MAIL_MYSQL_REQUIRED=1 vitest run lib/mail/access.mysql.test.ts --config vitest.public.config.ts --fileParallelism=false",
      "check:boundaries":
        "npm run check:caio-terminology && npm run check:mail-access-boundary",
    },
  },
  null,
  2,
);

const WIRED_CI = [
  "jobs:",
  "  member-mail-mysql:",
  "    strategy:",
  "      matrix:",
  "        layout: [same, separate]",
  "    steps:",
  "      - name: Verify the member mail tables",
  "        run: npm run test:mail:mysql",
  "",
].join("\n");

// A fixture that satisfies MAIL-CI-WIRING, so each case sees only the
// violation it plants.
function withFixture(
  files: Record<string, string>,
  assertion: (root: string) => void,
): void {
  const root = mkdtempSync(path.join(os.tmpdir(), "mail-access-guard-"));
  try {
    const all: Record<string, string> = {
      "package.json": WIRED_PACKAGE_JSON,
      ".github/workflows/ci.yml": WIRED_CI,
      "lib/mail/access.mysql.test.ts": "export {};\n",
      ...files,
    };
    for (const [relative, content] of Object.entries(all)) {
      const absolute = path.join(root, relative);
      mkdirSync(path.dirname(absolute), { recursive: true });
      writeFileSync(absolute, content);
    }
    assertion(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("mail access boundary guard", () => {
  it("passes on the real repository", () => {
    expect(checkMailAccessBoundary(process.cwd())).toEqual([]);
  });

  it("passes on a wired fixture with no mail code outside lib/mail", () => {
    withFixture({}, (root) => {
      expect(checkMailAccessBoundary(root)).toEqual([]);
    });
  });

  it("MAIL-DELEGATE-OUTSIDE: reports any read or write of a mail delegate outside lib/mail", () => {
    withFixture(
      {
        "features/rogue/read.ts": [
          'import { db } from "@/lib/db";',
          "export async function peek() {",
          "  return db.mailMessage.findMany({ take: 1 });",
          "}",
          'export const count = () => db["mailboxAccess"].count();',
          "",
        ].join("\n"),
        "tools/rogue/write.ts": [
          "export async function wipe(tx: any) {",
          "  await tx.mailbox",
          "    .deleteMany({});",
          "}",
          "",
        ].join("\n"),
        "prisma/seed-mail.ts": "export const seed = (db: any) => db.mailAttachment.create({ data: {} });\n",
      },
      (root) => {
        expect(checkMailAccessBoundary(root)).toEqual([
          expect.objectContaining({ rule: "MAIL-DELEGATE-OUTSIDE", file: "features/rogue/read.ts", line: 3 }),
          expect.objectContaining({ rule: "MAIL-DELEGATE-OUTSIDE", file: "features/rogue/read.ts", line: 5 }),
          expect.objectContaining({ rule: "MAIL-DELEGATE-OUTSIDE", file: "prisma/seed-mail.ts", line: 1 }),
          expect.objectContaining({ rule: "MAIL-DELEGATE-OUTSIDE", file: "tools/rogue/write.ts", line: 2 }),
        ]);
      },
    );
  });

  it("MAIL-DELEGATE-OUTSIDE: sees through optional chaining, non-null assertions and backtick keys", () => {
    withFixture(
      {
        "features/rogue/chained.ts": [
          "export const run = async (db: any) => {",
          "  await db.mailbox?.findMany({});",
          "  await db.mailbox!.findMany({});",
          '  await db.mailbox?.["count"]();',
          "  await db.mailbox.findFirst?.({});",
          "  await db[`mailbox`].findMany({});",
          "  await db.mailbox[`deleteMany`]({});",
          "};",
          "",
        ].join("\n"),
      },
      (root) => {
        expect(checkMailAccessBoundary(root)).toEqual(
          [2, 3, 4, 5, 6, 7].map((line) =>
            expect.objectContaining({ rule: "MAIL-DELEGATE-OUTSIDE", file: "features/rogue/chained.ts", line }),
          ),
        );
      },
    );
  });

  it("MAIL-DELEGATE-OUTSIDE: reports any property access to the five unambiguous mail delegates", () => {
    withFixture(
      {
        "features/rogue/hold.ts": [
          "export const hold = (db: any, ctx: any) => {",
          "  const store = db.mailMessage;",
          "  const state = ctx?.mailboxFolderState;",
          '  const body = db["mailMessageBody"];',
          "  type Attachments = typeof db.mailAttachment;",
          "  return [store, state, body, db.mailboxAccess.findMany({})];",
          "};",
          "",
        ].join("\n"),
        "features/rogue/fine.ts": [
          "export const fine = (input: any) => [",
          "  input.mailbox.handoffRef,",
          "  input.mailMessageId,",
          "  input.mailAttachmentCount,",
          "];",
          "",
        ].join("\n"),
        "prisma/inspect-mail.ts": "export const delegate = (db: any) => db.mailMessage;\n",
        "features/rogue/hold.test.ts": "export const delegate = (db: any) => db.mailMessage;\n",
      },
      (root) => {
        expect(checkMailAccessBoundary(root)).toEqual(
          [2, 3, 4, 5, 6].map((line) =>
            expect.objectContaining({ rule: "MAIL-DELEGATE-OUTSIDE", file: "features/rogue/hold.ts", line }),
          ),
        );
      },
    );
  });

  it("MAIL-DELEGATE-INSIDE: reports a mail delegate in lib/mail too, since the mail tables may be in another database", () => {
    withFixture(
      {
        "lib/mail/sync/store.ts": [
          "export const run = (db: any) => db.mailMessageBody.upsert({});",
          "export const count = (tx: any) => tx.mailbox?.count();",
          "export const hold = (tx: any) => tx.mailAttachment;",
          "",
        ].join("\n"),
        "lib/mail/sync/store.test.ts": "export const run = (db: any) => db.mailbox.findFirst();\n",
      },
      (root) => {
        expect(checkMailAccessBoundary(root)).toEqual([
          expect.objectContaining({ rule: "MAIL-DELEGATE-INSIDE", file: "lib/mail/sync/store.ts", line: 1 }),
          expect.objectContaining({ rule: "MAIL-DELEGATE-INSIDE", file: "lib/mail/sync/store.ts", line: 2 }),
          expect.objectContaining({ rule: "MAIL-DELEGATE-INSIDE", file: "lib/mail/sync/store.ts", line: 3 }),
        ]);
      },
    );
  });

  it("MAIL-TABLE-UNQUALIFIED: reports a mail table named in lib/mail SQL instead of through lib/mail/tables", () => {
    withFixture(
      {
        "lib/mail/access.ts": [
          "export const ok = (db: any, tables: any) => db.$queryRaw`SELECT id FROM ${tables.Mailbox} m JOIN ${tables.MailboxAccess} a`;",
          "export const bare = (db: any) => db.$queryRaw`SELECT id FROM Mailbox`;",
          'export const fixed = (db: any) => db.$executeRawUnsafe("DELETE FROM `helm_member_mail`.`MailAttachment`");',
          "export const audit = (db: any) => db.$executeRaw`INSERT INTO AuditLog (id) VALUES (1)`;",
          "",
        ].join("\n"),
        "lib/mail/access.test.ts": "export const q = (db: any) => db.$queryRaw`SELECT id FROM Mailbox`;\n",
      },
      (root) => {
        expect(checkMailAccessBoundary(root)).toEqual([
          expect.objectContaining({ rule: "MAIL-TABLE-UNQUALIFIED", file: "lib/mail/access.ts", line: 2 }),
          expect.objectContaining({ rule: "MAIL-TABLE-UNQUALIFIED", file: "lib/mail/access.ts", line: 3 }),
        ]);
      },
    );
  });

  it("MAIL-TABLE-UNQUALIFIED: sees through escaped backticks in a template and a table joined by a comma", () => {
    withFixture(
      {
        "lib/mail/access.ts": [
          "export const escaped = (db: any) => db.$queryRaw`SELECT id FROM \\`MailMessage\\` WHERE 1 = 1`;",
          "export const comma = (db: any, tables: any) => db.$queryRaw`SELECT m.id FROM ${tables.Mailbox} m, MailboxAccess a WHERE 1 = 1`;",
          "export const commaQualified = (db: any, tables: any) => db.$queryRaw`SELECT 1 FROM ${tables.Mailbox} m, \\`helm\\`.\\`MailAttachment\\` a`;",
          "export const fine = (db: any, tables: any) => db.$queryRaw`SELECT 1 FROM ${tables.Mailbox} m, ${tables.MailboxAccess} a`;",
          "",
        ].join("\n"),
        "features/rogue/raw.ts": "export const q = (db: any) => db.$queryRaw`SELECT 1 FROM Workspace w, \\`MailMessageBody\\` b`;\n",
      },
      (root) => {
        expect(checkMailAccessBoundary(root)).toEqual([
          expect.objectContaining({ rule: "MAIL-RAW-SQL-OUTSIDE", file: "features/rogue/raw.ts", line: 1 }),
          expect.objectContaining({ rule: "MAIL-TABLE-UNQUALIFIED", file: "lib/mail/access.ts", line: 1 }),
          expect.objectContaining({ rule: "MAIL-TABLE-UNQUALIFIED", file: "lib/mail/access.ts", line: 2 }),
          expect.objectContaining({ rule: "MAIL-TABLE-UNQUALIFIED", file: "lib/mail/access.ts", line: 3 }),
        ]);
      },
    );
  });

  it("MAIL-TABLE-WORD: reports any mail table name in lib/mail code or template text, outside comments, quoted strings and lib/mail/tables", () => {
    withFixture(
      {
        "lib/mail/sync/store.ts": [
          "// A comment may say Mailbox and MailMessage.",
          "/* So may a block comment: MailAttachment. */",
          'export const targetType = "Mailbox";',
          "export const label = 'MailMessageBody';",
          "export const fine = (tables: any) => [tables.Mailbox, tables.MailboxFolderState];",
          "export const text = (column: string) => `MailMessage.${column} is not a list`;",
          'import type { MailboxAccess } from "@prisma/client";',
          "export const name = (x: string) => `${x} for MailAttachment`;",
          "",
        ].join("\n"),
        "lib/mail/tables.ts": 'export const MAIL_TABLE_NAMES = ["Mailbox", "MailboxAccess"] as const;\nexport type T = { Mailbox: 1 };\n',
        "lib/mail/sync/store.test.ts": "export const q = `FROM Mailbox`;\n",
      },
      (root) => {
        expect(checkMailAccessBoundary(root)).toEqual([
          expect.objectContaining({ rule: "MAIL-TABLE-WORD", file: "lib/mail/sync/store.ts", line: 6 }),
          expect.objectContaining({ rule: "MAIL-TABLE-WORD", file: "lib/mail/sync/store.ts", line: 7 }),
          expect.objectContaining({ rule: "MAIL-TABLE-WORD", file: "lib/mail/sync/store.ts", line: 8 }),
        ]);
      },
    );
  });

  it("MAIL-CI-WIRING: the member mail MySQL job runs both layouts", () => {
    for (const layouts of ["[separate]", "[same]", "[same, separte]"]) {
      withFixture({ ".github/workflows/ci.yml": WIRED_CI.replace("[same, separate]", layouts) }, (root) => {
        expect(checkMailAccessBoundary(root)).toEqual([
          expect.objectContaining({ rule: "MAIL-CI-WIRING", file: ".github/workflows/ci.yml", detail: expect.stringContaining("same and separate") }),
        ]);
      });
    }
    // The matrix of another job does not count.
    const elsewhere = WIRED_CI.replace("    strategy:\n      matrix:\n        layout: [same, separate]\n", "") +
      "  other-job:\n    strategy:\n      matrix:\n        layout: [same, separate]\n";
    withFixture({ ".github/workflows/ci.yml": elsewhere }, (root) => {
      expect(checkMailAccessBoundary(root)).toEqual([
        expect.objectContaining({ rule: "MAIL-CI-WIRING", file: ".github/workflows/ci.yml", detail: expect.stringContaining("same and separate") }),
      ]);
    });
    withFixture({ ".github/workflows/ci.yml": WIRED_CI.replace("[same, separate]", "[separate, same]") }, (root) => {
      expect(checkMailAccessBoundary(root)).toEqual([]);
    });
  });

  it("MAIL-MIGRATION-TWIN: a mail migration has a byte-identical twin under prisma/member-mail, and the reverse", () => {
    const create = "CREATE TABLE `Mailbox` (`id` VARCHAR(191) NOT NULL);\n";
    const index = "CREATE INDEX `MailMessage_receivedAt_idx` ON `MailMessage`(`receivedAt`);\n";
    const twins = {
      "prisma/migrations/1_mail/migration.sql": create,
      "prisma/member-mail/migrations/1_mail/migration.sql": create,
      "prisma/migrations/2_other/migration.sql": "CREATE TABLE `Workspace` (`id` VARCHAR(191) NOT NULL);\n",
    };
    withFixture(twins, (root) => {
      expect(checkMailAccessBoundary(root)).toEqual([]);
    });
    withFixture(
      {
        ...twins,
        // No twin, though it names a mail table only after ON.
        "prisma/migrations/3_mail_index/migration.sql": index,
        // A twin that differs by one byte.
        "prisma/member-mail/migrations/1_mail/migration.sql": create.replace("191", "190"),
        // A mail migration with no main-database original.
        "prisma/member-mail/migrations/4_stray/migration.sql": index,
      },
      (root) => {
        expect(checkMailAccessBoundary(root)).toEqual([
          expect.objectContaining({ rule: "MAIL-MIGRATION-TWIN", file: "prisma/member-mail/migrations/1_mail/migration.sql", line: 1 }),
          expect.objectContaining({ rule: "MAIL-MIGRATION-TWIN", file: "prisma/member-mail/migrations/4_stray/migration.sql", line: 1 }),
          expect.objectContaining({ rule: "MAIL-MIGRATION-TWIN", file: "prisma/migrations/3_mail_index/migration.sql", line: 1 }),
        ]);
      },
    );
  });

  it("MAIL-DELEGATE-OUTSIDE: allows test files and non-delegate properties named like a delegate", () => {
    withFixture(
      {
        "features/rogue/read.test.ts": "export const run = (db: any) => db.mailbox.findFirst();\n",
        "lib/closeout.ts": "export const ref = (input: any) => input.mailbox.handoffRef;\n",
      },
      (root) => {
        expect(checkMailAccessBoundary(root)).toEqual([]);
      },
    );
  });

  it("MAIL-RAW-SQL-OUTSIDE: reports mail table names in SQL text outside lib/mail and prisma", () => {
    withFixture(
      {
        "features/rogue/raw.ts": [
          'import { db } from "@/lib/db";',
          "export async function peek() {",
          "  return db.$queryRaw`SELECT id",
          "    FROM MailMessageBody b WHERE 1 = 1`;",
          "}",
          'export const wipe = () => db.$executeRawUnsafe("delete from mailbox where id = ?", "x");',
          "",
        ].join("\n"),
        "sql/rogue/report.sql": "SELECT COUNT(*)\nFROM app.`MailAttachment` a\nJOIN MailboxFolderState s ON 1 = 1;\n",
      },
      (root) => {
        expect(checkMailAccessBoundary(root)).toEqual([
          expect.objectContaining({ rule: "MAIL-RAW-SQL-OUTSIDE", file: "features/rogue/raw.ts", line: 4 }),
          expect.objectContaining({ rule: "MAIL-RAW-SQL-OUTSIDE", file: "features/rogue/raw.ts", line: 6 }),
          expect.objectContaining({ rule: "MAIL-RAW-SQL-OUTSIDE", file: "sql/rogue/report.sql", line: 2 }),
          expect.objectContaining({ rule: "MAIL-RAW-SQL-OUTSIDE", file: "sql/rogue/report.sql", line: 3 }),
        ]);
      },
    );
  });

  it("MAIL-RAW-SQL-OUTSIDE: ignores table names outside SQL context, and SQL under prisma or tests", () => {
    withFixture(
      {
        "features/mail-view/types.ts": [
          'import type { MailboxView } from "./mailbox";',
          'import { mailbox } from "./mailbox-list";',
          "export type Mailbox = { id: string; kind: MailMessage };",
          "type MailMessage = string;",
          "",
        ].join("\n"),
        "prisma/migrations/1_mail/migration.sql": "CREATE TABLE `Mailbox` (`id` VARCHAR(191) NOT NULL);\n",
        "prisma/member-mail/migrations/1_mail/migration.sql": "CREATE TABLE `Mailbox` (`id` VARCHAR(191) NOT NULL);\n",
        "prisma/setup-db.ts": 'export const reset = "TRUNCATE TABLE `MailMessage`";\n',
        "scripts/rogue.test.ts": 'export const q = "SELECT * FROM Mailbox";\n',
      },
      (root) => {
        expect(checkMailAccessBoundary(root)).toEqual([]);
      },
    );
  });

  it("MAIL-INTERNAL-IMPORT: reports imports of lib/mail modules outside the public surface", () => {
    withFixture(
      {
        "app/rogue/page.ts": [
          'import { listReadableMailboxes } from "@/lib/mail/access";',
          'import type { MailViewer } from "@/lib/mail/types";',
          'import { renderMailGrantSql } from "@/lib/mail/least-privilege-fixture";',
          'export { mailTestClients } from "@/lib/mail/testing/mysql-fixture";',
          'export const later = () => import("@/lib/mail/sync/runner");',
          "",
        ].join("\n"),
        "scripts/rogue-tool.ts": [
          "// relative paths resolve to the same modules",
          'const fixture = require("../lib/mail/least-privilege-fixture.ts");',
          'import "../lib/mail";',
          'import { x } from "../lib/mail/access/internal";',
          "",
        ].join("\n"),
      },
      (root) => {
        expect(checkMailAccessBoundary(root)).toEqual([
          expect.objectContaining({ rule: "MAIL-INTERNAL-IMPORT", file: "app/rogue/page.ts", line: 3 }),
          expect.objectContaining({ rule: "MAIL-INTERNAL-IMPORT", file: "app/rogue/page.ts", line: 4 }),
          expect.objectContaining({ rule: "MAIL-INTERNAL-IMPORT", file: "app/rogue/page.ts", line: 5 }),
          expect.objectContaining({ rule: "MAIL-INTERNAL-IMPORT", file: "scripts/rogue-tool.ts", line: 2 }),
          expect.objectContaining({ rule: "MAIL-INTERNAL-IMPORT", file: "scripts/rogue-tool.ts", line: 3 }),
          expect.objectContaining({ rule: "MAIL-INTERNAL-IMPORT", file: "scripts/rogue-tool.ts", line: 4 }),
        ]);
      },
    );
  });

  it("MAIL-INTERNAL-IMPORT: allows every public module whether or not it exists yet, and the named mail scripts", () => {
    withFixture(
      {
        "features/mail/page.tsx": [
          'import { listMailThreads } from "@/lib/mail/access";',
          'import { connectMailbox } from "@/lib/mail/connect";',
          'import { mailConfig } from "@/lib/mail/config";',
          'import { consentText } from "@/lib/mail/consent";',
          'import { sealCredential } from "@/lib/mail/credential-vault";',
          'import { MAIL_LIMITS } from "@/lib/mail/shared";',
          'import type { MailViewer } from "@/lib/mail/types.ts";',
          'import { vault } from "../../lib/mail/credential-vault/index";',
          "",
        ].join("\n"),
        "scripts/mail-worker.ts": 'import { runSync } from "@/lib/mail/sync/runner";\n',
        "scripts/mail-grant-fixture.ts": 'import { renderMailGrantSql } from "@/lib/mail/least-privilege-fixture";\n',
        "features/mail/page.test.tsx": 'import { mailTestClients } from "@/lib/mail/testing/mysql-fixture";\n',
      },
      (root) => {
        expect(checkMailAccessBoundary(root)).toEqual([]);
      },
    );
  });

  it("MAIL-NO-HTML: reports dangerouslySetInnerHTML under features/mail", () => {
    withFixture(
      {
        "features/mail/message-body.tsx": [
          "export function MessageBody({ text }: { text: string }) {",
          "  return (",
          "    <div dangerouslySetInnerHTML={{ __html: text }} />",
          "  );",
          "}",
          "",
        ].join("\n"),
        "features/other/rich.tsx": "export const R = () => <div dangerouslySetInnerHTML={{ __html: '' }} />;\n",
      },
      (root) => {
        expect(checkMailAccessBoundary(root)).toEqual([
          expect.objectContaining({ rule: "MAIL-NO-HTML", file: "features/mail/message-body.tsx", line: 3 }),
        ]);
      },
    );
  });

  it("MAIL-NO-SEND: reports nodemailer imports under lib/mail", () => {
    withFixture(
      {
        "lib/mail/sync/notify.ts": [
          "// no send path in phase 1",
          'import type { Transporter } from "nodemailer";',
          'const smtp = require("nodemailer/lib/smtp-transport");',
          "",
        ].join("\n"),
        "lib/notifications/system-mail.ts": 'import nodemailer from "nodemailer";\n',
      },
      (root) => {
        expect(checkMailAccessBoundary(root)).toEqual([
          expect.objectContaining({ rule: "MAIL-NO-SEND", file: "lib/mail/sync/notify.ts", line: 2 }),
          expect.objectContaining({ rule: "MAIL-NO-SEND", file: "lib/mail/sync/notify.ts", line: 3 }),
        ]);
      },
    );
  });

  it("MAIL-CI-WIRING: reports a boundaries chain without this guard", () => {
    const unwired = WIRED_PACKAGE_JSON.replace(
      " && npm run check:mail-access-boundary",
      "",
    );
    withFixture({ "package.json": unwired }, (root) => {
      expect(checkMailAccessBoundary(root)).toEqual([
        expect.objectContaining({ rule: "MAIL-CI-WIRING", file: "package.json", line: 5 }),
      ]);
    });
  });

  it("MAIL-CI-WIRING: collects every lib/mail mysql test by glob and requires the script to run each one fail-closed", () => {
    withFixture(
      { "lib/mail/sync/runner.mysql.test.ts": "export {};\n" },
      (root) => {
        expect(checkMailAccessBoundary(root)).toEqual([
          expect.objectContaining({
            rule: "MAIL-CI-WIRING",
            file: "package.json",
            line: 4,
            detail: expect.stringContaining("lib/mail/sync/runner.mysql.test.ts"),
          }),
        ]);
      },
    );
    const optional = WIRED_PACKAGE_JSON.replace("MAIL_MYSQL_REQUIRED=1 ", "");
    withFixture({ "package.json": optional }, (root) => {
      expect(checkMailAccessBoundary(root)).toEqual([
        expect.objectContaining({
          rule: "MAIL-CI-WIRING",
          file: "package.json",
          line: 4,
          detail: expect.stringContaining("MAIL_MYSQL_REQUIRED=1"),
        }),
      ]);
    });
  });

  it("MAIL-CI-WIRING: reports a workflow that never runs the mail mysql script", () => {
    withFixture(
      {
        ".github/workflows/ci.yml": WIRED_CI.replace(
          "        run: npm run test:mail:mysql",
          "        # run: npm run test:mail:mysql\n        run: npm run test",
        ),
      },
      (root) => {
        expect(checkMailAccessBoundary(root)).toEqual([
          expect.objectContaining({ rule: "MAIL-CI-WIRING", file: ".github/workflows/ci.yml", line: 1 }),
        ]);
      },
    );
  });
});
