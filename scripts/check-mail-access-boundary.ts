#!/usr/bin/env tsx

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

export type MailBoundaryViolation = {
  rule: string;
  file: string;
  line: number;
  detail: string;
};

const MAIL_ROOT = "lib/mail/";
const MAIL_FEATURE_ROOT = "features/mail/";
const CI_WORKFLOW = ".github/workflows/ci.yml";
const MAIN_MIGRATIONS = "prisma/migrations";
const MAIL_MIGRATIONS = "prisma/member-mail/migrations";
const SELF = "scripts/check-mail-access-boundary.ts";
// Same test-file exemption as the other boundary guards (check-model-egress-governance).
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const SOURCE_FILE = /\.[cm]?[jt]sx?$/u;
const SQL_FILE = /\.sql$/u;

const MAIL_DELEGATES = [
  "mailbox",
  "mailboxAccess",
  "mailboxFolderState",
  "mailMessage",
  "mailMessageBody",
  "mailAttachment",
] as const;
const PROPERTY_GUARDED_DELEGATES = MAIL_DELEGATES.filter((delegate) => delegate !== "mailbox");
const MAIL_TABLES = [
  "Mailbox",
  "MailboxAccess",
  "MailboxFolderState",
  "MailMessage",
  "MailMessageBody",
  "MailAttachment",
] as const;
const DELEGATE_OPERATIONS = [
  "findUnique",
  "findUniqueOrThrow",
  "findFirst",
  "findFirstOrThrow",
  "findMany",
  "count",
  "aggregate",
  "groupBy",
  "create",
  "createMany",
  "createManyAndReturn",
  "update",
  "updateMany",
  "updateManyAndReturn",
  "upsert",
  "delete",
  "deleteMany",
] as const;
// Modules outside lib/mail may import. Matched by path only: a listed module
// that does not exist yet is simply never imported.
const PUBLIC_MAIL_MODULES = new Set([
  "access",
  "connect",
  "config",
  "consent",
  "credential-vault",
  "shared",
  "types",
]);
const INTERNAL_IMPORT_ALLOWED_FILES = new Set([
  "scripts/mail-worker.ts",
  "scripts/mail-grant-fixture.ts",
]);

// A mail table counts only right after a SQL keyword, optionally schema-qualified
// and backtick-quoted, so type names, identifiers and `from "./mailbox"` imports
// do not match. Case-insensitive like the precedent: a server with
// lower_case_table_names resolves `mailbox` to the same table.
// A backtick may be escaped (\`) inside a TypeScript template.
const QUOTE_MARK = String.raw`(?:\\?\x60)?`;
const MAIL_TABLE_NAME = String.raw`(?:${QUOTE_MARK}\w+${QUOTE_MARK}\.)?${QUOTE_MARK}(?:${MAIL_TABLES.join("|")})${QUOTE_MARK}(?![\w-])`;
const MAIL_TABLE_IN_SQL = new RegExp(String.raw`\b(?:FROM|JOIN|INTO|UPDATE|TABLE|TRUNCATE)\s+${MAIL_TABLE_NAME}`, "giu");
// A table joined by a comma further along the same FROM list: `FROM a x, Mailbox m`.
const MAIL_TABLE_IN_FROM_LIST = new RegExp(String.raw`\bFROM\b[^;\n]*?,\s*${MAIL_TABLE_NAME}`, "giu");
// lib/mail names the mail tables only through lib/mail/tables; anywhere else there, outside comments and quoted
// strings (audit target types, say), a bare table name as a word is SQL text or code that bypasses it.
const MAIL_TABLE_WORD = new RegExp(String.raw`(?<![\w$])(?:${MAIL_TABLES.join("|")})(?![\w$])`, "gu");
const MAIL_TABLE_WORD_EXEMPT = new Set(["lib/mail/tables.ts"]);
const CI_LAYOUTS = ["same", "separate"] as const;
// For migrations, which also name a table after ON (an index) or REFERENCES.
const MAIL_TABLE_IN_MIGRATION = new RegExp(
  String.raw`\b(?:FROM|JOIN|INTO|UPDATE|TABLE|TRUNCATE|ON|REFERENCES)\s+\x60?(?:${MAIL_TABLES.join("|")})\x60?(?![\w-])`,
  "iu",
);
const MODULE_SPECIFIER =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)(["'\x60])([^"'\x60\n]+)\1/gu;

/** Mail table names in SQL text: after a SQL keyword, or joined by a comma in a FROM list. One per line. */
function mailTablesInSql(content: string): number[] {
  const offsets = new Map<number, number>();
  for (const pattern of [MAIL_TABLE_IN_SQL, MAIL_TABLE_IN_FROM_LIST]) {
    for (const match of content.matchAll(pattern)) {
      const line = lineNumberAt(content, match.index ?? 0);
      if (!offsets.has(line)) offsets.set(line, match.index ?? 0);
    }
  }
  return [...offsets.values()].sort((a, b) => a - b);
}

/**
 * The source with comments and single- or double-quoted strings blanked out, keeping every offset. Template literals
 * are kept: SQL is written in them. A quoted string ends at a line break at the latest, so an apostrophe in template
 * text blanks no more than the rest of its line.
 */
function blankCommentsAndQuotedStrings(content: string): string {
  let output = "";
  let index = 0;
  const blank = (text: string) => text.replace(/[^\n]/gu, " ");
  while (index < content.length) {
    const rest = content.slice(index, index + 2);
    let end = -1;
    if (rest === "//") {
      end = content.indexOf("\n", index);
      if (end < 0) end = content.length;
    } else if (rest === "/*") {
      end = content.indexOf("*/", index + 2);
      end = end < 0 ? content.length : end + 2;
    } else if (content[index] === '"' || content[index] === "'") {
      end = index + 1;
      while (end < content.length && content[end] !== content[index] && content[end] !== "\n") {
        end += content[end] === "\\" ? 2 : 1;
      }
      end = Math.min(end + 1, content.length);
    }
    if (end < 0) {
      output += content[index];
      index += 1;
    } else {
      output += blank(content.slice(index, end));
      index = end;
    }
  }
  return output;
}

function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}

function lineNumberAt(content: string, offset: number): number {
  return content.slice(0, offset).split(/\r?\n/u).length;
}

function listFiles(root: string): string[] {
  if (!existsSync(root)) return [];
  const output: string[] = [];
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop()!;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (
        entry.name.startsWith(".") ||
        entry.name === "node_modules" ||
        entry.name === "generated"
      ) {
        continue;
      }
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) {
        pending.push(absolute);
      } else if (entry.isFile() && statSync(absolute).size <= 5 * 1024 * 1024) {
        output.push(absolute);
      }
    }
  }
  return output.sort();
}

const QUOTE = String.raw`["'\x60]`;

// Delegate call, also through `?.`, `!`, bracket keys in any quote, and an
// optional call `op?.(`.
function delegateCallPattern(delegate: string, operation: string): RegExp {
  return new RegExp(
    String.raw`(?:\b${delegate}\b|\[\s*${QUOTE}${delegate}${QUOTE}\s*\])\s*!?\s*(?:\??\.(?:\s*\[\s*${QUOTE})?|\[\s*${QUOTE})\s*${operation}(?:${QUOTE}\s*\])?\s*!?\s*(?:\?\.)?\s*\(`,
    "gu",
  );
}

// Any property access, for delegate names that nothing else in the repo uses,
// so holding the delegate in a variable is caught too. Not `...spread`.
function delegatePropertyPattern(delegate: string): RegExp {
  return new RegExp(
    String.raw`(?:(?:\?\.|(?<!\.)\.)\s*${delegate}(?![\w$])|\[\s*${QUOTE}${delegate}${QUOTE}\s*\])`,
    "gu",
  );
}

// Resolves an import specifier to a repo path, or null for packages.
function resolveSpecifier(fromFile: string, specifier: string): string | null {
  if (specifier.startsWith("@/")) return path.posix.normalize(specifier.slice(2));
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    return path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier));
  }
  return null;
}

function isPublicMailModule(target: string): boolean {
  const moduleName = target
    .slice(MAIL_ROOT.length)
    .replace(/\.[cm]?[jt]sx?$/u, "")
    .replace(/\/index$/u, "");
  return PUBLIC_MAIL_MODULES.has(moduleName);
}

function scanSourceFile(
  relative: string,
  content: string,
): MailBoundaryViolation[] {
  const violations: MailBoundaryViolation[] = [];
  const insideMail = relative.startsWith(MAIL_ROOT);
  const report = (rule: string, offset: number, detail: string) =>
    violations.push({ rule, file: relative, line: lineNumberAt(content, offset), detail });

  {
    // One violation per delegate and line, whichever pattern finds it first. In lib/mail as well: the delegates
    // address the main database, and the mail tables may be in a database of their own (lib/mail/tables).
    const reported = new Set<string>();
    const reportDelegate = (delegate: string, offset: number, detail: string) => {
      const key = `${delegate}:${lineNumberAt(content, offset)}`;
      if (reported.has(key)) return;
      reported.add(key);
      report(insideMail ? "MAIL-DELEGATE-INSIDE" : "MAIL-DELEGATE-OUTSIDE", offset, detail);
    };
    const where = (delegate: string, use: string) =>
      insideMail
        ? `${use} in lib/mail; reach the mail tables by SQL through lib/mail/tables`
        : `${use} outside lib/mail; read mail through @/lib/mail/access`;
    for (const delegate of MAIL_DELEGATES) {
      for (const operation of DELEGATE_OPERATIONS) {
        for (const match of content.matchAll(delegateCallPattern(delegate, operation))) {
          reportDelegate(delegate, match.index ?? 0, where(delegate, `${delegate}.${operation}`));
        }
      }
    }
    // `mailbox` is excluded: unrelated code has `input.mailbox.handoffRef`.
    if (SOURCE_FILE.test(relative) && !relative.startsWith("prisma/")) {
      for (const delegate of PROPERTY_GUARDED_DELEGATES) {
        for (const match of content.matchAll(delegatePropertyPattern(delegate))) {
          reportDelegate(delegate, match.index ?? 0, where(delegate, `the mail delegate ${delegate}`));
        }
      }
    }
  }

  if (insideMail) {
    const unqualified = new Set<number>();
    for (const offset of mailTablesInSql(content)) {
      unqualified.add(lineNumberAt(content, offset));
      report(
        "MAIL-TABLE-UNQUALIFIED",
        offset,
        "mail table named in SQL text; name it through lib/mail/tables so it carries HELM_MEMBER_MAIL_DATABASE",
      );
    }
    if (SOURCE_FILE.test(relative) && !MAIL_TABLE_WORD_EXEMPT.has(relative)) {
      const code = blankCommentsAndQuotedStrings(content);
      const reportedLines = new Set(unqualified);
      for (const match of code.matchAll(MAIL_TABLE_WORD)) {
        const offset = match.index ?? 0;
        const line = lineNumberAt(content, offset);
        // `tables.Mailbox` is the qualified name itself.
        if (reportedLines.has(line) || code.slice(Math.max(0, offset - 7), offset) === "tables.") continue;
        reportedLines.add(line);
        report("MAIL-TABLE-WORD", offset, `${match[0]} named outside lib/mail/tables; use the qualified name it gives`);
      }
    }
  } else if (!relative.startsWith("prisma/")) {
    for (const offset of mailTablesInSql(content)) {
      report(
        "MAIL-RAW-SQL-OUTSIDE",
        offset,
        "mail table named in SQL outside lib/mail; read mail through @/lib/mail/access",
      );
    }
  }

  if (!SOURCE_FILE.test(relative)) return violations;

  for (const match of content.matchAll(MODULE_SPECIFIER)) {
    const specifier = match[2]!;
    const offset = (match.index ?? 0) + match[0].indexOf(match[1]!);
    if (insideMail && (specifier === "nodemailer" || specifier.startsWith("nodemailer/"))) {
      report("MAIL-NO-SEND", offset, "lib/mail has no send path in phase 1; nodemailer is not imported");
    }
    if (insideMail || INTERNAL_IMPORT_ALLOWED_FILES.has(relative)) continue;
    const target = resolveSpecifier(relative, specifier);
    if (
      target !== null &&
      (target === MAIL_ROOT.slice(0, -1) || target.startsWith(MAIL_ROOT)) &&
      !isPublicMailModule(target)
    ) {
      report(
        "MAIL-INTERNAL-IMPORT",
        offset,
        `${specifier} is internal to lib/mail; public modules are ${[...PUBLIC_MAIL_MODULES].join(", ")}`,
      );
    }
  }

  if (relative.startsWith(MAIL_FEATURE_ROOT)) {
    for (const match of content.matchAll(/\bdangerouslySetInnerHTML\b/gu)) {
      report("MAIL-NO-HTML", match.index ?? 0, "mail is rendered as plain text; no raw HTML injection");
    }
  }
  return violations;
}

function migrationSql(repoRoot: string, directory: string): Map<string, Buffer> {
  const root = path.join(repoRoot, directory);
  const output = new Map<string, Buffer>();
  if (!existsSync(root)) return output;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name, "migration.sql");
    if (entry.isDirectory() && existsSync(file)) output.set(entry.name, readFileSync(file));
  }
  return output;
}

// The mail database is migrated from its own directory, so every main migration that touches a mail table must be
// there too, byte for byte: then both layouts end with the same mail tables, and a deployment can move between them.
function checkMigrationTwins(repoRoot: string): MailBoundaryViolation[] {
  const main = migrationSql(repoRoot, MAIN_MIGRATIONS);
  const mail = migrationSql(repoRoot, MAIL_MIGRATIONS);
  const violations: MailBoundaryViolation[] = [];
  const twin = (directory: string, name: string, detail: string) =>
    violations.push({ rule: "MAIL-MIGRATION-TWIN", file: `${directory}/${name}/migration.sql`, line: 1, detail });
  for (const [name, sql] of main) {
    const copy = mail.get(name);
    if (copy === undefined && MAIL_TABLE_IN_MIGRATION.test(sql.toString("utf8"))) {
      twin(MAIN_MIGRATIONS, name, `touches a mail table but has no copy in ${MAIL_MIGRATIONS}`);
    }
  }
  for (const [name, sql] of mail) {
    const original = main.get(name);
    if (original === undefined) twin(MAIL_MIGRATIONS, name, `has no original in ${MAIN_MIGRATIONS}`);
    else if (!original.equals(sql)) twin(MAIL_MIGRATIONS, name, `differs from ${MAIN_MIGRATIONS}/${name}/migration.sql`);
  }
  return violations;
}

function lineOfKey(content: string, key: string): number {
  const offset = content.indexOf(`"${key}"`);
  return offset < 0 ? 1 : lineNumberAt(content, offset);
}

function checkCiWiring(repoRoot: string): MailBoundaryViolation[] {
  const violations: MailBoundaryViolation[] = [];
  const packagePath = path.join(repoRoot, "package.json");
  let packageText = "";
  let scripts: Record<string, string> = {};
  try {
    packageText = readFileSync(packagePath, "utf8");
    scripts = (JSON.parse(packageText) as { scripts?: Record<string, string> }).scripts ?? {};
  } catch {
    violations.push({
      rule: "MAIL-CI-WIRING",
      file: "package.json",
      line: 1,
      detail: "package.json is missing or not valid JSON",
    });
  }
  const wire = (key: string, detail: string) =>
    violations.push({ rule: "MAIL-CI-WIRING", file: "package.json", line: lineOfKey(packageText, key), detail });

  if (!(scripts["check:mail-access-boundary"] ?? "").includes(SELF)) {
    wire("check:mail-access-boundary", "check:mail-access-boundary does not run the mail access boundary guard");
  }
  const chain = (scripts["check:boundaries"] ?? "").split("&&").map((step) => step.trim());
  if (!chain.includes("npm run check:mail-access-boundary")) {
    wire("check:boundaries", "check:boundaries does not include check:mail-access-boundary");
  }

  // R-L4: every mail MySQL test is collected by glob, so a new one cannot be
  // left out of the CI script.
  const mailMysqlTests = listFiles(path.join(repoRoot, MAIL_ROOT))
    .map((absolute) => toPosix(path.relative(repoRoot, absolute)))
    .filter((relative) => relative.endsWith(".mysql.test.ts"));
  const mysqlTokens = (scripts["test:mail:mysql"] ?? "").split(/\s+/u);
  if (!mysqlTokens.includes("MAIL_MYSQL_REQUIRED=1")) {
    wire("test:mail:mysql", "test:mail:mysql must set MAIL_MYSQL_REQUIRED=1 so a missing database fails instead of skipping");
  }
  if (mailMysqlTests.length === 0) {
    wire("test:mail:mysql", "no lib/mail/**/*.mysql.test.ts found");
  }
  for (const testFile of mailMysqlTests) {
    if (!mysqlTokens.includes(testFile)) {
      wire("test:mail:mysql", `test:mail:mysql does not run ${testFile}`);
    }
  }

  const workflowPath = path.join(repoRoot, CI_WORKFLOW);
  const workflow = existsSync(workflowPath) ? readFileSync(workflowPath, "utf8") : "";
  // Both layouts, or a run that only ever saw one database would pass the separate layout's tests by skipping them.
  const job = /^ {2}member-mail-mysql:[ \t]*\n((?:(?: {3}.*|[ \t]*)(?:\n|$))*)/mu.exec(workflow)?.[1] ?? "";
  const layouts = (/^\s+layout:\s*\[([^\]\n]*)\]/mu.exec(job)?.[1] ?? "").split(",").map((layout) => layout.trim());
  if (!CI_LAYOUTS.every((layout) => layouts.includes(layout))) {
    violations.push({
      rule: "MAIL-CI-WIRING",
      file: CI_WORKFLOW,
      line: 1,
      detail: "the member-mail-mysql job must run the layouts same and separate in its matrix",
    });
  }
  if (!/^\s*(?:-\s+)?run:\s*npm run test:mail:mysql\s*$/mu.test(workflow)) {
    violations.push({
      rule: "MAIL-CI-WIRING",
      file: CI_WORKFLOW,
      line: 1,
      detail: "no CI step runs npm run test:mail:mysql",
    });
  }
  return violations;
}

export function checkMailAccessBoundary(
  repoRoot = process.cwd(),
): MailBoundaryViolation[] {
  const violations: MailBoundaryViolation[] = [];
  for (const absolute of listFiles(repoRoot)) {
    const relative = toPosix(path.relative(repoRoot, absolute));
    if (
      relative === SELF ||
      TEST_FILE.test(relative) ||
      !(SOURCE_FILE.test(relative) || SQL_FILE.test(relative))
    ) {
      continue;
    }
    violations.push(...scanSourceFile(relative, readFileSync(absolute, "utf8")));
  }
  violations.push(...checkMigrationTwins(repoRoot));
  violations.push(...checkCiWiring(repoRoot));
  return violations.sort(
    (a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule),
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const violations = checkMailAccessBoundary();
  if (violations.length === 0) {
    console.log(
      "mail-access-boundary: PASS - mail tables are reached only through lib/mail by qualified SQL, imports stay on the public surface, mail migrations have their twins, and the MySQL suite is wired into CI",
    );
  } else {
    console.error(`mail-access-boundary: FAIL - ${violations.length} violation(s)`);
    for (const violation of violations) {
      console.error(`- [${violation.rule}] ${violation.file}:${violation.line} ${violation.detail}`);
    }
    process.exitCode = 1;
  }
}
