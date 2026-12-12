import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { type WorkspaceRole } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BUSINESS_ACTION_ROUTES } from "@/lib/ai-device/business-action-caller";
import { db } from "@/lib/db";
import {
  importMeetingCsvRows, isWorkspaceCsvType, previewMeetingCsvRows, readMeetingCsvProgress, type WorkspaceCsvActor,
} from "@/lib/imports/workspace-csv.service";

const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
if (process.env.CONTACT_CSV_MYSQL_REQUIRED === "1" && (!databaseUrl || databaseUrl !== process.env.DATABASE_URL)) {
  throw new Error("Meeting CSV verification requires its migrated MySQL database.");
}

it("runs the meeting suite after migration and does not register a public meeting import", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  const job = workflow.match(/^  caio-access-gateway-mysql:[\s\S]+?(?=^  [\w-]+:)/m)?.[0] ?? "";
  expect(job).toContain("contains(github.event.pull_request.labels.*.name, 'ci:required-checks')");
  expect(job).not.toContain("head_ref");
  expect(job.indexOf("prisma/setup-db.ts prepare")).toBeGreaterThan(0);
  expect(job.indexOf("lib/imports/meeting-csv.mysql.test.ts")).toBeGreaterThan(job.indexOf("prisma/setup-db.ts prepare"));
  expect(isWorkspaceCsvType("meetings")).toBe(false);
  expect(Object.keys(BUSINESS_ACTION_ROUTES).some(route => route.startsWith("imports/csv/meetings"))).toBe(false);
});

(databaseUrl ? describe.sequential : describe.skip)("meeting CSV row staging on MySQL", () => {
  const suffix = randomUUID().slice(0, 8);
  let admin: WorkspaceCsvActor, other: WorkspaceCsvActor, operator: WorkspaceCsvActor,
    viewer: WorkspaceCsvActor, external: WorkspaceCsvActor, workspaceId: string, foreignWorkspace: string;
  const email = (stem: string) => `${stem}-${suffix}@example.test`;
  const date = "2026-12-01T09:00:00Z";
  const headers = "title,date,notes,participantEmails,companyName,opportunityTitle,actionItems";
  const meet = (...rows: string[]) => [headers, ...rows].join("\n");
  async function actor(name: string, role: WorkspaceRole, space: string) {
    const user = await db.user.create({ data: { name, email: email(name) } });
    await db.membership.create({ data: { workspaceId: space, userId: user.id, role, status: "ACTIVE" } });
    const session = await db.authSession.create({ data: {
      userId: user.id, providerType: "PASSWORD", sessionKeyHash: randomUUID(), activeWorkspaceId: space,
      expiresAt: new Date(Date.now() + 600_000),
    } });
    return { channel: "browser", workspaceId: space, userId: user.id, sessionId: session.id } as const;
  }
  const counts = () => {
    const where = { workspaceId };
    return Promise.all([
      db.meeting.count({ where }), db.meetingNote.count({ where }), db.actionItem.count({ where }),
      db.memoryEntry.count({ where }), db.importJob.count({ where }), db.company.count({ where }),
      db.usageLedger.count({ where: { ...where, usageType: "CRM_IMPORT" } }),
      db.eventLog.count({ where: { ...where, eventName: { in: ["csv_import_completed", "meeting_memory_processed"] } } }),
      db.auditLog.count({ where: { ...where, actionType: { in: ["CSV_IMPORT_COMPLETED", "MEETING_MEMORY_PROCESSED"] } } }),
    ]);
  };
  async function command(csvText: string) {
    const { contentHash: expectedHash } = await previewMeetingCsvRows(admin, { csvText });
    return { csvText, expectedHash, operationKey: randomUUID() };
  }

  beforeAll(async () => {
    if (databaseUrl !== process.env.DATABASE_URL) throw new Error("Use the isolated fixture database.");
    const [home, foreign] = await Promise.all(["meetings", "foreign"].map(label => db.workspace.create({
      data: { name: "Synthetic " + label, slug: label + "-" + suffix },
    })));
    workspaceId = home.id;
    foreignWorkspace = foreign.id;
    admin = await actor("admin", "ADMIN", workspaceId);
    other = await actor("other", "ADMIN", workspaceId);
    operator = await actor("operator", "OPERATOR", workspaceId);
    viewer = await actor("viewer", "MEMBER", workspaceId);
    external = await actor("foreign", "ADMIN", foreignWorkspace);
  }, 120_000);
  afterAll(() => db.$disconnect());

  it("previews shape and bounded issue codes with a live authorized session and no business write", async () => {
    const input = { csvText: meet(
      `Confidential synthetic title,${date},Synthetic meeting note`,
      `,${date},Notes only`,
      "Invalid date,absent,Synthetic date",
      `No note,${date},`,
      `Overflow,${date},${"a".repeat(193)}`,
    ) };
    const before = await counts();
    const receipt = await previewMeetingCsvRows(operator, input);
    expect(receipt).toEqual({
      contentHash: expect.stringMatching(/^[0-9a-f]{64}$/), totalRows: 5, rows: [
        { rowNumber: 2, issue: null }, { rowNumber: 3, issue: "missing_title" },
        { rowNumber: 4, issue: "invalid_date" }, { rowNumber: 5, issue: "missing_notes" },
        { rowNumber: 6, issue: "value_too_long" },
      ],
    });
    expect(JSON.stringify(receipt)).not.toContain("Confidential synthetic title");
    await expect(previewMeetingCsvRows(viewer, input)).rejects.toMatchObject({ code: "forbidden" });
    await expect(previewMeetingCsvRows({ channel: "cli", workspaceId, userId: admin.userId,
      connectionId: randomUUID(), credential: "unused-closed-channel" }, input)).rejects.toMatchObject({ code: "forbidden" });
    await expect(previewMeetingCsvRows(admin, { csvText: "title,date,notes\n\"Unclosed" })).rejects.toMatchObject({ code: "invalid_csv" });
    expect(await counts()).toEqual(before);
  });

  it("rolls back a failed row and resumes its original number without recreating its committed meeting", async () => {
    const company = await db.company.create({ data: { workspaceId, name: "Synthetic company" } });
    const opportunity = await db.opportunity.create({ data: { workspaceId, title: "Synthetic opportunity", companyId: company.id,
      ownerId: admin.userId, type: "CLIENT", stage: "NEW",
    } });
    const participants = await Promise.all(["first", "second"].map(name => db.contact.create({
      data: { workspaceId, name, email: email(name) },
    })));
    const input = await command(meet(
      `Shared review,${date},Confidential summary,"FIRST-${suffix.toUpperCase()}@example.test,${participants[1].email}",${company.name},${opportunity.title},Follow up;Send outline`,
      `Shared review,${date},Recoverable synthetic note,,Rollback company`,
    ));
    const before = await counts();
    await db.$executeRawUnsafe("ALTER TABLE `MemoryEntry` ADD CONSTRAINT `csv_meeting_row_test` CHECK (content <> 'Recoverable synthetic note')");
    let firstRef: string;
    try {
      const partial = await importMeetingCsvRows(admin, input);
      expect(partial).toEqual({
        state: "in_progress", totalRows: 2, created: 1, memoryPending: 1, failed: 1, rows: [
          { rowNumber: 2, status: "created", meetingRef: expect.any(String), memoryStage: "pending" },
          { rowNumber: 3, status: "failed", error: "row_failed" },
        ],
      });
      const first = partial.rows[0];
      if (first.status !== "created") throw new Error("The first fixture was not staged");
      firstRef = first.meetingRef;
      expect(await counts()).toEqual(before.map((value, index) => value + [1, 1, 2, 1, 1, 0, 0, 0, 0][index]));
      expect(await readMeetingCsvProgress(admin, input.operationKey)).toEqual(partial);
      expect(await db.meeting.findUniqueOrThrow({ where: { id: firstRef }, include: { contacts: true, note: true, actionItems: true } }))
        .toMatchObject({ companyId: company.id, opportunityId: opportunity.id, ownerId: admin.userId,
          status: "COMPLETED", note: { summary: "Confidential summary" },
        });
      expect(await db.contact.count({ where: { workspaceId, meetings: { some: { id: firstRef } } } })).toBe(2);
      expect(await db.actionItem.count({ where: { workspaceId, meetingId: firstRef, status: "SUGGESTED", executionMode: "SUGGEST_ONLY" } })).toBe(2);
      expect(JSON.stringify(partial)).not.toContain("Confidential summary");
      expect(await db.company.count({ where: { workspaceId, name: "Rollback company" } })).toBe(0);
    } finally {
      await db.$executeRawUnsafe("ALTER TABLE `MemoryEntry` DROP CHECK `csv_meeting_row_test`");
    }

    const [one, two] = await Promise.all([importMeetingCsvRows(admin, input), importMeetingCsvRows(admin, input)]);
    expect(one).toEqual(two);
    expect(one).toMatchObject({ state: "in_progress", created: 2, memoryPending: 2, failed: 0,
      rows: [{ status: "created", meetingRef: firstRef, memoryStage: "pending" }, { status: "created", memoryStage: "pending" }],
    });
    expect(await counts()).toEqual(before.map((value, index) => value + [2, 2, 3, 2, 1, 1, 0, 0, 0][index]));
    expect(await db.meeting.count({ where: { workspaceId, title: "Shared review", startsAt: new Date(date) } })).toBe(2);
    const job = await db.importJob.findFirstOrThrow({ where: { workspaceId, operationKey: input.operationKey }, include: { items: true } });
    expect(job.status).toBe("RUNNING");
    expect(job.finishedAt).toBeNull();
    expect(job.items).toHaveLength(2);
    expect(job.items.every(item => item.payload === null && item.normalizedPayload === '{"memoryStage":"pending"}')).toBe(true);
    const after = await counts();
    const changed = await command(input.csvText.replace("Confidential summary", "Changed summary"));
    await expect(importMeetingCsvRows(admin, { ...changed, operationKey: input.operationKey })).rejects.toMatchObject({ code: "operation_conflict" });
    await expect(readMeetingCsvProgress(other, input.operationKey)).rejects.toMatchObject({ code: "not_found" });
    await expect(readMeetingCsvProgress(external, input.operationKey)).rejects.toMatchObject({ code: "not_found" });
    await db.membership.update({ where: { workspaceId_userId: { workspaceId, userId: admin.userId } }, data: { status: "INACTIVE" } });
    try {
      await expect(importMeetingCsvRows(admin, input)).rejects.toMatchObject({ code: "forbidden" });
      await expect(readMeetingCsvProgress(admin, input.operationKey)).rejects.toMatchObject({ code: "forbidden" });
    } finally {
      await db.membership.update({ where: { workspaceId_userId: { workspaceId, userId: admin.userId } }, data: { status: "ACTIVE" } });
    }
    expect(await counts()).toEqual(after);
  });

  it("refuses missing or ambiguous associations and never links records from another workspace", async () => {
    const foreign = await db.contact.create({ data: { workspaceId: foreignWorkspace, name: "Foreign", email: email("foreign-contact") } });
    const archived = await db.contact.create({ data: { workspaceId, name: "Archived", email: email("archived"), archivedAt: new Date() } });
    await db.opportunity.createMany({ data: [
      { workspaceId, title: "Ambiguous opportunity", type: "CLIENT", stage: "NEW" },
      { workspaceId, title: "Ambiguous opportunity", type: "CLIENT", stage: "NEW" },
      { workspaceId: foreignWorkspace, title: "Foreign opportunity", type: "CLIENT", stage: "NEW" },
    ] });
    await db.company.createMany({ data: [{ workspaceId, name: "Ambiguous company" }, { workspaceId, name: "Ambiguous company" }] });
    const input = await command(meet(
      `Foreign contact,${date},Synthetic notes,${foreign.email}`,
      `Archived contact,${date},Synthetic notes,${archived.email}`,
      `Foreign opportunity,${date},Synthetic notes,,,Foreign opportunity`,
      `Duplicate opportunity,${date},Synthetic notes,,,Ambiguous opportunity`,
      `Duplicate company,${date},Synthetic notes,,Ambiguous company`,
      `Missing match,${date},Synthetic notes,,Conflicting company,Synthetic opportunity`,
    ));
    const before = await counts();
    const result = await importMeetingCsvRows(admin, input);
    expect(result).toMatchObject({ state: "partial", created: 0, memoryPending: 0, failed: 6, rows: [
      { status: "failed", error: "contact_unavailable" }, { status: "failed", error: "contact_unavailable" },
      { status: "failed", error: "opportunity_unavailable" }, { status: "failed", error: "opportunity_unavailable" },
      { status: "failed", error: "company_ambiguous" }, { status: "failed", error: "association_conflict" },
    ] });
    expect(await counts()).toEqual(before.map((value, index) => value + Number(index === 4)));
  });
});
