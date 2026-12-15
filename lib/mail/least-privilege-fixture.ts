import { readFileSync } from "node:fs";

import { MAIL_TABLE_NAMES } from "./tables";

/**
 * Anonymous least-privilege fixture for the member mail tables. least-privilege-matrix.json is the single source of
 * the grant matrix: this module renders it for an isolated MySQL test database, and deployments derive their own ACL
 * plans from the same file. Neither ever carries a credential.
 *
 *   mail_web    — the signed-in member's requests: connects and disconnects a mailbox, adds roster entries, reads mail
 *                 through the access module, records orphaned credentials as audit rows. Never writes a message.
 *   mail_worker — the sync process: writes messages, bodies, attachments and folder state, purges disconnected
 *                 mailboxes and expired bodies (also while the feature flag is off), destroys orphaned credentials
 *                 and audits it. Never creates a mailbox or a roster entry.
 *
 * A table an identity is absent from gives it no privilege at all; nobody is granted anything at database level. The
 * mail tables (lib/mail/tables) are granted in the mail database, every other table in the main one; the two may be the
 * same database.
 *
 * The matrix is read as data rather than imported: the workflow guard (check:caio-pro-v1) follows static imports of
 * workflow-reachable helpers and parses each target as TypeScript.
 */
const MATRIX_FILE = new URL("./least-privilege-matrix.json", import.meta.url);
const PRIVILEGES = new Set(["SELECT", "INSERT", "UPDATE", "DELETE"]);

export type MailGrantMatrix = { identities: string[]; tables: Record<string, Record<string, string[]>> };

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/** The matrix is spliced into SQL, so an edit to the JSON must not be able to change the statements' shape. */
export function parseMailGrantMatrix(raw: unknown): MailGrantMatrix {
  const { identities, tables } = (raw ?? {}) as { identities?: unknown; tables?: unknown };
  if (!isStringArray(identities) || !identities.every((identity) => /^[a-z_]+$/u.test(identity))) {
    throw new Error("mail matrix: identities must be lower-case MySQL user names");
  }
  if (typeof tables !== "object" || tables === null || Array.isArray(tables)) throw new Error("mail matrix: tables must be an object");
  for (const [table, byIdentity] of Object.entries(tables as Record<string, unknown>)) {
    if (typeof byIdentity !== "object" || byIdentity === null || Array.isArray(byIdentity)) throw new Error(`mail matrix: ${table} must be an object`);
    for (const [identity, privileges] of Object.entries(byIdentity as Record<string, unknown>)) {
      if (!identities.includes(identity)) throw new Error(`mail matrix: ${table} names unknown identity ${identity}`);
      if (!isStringArray(privileges) || privileges.length === 0 || !privileges.every((privilege) => PRIVILEGES.has(privilege))) {
        throw new Error(`mail matrix: ${table} ${identity} must list SELECT, INSERT, UPDATE or DELETE`);
      }
    }
  }
  return { identities, tables: tables as MailGrantMatrix["tables"] };
}

function identifier(value: string): string {
  if (!/^[A-Za-z0-9_]+$/u.test(value)) throw new Error(`unsafe MySQL identifier: ${value}`);
  return `\`${value}\``;
}

const MAIL_TABLES: ReadonlySet<string> = new Set(MAIL_TABLE_NAMES);

/** GRANT statements for existing databases whose fixture users already exist (created with random passwords). */
export function renderMailGrantSql(mainDatabase: string, mailDatabase: string, host = "%"): string {
  const main = identifier(mainDatabase);
  const mail = identifier(mailDatabase);
  if (!/^[A-Za-z0-9_.%-]+$/u.test(host)) throw new Error(`unsafe MySQL host: ${host}`);
  const matrix = parseMailGrantMatrix(JSON.parse(readFileSync(MATRIX_FILE, "utf8")));
  const lines: string[] = [];
  for (const [table, byIdentity] of Object.entries(matrix.tables)) {
    for (const identity of matrix.identities) {
      const privileges = byIdentity[identity];
      if (privileges) {
        const db = MAIL_TABLES.has(table) ? mail : main;
        lines.push(`GRANT ${privileges.join(", ")} ON ${db}.${identifier(table)} TO '${identity}'@'${host}';`);
      }
    }
  }
  return `${lines.join("\n")}\n`;
}
