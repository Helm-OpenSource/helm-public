// features/settings/workspace-feature-flags.mysql.test.ts
// Saving workspace settings keeps the keys other modules wrote into the flags
// column. Real actions, isolated MySQL; only the signed-in caller, the cookie
// jar and Next's cache are stubbed.
//
//   WORKSPACE_FLAGS_DATABASE_URL=<disposable db> DATABASE_URL=<same> npx vitest run \
//     features/settings/workspace-feature-flags.mysql.test.ts --config vitest.public.config.ts

import { MembershipStatus, PrismaClient, WorkspaceRole, type Prisma } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const caller = vi.hoisted(() => ({
  user: { id: "", name: "Fixture owner" },
  // A session snapshot taken before anyone wrote the flags: saves must not build on it.
  workspace: { id: "", defaultLocale: "zh-CN", featureFlagsJson: "{}" },
  membership: { id: "", role: "OWNER", userId: "" },
  setCookie: vi.fn(),
}));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined, set: caller.setCookie }),
  headers: async () => new Headers(),
}));
vi.mock("@/lib/auth/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/session")>()),
  requireCurrentUser: async () => caller.user,
  getCurrentWorkspace: async () => caller.workspace,
  getCurrentMembership: async () => caller.membership,
}));

import {
  updateWorkspaceOperationalControlsAction,
  updateWorkspaceSetupAction,
} from "@/features/settings/actions";
import { db } from "@/lib/db";

const databaseUrl = process.env.WORKSPACE_FLAGS_DATABASE_URL;
if (process.env.WORKSPACE_FLAGS_MYSQL_REQUIRED === "1" && (!databaseUrl || databaseUrl !== process.env.DATABASE_URL)) {
  throw new Error("The workspace flags suite requires its migrated MySQL database.");
}
const mysql = databaseUrl ? describe.sequential : describe.skip;

const otherModules = {
  businessActionCapabilities: ["fixture.record.read", "fixture.record-change.submit"],
  memberMcp: true,
  seatDesktop: false,
  fixtureNested: { codex: "fixture.managed.v1", limits: [1, 2.5, { deep: null }] },
  fixtureText: "保留 \"quoted\" text",
  fixtureEmpty: "",
  fixtureNull: null,
  fixtureNumber: 0,
};
const { memberMcp, businessActionCapabilities, ...remaining } = otherModules;
const stored = {
  memberMcp,
  multilingualUi: true,
  crmFirstImports: true,
  businessActionCapabilities,
  swarmReadOnlyWorkers: true,
  controlTowerHome: true,
  membershipAutoActivation: false,
  ...remaining,
};

// Spacing, an escape and a number form that any rewrite would normalise.
const unnormalised = `{ "memberMcp" : true,\n  "fixtureText": "\\u4fdd\\u7559", "fixtureNumber": 1.0 }`;

const submitted = {
  multilingualUi: false,
  diagnosticsCenter: true,
  crmFirstImports: false,
  captureAudio: true,
  llmEnhancement: false,
  evolutionSignals: true,
};
const common = { defaultLocale: "en-US" as const, pilotMode: false, captureConsentRequired: false };
const saves = [
  {
    name: "setup",
    auditType: "WORKSPACE_SETUP_COMPLETED",
    run: (extraFlags = {}) => updateWorkspaceSetupAction({
      ...common, profileType: "Fixture profile", connectedSources: ["Fixture source"], focusAreas: ["Fixture focus"],
      defaultStrategies: ["Fixture strategy"], featureFlags: { ...submitted, ...extraFlags },
    }),
    // Setup shows six switches; the other three keep their stored values.
    known: { ...submitted, swarmReadOnlyWorkers: true, controlTowerHome: true, membershipAutoActivation: false },
    auditsPreviousValue: false,
    defaults: { ...submitted, swarmReadOnlyWorkers: false, controlTowerHome: false, membershipAutoActivation: true },
  },
  {
    name: "operational controls",
    auditType: "WORKSPACE_OPERATIONAL_CONTROLS_UPDATED",
    run: (extraFlags = {}) => updateWorkspaceOperationalControlsAction({
      ...common, dataRetentionDays: 30,
      featureFlags: { ...submitted, swarmReadOnlyWorkers: false, controlTowerHome: false, membershipAutoActivation: true, ...extraFlags },
    }),
    known: { ...submitted, swarmReadOnlyWorkers: false, controlTowerHome: false, membershipAutoActivation: true },
    auditsPreviousValue: true,
    defaults: { ...submitted, swarmReadOnlyWorkers: false, controlTowerHome: false, membershipAutoActivation: true },
  },
];

mysql("workspace settings saves keep the flags other modules wrote on MySQL", () => {
  // A second connection pool on the same database: the other writer.
  const other = new PrismaClient({ log: [] });
  const suffix = `${process.pid.toString(36)}-${Date.now().toString(36)}`;
  let sequence = 0;

  const row = () => db.workspace.findUniqueOrThrow({ where: { id: caller.workspace.id } });
  const audits = () => db.auditLog.count({ where: { workspaceId: caller.workspace.id } });
  const store = (featureFlagsJson: string | null) =>
    db.workspace.update({ where: { id: caller.workspace.id }, data: { featureFlagsJson } });

  // Every value of `expected` appears byte for byte in the saved text, and no key beyond these and `known` does.
  function expectSavedFlags(text: string | null, expected: Record<string, unknown>, known: Record<string, boolean>) {
    for (const [key, value] of Object.entries(expected)) {
      expect(text).toContain(`${JSON.stringify(key)}:${JSON.stringify(value)}`);
    }
    expect(JSON.parse(text ?? "null")).toEqual({ ...expected, ...known });
  }

  // Holds the workspace row on a second connection until `release`, after applying `change` there.
  async function holdRow(change?: string) {
    let release = () => {};
    const released = new Promise<void>((resolve) => { release = resolve; });
    let acquire = () => {};
    const acquired = new Promise<void>((resolve) => { acquire = resolve; });
    const done = other.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM Workspace WHERE id = ${caller.workspace.id} FOR UPDATE`;
      if (change) await tx.workspace.update({ where: { id: caller.workspace.id }, data: { featureFlagsJson: change } });
      acquire();
      await released;
    }, { timeout: 120_000 });
    await Promise.race([acquired, done]);
    return { release, done };
  }

  // Returns once a statement on the Workspace table has been waiting for six seconds: the save, whatever it runs,
  // longer than Prisma's default five-second transaction and well within its own ten-second wait.
  async function waitForBlockedSave() {
    for (let attempt = 0; attempt < 300; attempt += 1) {
      const [{ n }] = await other.$queryRaw<Array<{ n: bigint }>>`
        SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST
        WHERE DB = DATABASE() AND COMMAND IN ('Query', 'Execute') AND INFO LIKE '%Workspace%'
          AND TIME >= 6 AND ID <> CONNECTION_ID()`;
      if (n > BigInt(0)) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("timed out waiting for the save to block on the workspace row");
  }

  // Runs `wrap` around the save's own transaction, on the same real transaction client.
  type Run = (tx: Prisma.TransactionClient) => Promise<unknown>;
  function wrapNextTransaction(wrap: (run: Run, tx: Prisma.TransactionClient) => Promise<unknown>) {
    const transaction = db.$transaction.bind(db) as (run: Run, options?: object) => Promise<unknown>;
    vi.spyOn(db, "$transaction").mockImplementationOnce(((run: Run, options?: object) =>
      transaction((tx) => wrap(run, tx), options)) as never);
  }

  async function expectNothingChanged(before: Awaited<ReturnType<typeof row>>, auditCount: number) {
    expect((await row()).featureFlagsJson).toBe(before.featureFlagsJson);
    expect(await row()).toEqual(before);
    expect(await audits()).toBe(auditCount);
    expect(caller.setCookie).not.toHaveBeenCalled();
  }

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== databaseUrl) throw new Error("Use the isolated fixture database.");
    const user = await db.user.create({ data: { name: caller.user.name, email: `workspace-flags-${suffix}@example.test` } });
    caller.user.id = user.id;
  });
  beforeEach(async () => {
    const workspace = await db.workspace.create({ data: {
      name: "Workspace flags fixture", slug: `workspace-flags-${suffix}-${++sequence}`, defaultLocale: "zh-CN",
      featureFlagsJson: JSON.stringify(stored),
    } });
    const membership = await db.membership.create({ data: {
      workspaceId: workspace.id, userId: caller.user.id, role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE,
    } });
    caller.workspace.id = workspace.id;
    caller.membership = { id: membership.id, role: "OWNER", userId: caller.user.id };
    caller.setCookie.mockClear();
  });
  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(async () => { await Promise.all([db.$disconnect(), other.$disconnect()]); });

  describe.each(saves)("$name", (save) => {
    it("changes its own switches and keeps every other key byte for byte", async () => {
      expect(await save.run()).toEqual({ ok: true });
      const saved = await row();
      expectSavedFlags(saved.featureFlagsJson, otherModules, save.known);
      expect(saved).toMatchObject({ defaultLocale: "en-US", pilotMode: false, captureConsentRequired: false });
      expect(await db.auditLog.count({ where: { workspaceId: saved.id, actionType: save.auditType } })).toBe(1);
      // A second save starts from the first one's result.
      expect(await save.run()).toEqual({ ok: true });
      expect((await row()).featureFlagsJson).toBe(saved.featureFlagsJson);
    });

    it("ignores keys a submission adds beyond the known switches", async () => {
      expect(await save.run({
        businessActionCapabilities: ["fixture.submitted"], seatDesktop: true, businessActionAccess: true,
      })).toEqual({ ok: true });
      expectSavedFlags((await row()).featureFlagsJson, otherModules, save.known);
    });

    it.each([["NULL", null], ["empty text", ""], ["a JSON null", "null"]])("starts from the defaults on %s", async (_label, raw) => {
      await store(raw);
      expect(await save.run()).toEqual({ ok: true });
      expectSavedFlags((await row()).featureFlagsJson, {}, save.defaults);
    });

    it.each([
      ["cut-off JSON", '{"memberMcp":true,"seatDesktop":'],
      ["an array", '[{"memberMcp":true}]'],
      ["a string", '"memberMcp"'],
      ["a number", "1"],
      ["a boolean", "false"],
    ])("refuses to save over %s and leaves the row as it was", async (_label, raw) => {
      await store(raw);
      const [before, auditCount] = [await row(), await audits()];
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const result = await save.run();
      expect(result).toEqual({ ok: false, error: expect.stringMatching(/没有保存.*联系系统维护人员/) });
      expect(JSON.stringify(result)).not.toContain("memberMcp");
      // The log line names the workspace and the reason, never the stored text.
      expect(warn.mock.calls).toEqual([[
        "[settings] workspace_flags_save_refused", { workspaceId: before.id, reason: "stored_text_not_a_json_object" },
      ]]);
      await expectNothingChanged(before, auditCount);
    });

    it("keeps a key someone else turns on while the save is under way", async () => {
      const opened = {
        ...otherModules, businessActionAccess: true, businessActionCapabilities: [...businessActionCapabilities, "fixture.opened"],
      };
      const written = JSON.stringify({ ...stored, ...opened });
      const writer = await holdRow(written);
      const saving = save.run();
      saving.catch(() => undefined);
      try {
        await waitForBlockedSave();
      } finally {
        writer.release();
      }
      await writer.done;
      expect(await saving).toEqual({ ok: true });
      expectSavedFlags((await row()).featureFlagsJson, opened, save.known);
      if (save.auditsPreviousValue) {
        // The value found once the save held the row, not the one from before it queued.
        const { payload } = await db.auditLog.findFirstOrThrow({ where: { workspaceId: caller.workspace.id } });
        expect(JSON.parse(payload ?? "null").before.featureFlagsJson).toBe(written);
      }
    });

    it("leaves the row as it was when the transaction fails after its write", async () => {
      await store(unnormalised);
      const [before, auditCount] = [await row(), await audits()];
      wrapNextTransaction(async (run, tx) => {
        await run(tx);
        throw new Error("injected failure before commit");
      });
      await expect(save.run()).rejects.toThrow("injected failure before commit");
      await expectNothingChanged(before, auditCount);
    });

    it("gives up after ten seconds behind another writer and leaves the row and its connection as they were", async () => {
      await store(unnormalised);
      const [before, auditCount] = [await row(), await audits()];
      const session = async (tx: Prisma.TransactionClient) => {
        const [state] = await tx.$queryRaw<Array<{ id: bigint; lockWait: bigint }>>`
          SELECT CONNECTION_ID() AS id, @@SESSION.innodb_lock_wait_timeout AS lockWait`;
        return state;
      };
      let connection = BigInt(0);
      // A limit of its own on the save's connection, so that a missing or a permanent change shows.
      wrapNextTransaction(async (run, tx) => {
        await tx.$executeRaw`SET SESSION innodb_lock_wait_timeout = 40`;
        const opening = await session(tx);
        connection = opening.id;
        try {
          return await run(tx);
        } finally {
          const closing = await session(tx);
          await tx.$executeRaw`SET SESSION innodb_lock_wait_timeout = DEFAULT`;
          expect(opening.lockWait).toBe(BigInt(40));
          expect(closing).toEqual(opening);
        }
      });
      const holder = await holdRow();
      const startedAt = performance.now();
      try {
        expect(await save.run()).toEqual({ ok: false, error: expect.stringMatching(/没有保存.*有人正在改.*请稍后再试/) });
        expect(performance.now() - startedAt).toBeGreaterThan(9_000);
        expect(performance.now() - startedAt).toBeLessThan(30_000);
        // The save's connection is idle again, while the other writer still holds the row.
        expect(await other.$queryRaw`
          SELECT COMMAND AS command FROM information_schema.PROCESSLIST WHERE ID = ${connection}`,
        ).toEqual([{ command: "Sleep" }]);
      } finally {
        holder.release();
      }
      await holder.done;
      await expectNothingChanged(before, auditCount);
      expect(await save.run()).toEqual({ ok: true });
    });
  });
});
