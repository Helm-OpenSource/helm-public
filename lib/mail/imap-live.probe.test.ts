import { lstatSync, readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { readMailConfig } from "./config";
import { connectImapflow } from "./imap";

/**
 * Manual read-only probe of a real mailbox through the production connector. It runs only when
 * MAIL_LIVE_PROBE_CREDENTIAL_FILE names a JSON file `{ "address": ..., "password": ... }` that is a regular file owned
 * by the current user with no group or other permissions, and HELM_MEMBER_MAIL_IMAP_HOST (and optionally
 * HELM_MEMBER_MAIL_IMAP_PORT) name the server. Every other run, `npm run test` included, skips it; no CI command sets
 * the variable. Reaching a real server is an external action: run it only with the mailbox owner's consent.
 *
 * It lists folders, opens the inbox read-only, searches the last day and reads at most one message's server-side
 * attributes and Message-ID. Assertions are on shapes only and nothing is printed: no address, subject or password
 * reaches the output.
 */
const credentialFile = process.env.MAIL_LIVE_PROBE_CREDENTIAL_FILE?.trim();

function readCredential(path: string): { address: string; password: string } {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error("credential file must be a regular file owned by the current user with mode 600 or stricter");
  }
  let parsed: { address?: unknown; password?: unknown };
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as typeof parsed;
  } catch {
    // The parser's message quotes the text around the fault, which can be the password.
    throw new Error("credential file must be JSON with an address and a password");
  }
  if (typeof parsed.address !== "string" || typeof parsed.password !== "string" || !parsed.address || !parsed.password) {
    throw new Error("credential file must hold a non-empty address and password");
  }
  return { address: parsed.address, password: parsed.password };
}

describe.skipIf(!credentialFile)("mail / live IMAP probe (manual)", () => {
  it("connects, lists folders and reads the inbox without changing it", { timeout: 120_000 }, async () => {
    const { imapHost, imapPort } = readMailConfig();
    const session = await connectImapflow({ host: imapHost, port: imapPort, ...readCredential(credentialFile!) });
    try {
      const folders = await session.listFolders();
      expect(folders.some((folder) => folder.path === "INBOX")).toBe(true);

      const opened = await session.openReadOnly("INBOX");
      expect(typeof opened.uidValidity).toBe("bigint");
      expect(opened.uidNext).toBeGreaterThan(0);

      const uids = await session.searchUidsSince(new Date(Date.now() - 86_400_000));
      expect(Array.isArray(uids)).toBe(true);
      const newest = uids.at(-1);
      if (newest !== undefined) {
        const headers = [];
        for await (const header of session.fetchHeaders({ uids: [newest] })) headers.push(header);
        expect(headers).toHaveLength(1);
        expect(headers[0]!.sizeBytes).toBeGreaterThan(0);
        expect(Number.isNaN(headers[0]!.internalDate.getTime())).toBe(false);
        const ids = [];
        for await (const read of session.fetchMessageIds({ uids: [newest] })) ids.push(read);
        expect(ids).toHaveLength(1);
        expect(ids[0]!.rfcMessageId === null || typeof ids[0]!.rfcMessageId === "string").toBe(true);
      }
    } finally {
      await session.close();
    }
  });
});
