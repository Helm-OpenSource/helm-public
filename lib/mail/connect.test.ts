import { Prisma, type PrismaClient } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { hasMailboxSettingsEntry } from "./connect";

/**
 * The settings-page entry decision without a database. The real query and grants are covered on MySQL in
 * connect.mysql.test.ts; here the client is a stand-in that answers the one read with rows or with the error MySQL
 * gives an identity holding no grant on Mailbox.
 */
const viewer = { workspaceId: "workspace-1", userId: "user-1" };
const ENV_KEYS = ["HELM_MEMBER_MAIL_ENABLED", "HELM_MEMBER_MAIL_ALLOWED_USER_IDS", "HELM_MEMBER_MAIL_DATABASE"] as const;

function clientAnswering(answer: () => Promise<unknown>) {
  const queryRaw = vi.fn(answer);
  return { db: { $queryRaw: queryRaw } as unknown as PrismaClient, queryRaw };
}

const tableAccessDenied = () =>
  new Prisma.PrismaClientKnownRequestError("Raw query failed. Code: `1142`.", {
    code: "P2010",
    clientVersion: "test",
    meta: { code: "1142" },
  });

describe("mailbox settings entry", () => {
  const previous: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) previous[key] = process.env[key];
    process.env.HELM_MEMBER_MAIL_ENABLED = "false";
    process.env.HELM_MEMBER_MAIL_ALLOWED_USER_IDS = "*";
    process.env.HELM_MEMBER_MAIL_DATABASE = "helm_member_mail";
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });

  it("with the switch off, a member who still has a mailbox keeps the entry to disconnect it", async () => {
    const { db, queryRaw } = clientAnswering(async () => [{ id: "mbx-1" }]);
    await expect(hasMailboxSettingsEntry(db, viewer)).resolves.toBe(true);
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it("with the switch off, a member without a mailbox gets no entry", async () => {
    const { db } = clientAnswering(async () => []);
    await expect(hasMailboxSettingsEntry(db, viewer)).resolves.toBe(false);
  });

  it("with the switch open for the member, the entry shows without reading the mail tables", async () => {
    process.env.HELM_MEMBER_MAIL_ENABLED = "true";
    const { db, queryRaw } = clientAnswering(async () => {
      throw new Error("must not be queried");
    });
    await expect(hasMailboxSettingsEntry(db, viewer)).resolves.toBe(true);
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it("a deployment that never granted the mail tables keeps its settings page: no entry, no error", async () => {
    const { db } = clientAnswering(async () => {
      throw tableAccessDenied();
    });
    await expect(hasMailboxSettingsEntry(db, viewer)).resolves.toBe(false);
  });

  it("reads the mailbox from the configured mail database", async () => {
    const { db, queryRaw } = clientAnswering(async () => []);
    await hasMailboxSettingsEntry(db, viewer);
    // The table goes in as an interpolated fragment of the tagged template, never as text the call site wrote.
    const values = (queryRaw.mock.calls[0] as unknown[]).slice(1);
    const fragments = values.filter((value): value is Prisma.Sql => typeof (value as Prisma.Sql | null)?.sql === "string");
    expect(fragments.map((fragment) => fragment.sql)).toEqual([
      "`helm_member_mail`.`Mailbox`",
    ]);
  });

  it("without the mail database key and with the switch off: no entry and no query", async () => {
    delete process.env.HELM_MEMBER_MAIL_DATABASE;
    const { db, queryRaw } = clientAnswering(async () => [{ id: "mbx-1" }]);
    await expect(hasMailboxSettingsEntry(db, viewer)).resolves.toBe(false);
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it("a mail database that is gone under a grant that outlived it (1146) also means no mailbox", async () => {
    const { db } = clientAnswering(async () => {
      throw new Prisma.PrismaClientKnownRequestError("Raw query failed. Code: `1146`.", { code: "P2010", clientVersion: "test", meta: { code: "1146" } });
    });
    await expect(hasMailboxSettingsEntry(db, viewer)).resolves.toBe(false);
  });

  it("a configured mail database the web identity cannot reach is logged once per check by closed code, never by name", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      for (const [errno, code] of [["1142", "mail_table_denied"], ["1146", "mail_table_missing"]] as const) {
        info.mockClear();
        const { db } = clientAnswering(async () => {
          throw new Prisma.PrismaClientKnownRequestError(`Raw query failed. Code: \`${errno}\`.`, { code: "P2010", clientVersion: "test", meta: { code: errno } });
        });
        await expect(hasMailboxSettingsEntry(db, viewer)).resolves.toBe(false);
        expect(info.mock.calls).toEqual([[JSON.stringify({ event: "mail_settings_entry", code })]]);
      }
      // Without the key there is nothing to reach and nothing to log.
      info.mockClear();
      process.env.HELM_MEMBER_MAIL_DATABASE = "";
      await hasMailboxSettingsEntry(clientAnswering(async () => []).db, viewer);
      expect(info).not.toHaveBeenCalled();
    } finally {
      info.mockRestore();
    }
  });

  it("any other database failure is not hidden", async () => {
    const lost = new Prisma.PrismaClientKnownRequestError("Server has closed the connection.", { code: "P1017", clientVersion: "test" });
    const { db } = clientAnswering(async () => {
      throw lost;
    });
    await expect(hasMailboxSettingsEntry(db, viewer)).rejects.toBe(lost);
  });
});
