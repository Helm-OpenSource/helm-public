import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { type MemoryFact, type WorkspaceRole } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { POST as correctFactRequest } from "@/app/api/memory/facts/[id]/correct/route";
import { correctMemoryFactAction } from "@/features/memory/actions";
import { SESSION_ID_COOKIE } from "@/lib/auth/session-cookies";
import { db } from "@/lib/db";
import { importMeetingCsvRows, previewMeetingCsvRows, readMeetingCsvProgress, runMeetingCsvFactStage } from "@/lib/imports/workspace-csv.service";
import {
  confirmMemoryFact, correctMemoryFact, deleteMemoryFact, getCorrections, invalidateMemoryFact,
} from "@/lib/memory/correction.service";

const web = vi.hoisted(() => ({ sessionKey: "" }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => name === SESSION_ID_COOKIE ? { value: web.sessionKey } : undefined }),
  headers: async () => new Headers(),
}));
vi.mock("next/cache", async importOriginal => ({
  ...await importOriginal<typeof import("next/cache")>(), revalidatePath: vi.fn(),
}));

const required = process.env.MEMORY_CORRECTION_MYSQL_REQUIRED === "1";
if (required) {
  const configured = process.env.MEMORY_CORRECTION_DATABASE_URL;
  if (!configured || configured !== process.env.DATABASE_URL) throw new Error("Use the isolated memory correction database.");
  const url = new URL(configured);
  if (!["localhost", "127.0.0.1"].includes(url.hostname) || !["/memory_correction_test", "/helm_caio_gw_ci"].includes(url.pathname)) {
    throw new Error("Use a disposable memory correction database.");
  }
}

it("runs memory correction verification in the protected MySQL job after migrations", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  const job = workflow.match(/^  caio-access-gateway-mysql:[\s\S]+?(?=^  [\w-]+:)/m)?.[0] ?? "";
  expect(job).toContain("contains(github.event.pull_request.labels.*.name, 'ci:required-checks')");
  expect(job).not.toContain("head_ref");
  expect(job.indexOf("prisma/setup-db.ts prepare")).toBeGreaterThan(0);
  expect(job.indexOf("lib/memory/correction.mysql.test.ts")).toBeGreaterThan(job.indexOf("prisma/setup-db.ts prepare"));
  expect(job).toContain("MEMORY_CORRECTION_MYSQL_REQUIRED: '1'");
});

const snapshot = (fact: MemoryFact) => ({
  title: fact.title, content: fact.content, status: fact.status, confidence: fact.confidence,
  normalizedValue: fact.normalizedValue === null ? null : JSON.parse(fact.normalizedValue),
});

(required ? describe.sequential : describe.skip)("memory correction ledger on MySQL", () => {
  const suffix = randomUUID().slice(0, 8);
  let workspaceId: string, adminId: string, memberId: string, outsider: { workspaceId: string; userId: string };
  const context = () => ({ workspaceId, actorUserId: adminId, actorType: "USER", actorName: "Synthetic reviewer", sourcePage: "/memory" } as const);
  const actor = async (space: string, label: string, role: WorkspaceRole) => {
    const user = await db.user.create({ data: { name: label, email: `${label}-${suffix}@example.test` } });
    await db.membership.create({ data: { workspaceId: space, userId: user.id, role, status: "ACTIVE" } });
    return user.id;
  };
  const seedFact = (label: string) => db.memoryFact.create({ data: {
    workspaceId, objectType: "MEETING", objectId: randomUUID(), factType: "SUMMARY", sourceType: "MEETING_NOTE", sourceId: randomUUID(),
    title: label, content: `${"Original room observation 📆. ".repeat(12)}`, status: "OBSERVED",
    normalizedValue: JSON.stringify({ original: "Fixture observation", references: Array.from({ length: 12 }, (_, index) => `source-${index}`) }),
  } });

  async function browserSession() {
    web.sessionKey = randomUUID();
    const session = await db.authSession.create({ data: {
      userId: adminId, activeWorkspaceId: workspaceId, providerType: "PASSWORD",
      sessionKeyHash: createHash("sha256").update(web.sessionKey).digest("hex"),
      expiresAt: new Date(Date.now() + 300_000),
    } });
    return { workspaceId, userId: adminId, sessionId: session.id, channel: "browser" } as const;
  }

  beforeAll(async () => {
    const [home, foreign] = await Promise.all(["memory-corrections", "other-workspace"].map(label => db.workspace.create({
      data: { name: label, slug: `${label}-${suffix}` },
    })));
    workspaceId = home.id;
    adminId = await actor(home.id, "review-admin", "ADMIN");
    memberId = await actor(home.id, "member", "MEMBER");
    outsider = { workspaceId: foreign.id, userId: await actor(foreign.id, "foreign-reviewer", "ADMIN") };
  });
  afterAll(() => db.$disconnect());

  it("keeps the entire old and new fact through the normal web correction", async () => {
    const browser = await browserSession();
    const note = `${"合成会议纪要".repeat(14)}📆。`;
    const csvText = `title,date,notes\nSynthetic meeting,2026-12-01T09:00:00Z,${note}`;
    const preview = await previewMeetingCsvRows(browser, { csvText });
    const operationKey = randomUUID();
    const imported = await importMeetingCsvRows(browser, { csvText, expectedHash: preview.contentHash, operationKey });
    const [meetingId] = imported.rows.flatMap(row => row.status === "created" ? [row.meetingRef] : []);
    await runMeetingCsvFactStage(browser, operationKey);
    const fact = await db.memoryFact.findFirstOrThrow({ where: {
      workspaceId, sourceType: "MEETING_NOTE", sourceId: meetingId, factType: "SUMMARY",
    } });
    const old = snapshot(fact);
    const content = "更正后的会后说明📆。".repeat(28);
    const reason = "Reason supplied with the corrected record. ".repeat(8) + "📆";
    expect(JSON.stringify(old).length).toBeGreaterThan(191);
    expect(await correctMemoryFactAction({ factId: fact.id, content, reason })).toEqual({ ok: true });
    const updated = await db.memoryFact.findUniqueOrThrow({ where: { id: fact.id } });
    expect(snapshot(updated)).toEqual({ ...old, content });

    const [correction] = await getCorrections({ workspaceId, memoryFactId: fact.id });
    expect(correction).toMatchObject({ correctionType: "CONTENT_UPDATE", reason, correctedByUserId: adminId });
    expect(JSON.parse(correction.beforeValue ?? "")).toEqual(old);
    expect(JSON.parse(correction.afterValue ?? "")).toEqual(snapshot(updated));
    expect(await getCorrections({ workspaceId: outsider.workspaceId, memoryFactId: fact.id })).toEqual([]);
    const audit = await db.auditLog.findFirstOrThrow({ where: { workspaceId, actionType: "MEMORY_FACT_CORRECTED", targetId: fact.id } });
    expect(audit.userId).toBe(adminId);
    expect(await db.eventLog.count({ where: { workspaceId, eventName: "memory_fact_corrected", targetId: fact.id } })).toBe(1);

    const original = await readMeetingCsvProgress(browser, operationKey);
    expect(await importMeetingCsvRows(browser, { csvText, expectedHash: preview.contentHash, operationKey })).toEqual(original);
    expect(await runMeetingCsvFactStage(browser, operationKey)).toEqual(original);
    expect(await db.memoryFact.findUniqueOrThrow({ where: { id: fact.id } })).toEqual(updated);
    expect(await db.memoryCorrection.count({ where: { workspaceId, memoryFactId: fact.id } })).toBe(1);
  }, 60_000);

  it("records what the normal API actually persisted when it accepts a flexible correction record", async () => {
    await browserSession();
    const structured = await seedFact("Existing structured fact");
    const empty = await seedFact("Legacy fact without normalized content");
    const nullable = await db.memoryFact.update({ where: { id: empty.id }, data: { normalizedValue: null } });
    const legacy = await seedFact("Legacy-compatible structured replacement");
    const extension = "Ignored extension value";
    const arrayValue = [{ label: "Previously accepted array value", verified: true }];
    const cases = [
      { fact: structured, afterValue: { title: 42, content: ["wrong type"], confidence: "99", status: false,
        normalizedValue: null, extension }, expected: snapshot(structured) },
      { fact: nullable, afterValue: { content: "Updated nullable fact 📆", normalizedValue: null, extension },
        expected: { ...snapshot(nullable), content: "Updated nullable fact 📆" } },
      { fact: nullable, afterValue: { content: "Updated nullable fact using the original default" },
        expected: { ...snapshot(nullable), content: "Updated nullable fact using the original default", normalizedValue: {} } },
      { fact: legacy, afterValue: { content: "Updated array-valued fact", normalizedValue: arrayValue, extension },
        expected: { ...snapshot(legacy), content: "Updated array-valued fact", normalizedValue: arrayValue } },
    ];
    for (const { fact, afterValue, expected } of cases) {
      const before = snapshot(await db.memoryFact.findUniqueOrThrow({ where: { id: fact.id } }));
      const request = new Request(`https://example.test/api/memory/facts/${fact.id}/correct`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ correctionType: "CONTENT_UPDATE", afterValue }),
      });
      const response = await correctFactRequest(request, { params: Promise.resolve({ id: fact.id }) });
      expect(response.status).toBe(200);
      const responseBody = await response.json();
      expect(responseBody).toMatchObject({ success: true, data: { updatedContent: expected.content, correctionId: expect.any(String) } });
      const correctionId: string = responseBody.data.correctionId;
      const current = await db.memoryFact.findUniqueOrThrow({ where: { id: fact.id } });
      expect(snapshot(current)).toEqual(expected);
      const correction = await db.memoryCorrection.findUniqueOrThrow({ where: { id: correctionId, workspaceId, memoryFactId: fact.id } });
      const audit = await db.auditLog.findFirstOrThrow({
        where: { workspaceId, targetId: fact.id, actionType: "MEMORY_FACT_CORRECTED", payload: { contains: correctionId } },
      });
      const event = await db.eventLog.findFirstOrThrow({
        where: { workspaceId, targetId: fact.id, eventName: "memory_fact_corrected", metadata: { contains: correctionId } },
      });
      expect.soft(JSON.parse(correction.beforeValue ?? "")).toEqual(before);
      expect.soft(JSON.parse(audit.payload ?? "").beforeValue).toEqual(before);
      expect.soft(JSON.parse(event.metadata ?? "").beforeValue).toEqual(before);
      expect.soft(JSON.parse(correction.afterValue ?? "")).toEqual(expected);
      expect.soft(JSON.parse(audit.payload ?? "").afterValue).toEqual(expected);
      expect.soft(JSON.parse(event.metadata ?? "").afterValue).toEqual(expected);
    }
  }, 60_000);

  it("retains all correction fields and the exact predecessor under concurrent edits", async () => {
    const fact = await seedFact("Structured old observation");
    const first = { title: "First correction 📆", content: "First long update 📆".repeat(18), status: "ACTIVE", confidence: 81,
      normalizedValue: { check: "First", text: "Retained first source evidence".repeat(10) } } as const;
    const next = { title: "Second correction 📆", content: "Second long update 📆".repeat(18), status: "OBSERVED", confidence: 91,
      normalizedValue: { check: "Second", text: "Retained second source evidence".repeat(10) } } as const;
    const outcomes = await Promise.all([first, next].map(afterValue => correctMemoryFact({
      ...context(), memoryFactId: fact.id, correctionType: "CONTENT_UPDATE", afterValue,
    })));
    const before = snapshot(fact);
    const firstWrite = outcomes.find(result => JSON.parse(result.correction.beforeValue ?? "").content === before.content);
    const secondWrite = outcomes.find(result => result !== firstWrite);
    if (!firstWrite || !secondWrite) throw new Error("Expected two successive corrections");
    expect(JSON.parse(firstWrite.correction.beforeValue ?? "")).toEqual(before);
    expect(secondWrite.correction.beforeValue).toBe(firstWrite.correction.afterValue);
    for (const result of outcomes) {
      expect(JSON.parse(result.correction.afterValue ?? "")).toEqual(snapshot(result.fact));
      expect(result.correction.beforeValue?.length).toBeGreaterThan(191);
      expect(result.correction.afterValue?.length).toBeGreaterThan(191);
    }
    const final = await db.memoryFact.findUniqueOrThrow({ where: { id: fact.id } });
    expect(snapshot(final)).toEqual(snapshot(secondWrite.fact));
    expect(outcomes.map(result => snapshot(result.fact))).toEqual(expect.arrayContaining([first, next]));
    expect(await db.memoryCorrection.count({ where: { workspaceId, memoryFactId: fact.id } })).toBe(2);
  }, 60_000);

  it("rolls back each fact change when the correction write fails and permits an authorized retry", async () => {
    const fact = await seedFact("Correction rollback fixture");
    const operations = [
      (reason: string) => confirmMemoryFact({ ...context(), memoryFactId: fact.id, reason }),
      (reason: string) => correctMemoryFact({ ...context(), memoryFactId: fact.id, correctionType: "CONTENT_UPDATE",
        afterValue: { content: "Revised detailed observation 📆".repeat(12) }, reason }),
      (reason: string) => invalidateMemoryFact({ ...context(), memoryFactId: fact.id, reason }),
      (reason: string) => deleteMemoryFact({ ...context(), memoryFactId: fact.id, reason }),
    ];
    await expect(invalidateMemoryFact({ ...context(), memoryFactId: fact.id, actorUserId: memberId })).rejects.toMatchObject({
      code: "WORKSPACE_SERVICE_GOVERNANCE_REQUIRED",
    });
    await expect(deleteMemoryFact({ ...context(), workspaceId: outsider.workspaceId, actorUserId: outsider.userId, memoryFactId: fact.id }))
      .rejects.toThrow("未找到对应记忆");

    const current = () => db.memoryFact.findUniqueOrThrow({ where: { id: fact.id } });
    const reason = "Synthetic rejected correction";
    await db.$executeRawUnsafe("ALTER TABLE `MemoryCorrection` ADD CONSTRAINT `memory_correction_rollback_test` CHECK (reason <> 'Synthetic rejected correction')");
    try {
      for (const operation of operations) {
        await expect(operation(reason)).rejects.toThrow(/memory_correction_rollback_test/iu);
        expect(await current()).toEqual(fact);
        expect(await db.memoryCorrection.count({ where: { workspaceId, memoryFactId: fact.id } })).toBe(0);
        expect(await db.auditLog.count({ where: { workspaceId, targetId: fact.id } })).toBe(0);
      }
    } finally {
      await db.$executeRawUnsafe("ALTER TABLE `MemoryCorrection` DROP CHECK `memory_correction_rollback_test`");
    }

    const retryReason = "Retried with an authorized long reason 📆.".repeat(8);
    const confirmed = await operations[0](retryReason);
    expect(confirmed.fact).toMatchObject({ status: "ACTIVE", confirmedByUser: true });
    expect(JSON.parse(confirmed.correction.beforeValue ?? "")).toEqual({ confirmedByUser: false, status: "OBSERVED" });
    expect(JSON.parse(confirmed.correction.afterValue ?? "")).toEqual({ confirmedByUser: true, status: "ACTIVE" });
    const corrected = await operations[1](retryReason);
    expect(corrected.fact.content).toContain("Revised detailed observation");
    const invalidated = await operations[2](retryReason);
    expect(invalidated.fact.status).toBe("INVALID");
    expect(JSON.parse(invalidated.correction.beforeValue ?? "")).toEqual({ status: "ACTIVE" });
    expect(JSON.parse(invalidated.correction.afterValue ?? "")).toEqual({ status: "INVALID" });
    const deleted = await operations[3](retryReason);
    expect(deleted.fact.status).toBe("ARCHIVED");
    const all = await getCorrections({ workspaceId, memoryFactId: fact.id });
    expect(all).toHaveLength(4);
    expect(all.every(record => record.reason === retryReason)).toBe(true);
    expect(JSON.parse(deleted.correction.beforeValue ?? "")).toEqual({
      status: "INVALID", title: invalidated.fact.title, content: invalidated.fact.content,
    });
    expect(JSON.parse(deleted.correction.afterValue ?? "")).toEqual({ status: "ARCHIVED" });
  }, 60_000);
});
