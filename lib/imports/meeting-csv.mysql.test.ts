import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { PrismaClient, type Prisma, type WorkspaceRole } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GET as meetingResultRoute, POST as meetingApplyRoute } from "@/app/api/imports/csv/meetings/route";
import { POST as meetingPreviewRoute } from "@/app/api/imports/csv/meetings/preview/route";
import { previewCsvImportAction, runCsvImportAction, workspaceCsvBrowserStateAction } from "@/features/imports/actions";
import { generateMeetingActionItemsAction } from "@/features/meetings/actions";
import { BUSINESS_ACTION_ROUTES, MEETING_CSV_CAPABILITIES, MEETING_CSV_ROUTES } from "@/lib/ai-device/business-action-caller";
import { addBusinessMember, claimBusinessAccessToken, createBusinessWorkspace, databaseNow, enableBusinessActionChannel } from "@/lib/ai-device/business-action.mysql-test-fixtures";
import { generatePostMeetingActionSuggestions } from "@/lib/ai";
import { SESSION_ID_COOKIE } from "@/lib/auth/session-cookies";
import { db } from "@/lib/db";
import { EXECUTION_SECTION_MARKER, mergeManagedSummarySection, OFFICIAL_WRITE_SECTION_MARKER } from "@/lib/helm-v2/managed-summary-section";
import { createBlocker } from "@/lib/memory/blocker.service";
import { generateMeetingBriefingSnapshot } from "@/lib/memory/briefing.service";
import { extractMeetingCommitmentDrafts } from "@/lib/memory/commitment-extraction.service";
import { createCommitment } from "@/lib/memory/commitment.service";
import { correctMemoryFact, deleteMemoryFact, invalidateMemoryFact } from "@/lib/memory/correction.service";
import { reviewMemoryDistillationCandidate } from "@/lib/memory/distillation-candidate-store";
import { extractMeetingFactDrafts } from "@/lib/memory/fact-extraction.service";
import { meetingFactLinkVersion, registerOrdinaryMeetingFactLink } from "@/lib/memory/meeting-fact-links";
import { processMeetingMemory } from "@/lib/memory/meeting-memory-pipeline.service";
import { createMemoryFact } from "@/lib/memory/memory-fact.service";
import { registerAutomaticMeetingSuggestions } from "@/lib/memory/meeting-suggestions";
import { revokeMemberAgentConnection } from "@/lib/member-mcp/connection-service";
import { meetingTimelineSource } from "@/lib/memory/meeting-timeline";
import { readMeetingCsvDistillationReceipt } from "@/lib/imports/meeting-csv-distillation";
import { bindMeetingCsvRow, prepareMeetingCsvRowWrite } from "@/lib/imports/meeting-csv-row-binding";
import { readMeetingCsvFactLinksReceipt } from "@/lib/imports/meeting-csv-fact-links";
import {
  importMeetingCsvRows, isWorkspaceCsvType, prepareDedicatedMeetingCsvForServiceV2, prepareMeetingCsvForService, prepareMeetingCsvForServiceV2,
  previewMeetingCsvRows, previewWorkspaceCsvForBrowser, readMeetingCsvProgress,
  runMeetingCsvActivityStage, runMeetingCsvBlockerStage, runMeetingCsvBriefingStage, runMeetingCsvCommitmentStage, runMeetingCsvDeterministicSuggestionStage,
  runMeetingCsvDistillationStage,
  runMeetingCsvFactLinksStage, runMeetingCsvFactStage, runMeetingCsvSummaryStage, runMeetingCsvTimelineStage, settleMeetingCsvImport, type WorkspaceCsvActor,
} from "@/lib/imports/workspace-csv.service";

// The web action uses a real MySQL session, membership and policy. Only the Next.js request context is supplied here.
const web = vi.hoisted(() => ({ sessionKey: "" }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => name === SESSION_ID_COOKIE ? { value: web.sessionKey } : undefined }),
  headers: async () => new Headers(),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
if (process.env.CONTACT_CSV_MYSQL_REQUIRED === "1" && (!databaseUrl || databaseUrl !== process.env.DATABASE_URL)) {
  throw new Error("Meeting CSV verification requires its migrated MySQL database.");
}

it("runs the meeting suite after migration and registers only the scoped meeting routes", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  const job = workflow.match(/^  caio-access-gateway-mysql:[\s\S]+?(?=^  [\w-]+:)/m)?.[0] ?? "";
  expect(job).toContain("contains(github.event.pull_request.labels.*.name, 'ci:required-checks')");
  expect(job).not.toContain("head_ref");
  expect(job.indexOf("prisma/setup-db.ts prepare")).toBeGreaterThan(0);
  expect(job.indexOf("lib/imports/meeting-csv.mysql.test.ts")).toBeGreaterThan(job.indexOf("prisma/setup-db.ts prepare"));
  expect(isWorkspaceCsvType("meetings")).toBe(false);
  expect(Object.fromEntries(Object.entries(BUSINESS_ACTION_ROUTES).filter(([route]) => route.startsWith("imports/csv/meetings")))).toEqual({
    "imports/csv/meetings/preview:POST": "platform.meeting-csv.preview",
    "imports/csv/meetings:POST": "platform.meeting-csv.run",
    "imports/csv/meetings:GET": "platform.meeting-csv.result",
  });
});

it("encodes the private row commitment in canonical order", () => {
  const hash = "a".repeat(64);
  const mapped = { actionItems: "", notes: 'Line 1\n"Line 2"', opportunityTitle: "",
    companyName: "", participantEmails: "", date: "", title: "Fixture 🚀" };
  const commitment = bindMeetingCsvRow(hash, { rowNumber: 2, mapped });
  expect(commitment).toEqual({ rowNumber: 2, digest: "b015e807585c9b96c4611d867d708cbaea8f917ad4b12c64ac1b848402eca958" });
  expect(bindMeetingCsvRow("b".repeat(64), { rowNumber: 2, mapped })).not.toEqual(commitment);
  expect(() => bindMeetingCsvRow(hash, { rowNumber: 1, mapped })).toThrow("invalid_meeting_csv_row_binding");
  expect(() => bindMeetingCsvRow(hash, { rowNumber: 2, mapped: { ...mapped, raw: "Unmapped" } }))
    .toThrow("invalid_meeting_csv_row_binding");
});

it("binds frozen dates and Core projections on v2 without altering v1", () => {
  const hash = "a".repeat(64);
  const mapped = { title: "Fixture 🚀", date: "2026-12-13", participantEmails: "A@example.test; a@example.test",
    companyName: "", opportunityTitle: "", notes: "First decision。Next decision", actionItems: "Do one;Do two" };
  const row = { rowNumber: 2, mapped };
  const starts = new Date("2026-12-13T10:00:00.000Z");
  const prepared = prepareMeetingCsvRowWrite(hash, row, starts);
  const [domain, contents, number, v1, frozen, projection] = JSON.parse(prepared.bytes);
  expect([domain, contents, number, v1, frozen]).toEqual(["meeting-csv-row:v2", hash, 2,
    bindMeetingCsvRow(hash, row).digest, starts.toISOString()]);
  expect(projection).toMatchObject({ kind: "ready", startsAt: starts.toISOString(), endsAt: "2026-12-13T11:00:00.000Z",
    emails: ["a@example.test"], actionTexts: ["Do one", "Do two"], confirmations: "Do one;Do two",
    confirmationsAuthored: true, keyDecisions: "First decision\nNext decision" });
  expect(projection).not.toHaveProperty("sourceRevision");
  expect(prepareMeetingCsvRowWrite(hash, row, new Date(starts.getTime() + 1)).digest).not.toBe(prepared.digest);
  expect(prepareMeetingCsvRowWrite(hash, { ...row, rowNumber: 3 }, starts).digest).not.toBe(prepared.digest);
  expect(prepareMeetingCsvRowWrite(hash, { ...row, mapped: { ...mapped, actionItems: "Different" } }, starts).digest).not.toBe(prepared.digest);
  const rejected = prepareMeetingCsvRowWrite(hash, row, null);
  expect(JSON.parse(rejected.bytes).slice(4)).toEqual([null, { kind: "rejected", code: "invalid_date" }]);
  expect(rejected.bytes).not.toContain(mapped.notes);
});

async function inTimezone<T>(
  zone: string, operation: "preview" | "import" | "facts" | "ordinary-facts" | "blockers" | "commitments" | "timeline" | "activity" | "briefing",
  actor: WorkspaceCsvActor, input: object, referenceTime?: string,
) {
  const service = new URL("./workspace-csv.service.ts", import.meta.url).href;
  const dbPath = new URL("../db.ts", import.meta.url).href;
  const extractionPath = new URL("../memory/fact-extraction.service.ts", import.meta.url).href;
  const script = `
    import { writeFileSync } from "node:fs";
    import { text } from "node:stream/consumers";
    const service = await import(${JSON.stringify(service)});
    const database = await import(${JSON.stringify(dbPath)});
    const { previewMeetingCsvRows, importMeetingCsvRows, runMeetingCsvFactStage, runMeetingCsvBlockerStage,
      runMeetingCsvCommitmentStage, runMeetingCsvTimelineStage, runMeetingCsvActivityStage, runMeetingCsvBriefingStage } = service.default ?? service;
    const { db } = database.default ?? database;
    try {
      const { operation, actor, input, referenceTime } = JSON.parse(await text(process.stdin));
      if (referenceTime) Date.now = () => Date.parse(referenceTime);
      let result;
      if (operation === "ordinary-facts") {
        const extraction = await import(${JSON.stringify(extractionPath)});
        const { extractMeetingFactDrafts } = extraction.default ?? extraction;
        const meeting = await db.meeting.findUniqueOrThrow({ where: { id: input.meetingRef }, include: { contacts: true, note: true } });
        result = extractMeetingFactDrafts({ workspaceId: actor.workspaceId, actorName: "Synthetic fact actor", meeting })
          .find(draft => draft.content === input.sentence)?.freshnessScore;
      } else if (operation === "facts") {
        result = await runMeetingCsvFactStage(actor, input.operationKey);
      } else if (operation === "blockers") {
        result = await runMeetingCsvBlockerStage(actor, input.operationKey);
      } else if (operation === "commitments") {
        result = await runMeetingCsvCommitmentStage(actor, input.operationKey);
      } else if (operation === "timeline") {
        result = await runMeetingCsvTimelineStage(actor, input.operationKey);
      } else if (operation === "activity") {
        result = await runMeetingCsvActivityStage(actor, input.operationKey);
      } else if (operation === "briefing") {
        result = await runMeetingCsvBriefingStage(actor, input.operationKey);
      } else {
        result = await (operation === "preview" ? previewMeetingCsvRows : importMeetingCsvRows)(actor, input);
      }
      writeFileSync(3, JSON.stringify(result));
    } finally {
      await db.$disconnect();
    }
  `;
  const child = spawn(process.execPath, ["--import", "tsx", "--import", "./scripts/node-hooks/allow-server-only.mjs",
    "--input-type=module", "--eval", script], {
    env: { ...process.env, TZ: zone, LLM_ENABLED: "false" }, timeout: 15_000, stdio: ["pipe", "ignore", "pipe", "pipe"],
  });
  let output = "", diagnostic = "";
  child.stdio[3].on("data", (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr.on("data", (chunk: Buffer) => { diagnostic += chunk.toString(); });
  child.stdin.on("error", () => {});
  child.stdin.end(JSON.stringify({ operation, actor, input, referenceTime }));
  const [code] = await once(child, "close");
  if (code !== 0) throw new Error(diagnostic || "CSV timezone fixture exited early");
  return JSON.parse(output) as T;
}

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

  async function prepareSuggestionStage(operationKey: string) {
    await runMeetingCsvFactStage(admin, operationKey);
    await runMeetingCsvCommitmentStage(admin, operationKey);
    await runMeetingCsvBlockerStage(admin, operationKey);
  }

  async function prepareSettlementStage(operationKey: string) {
    await prepareSuggestionStage(operationKey);
    await runMeetingCsvTimelineStage(admin, operationKey);
    await runMeetingCsvDeterministicSuggestionStage(admin, operationKey);
    await runMeetingCsvSummaryStage(admin, operationKey);
    await runMeetingCsvFactLinksStage(admin, operationKey);
    await runMeetingCsvActivityStage(admin, operationKey);
    await runMeetingCsvDistillationStage(admin, operationKey);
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

  it("prepares every mapped row without opening a job and preserves the native calendar", async () => {
    const browserOrigin = "https://fixture.example.test";
    const key = randomUUID();
    const home = await db.workspace.create({ data: { name: "Preparation fixture", slug: "prepare-" + suffix } });
    const preparer = await actor("preparation", "ADMIN", home.id);
    const session = await db.authSession.create({ data: {
      userId: preparer.userId, providerType: "PHONE_CODE", activeWorkspaceId: preparer.workspaceId,
      expiresAt: new Date(Date.now() + 600_000), sessionKeyHash: createHash("sha256").update(key).digest("hex"),
    } });
    const privateUrl = process.env.CSV_PREPARATION_TEST_READ_URL;
    const reader = privateUrl ? new PrismaClient({ datasourceUrl: privateUrl, log: [] }) : db;
    const operationKey = "meeting-csv:" + randomUUID();
    const csvText = [
      "When,Description,Subject",
      "2026-11-01 01:30,Local fall transition,First",
      ",Undated,Second",
      "2026-12-31T23:50:00-05:00,Crosses midnight,Third",
      '2026-12-13,"Line one\nLine two",Fourth',
      "2026-12-13,Duplicate,Fifth",
      "2026-12-13,Duplicate,Fifth",
      "2026-12-14,Last row,Seventh",
    ].join("\n");
    const mapping = { notes: "Description", date: "When", title: "Subject" };
    const preview = await previewWorkspaceCsvForBrowser("meetings", session.id, { csvText, mapping }, true);
    expect(preview.sampleRows).toHaveLength(5);
    const submission = { csvText, mapping, operationKey, expectedHash: preview.contentHash, expectedScope: preview.recoveryScope };
    const request = (input: object, cookie = `${SESSION_ID_COOKIE}=${key}`, origin = browserOrigin) =>
      new Request(browserOrigin, { method: "POST", body: JSON.stringify(input), headers: {
        "content-type": "application/json", origin, "sec-fetch-site": "same-origin", cookie,
      } });
    const access = { channel: "web" as const, browserOrigin, client: reader };
    const state = () => Promise.all([
      db.meeting.count({ where: { workspaceId: home.id } }), db.importJob.count({ where: { workspaceId: home.id } }),
      db.usageLedger.count({ where: { workspaceId: home.id } }), db.eventLog.count({ where: { workspaceId: home.id } }),
      db.importSource.count({ where: { workspaceId: home.id } }), db.importItem.count({ where: { workspaceId: home.id } }),
      db.billingAccount.count({ where: { workspaceId: home.id } }), db.trialState.count({ where: { workspaceId: home.id } }),
      db.workerEntitlement.count({ where: { workspaceId: home.id } }),
    ]);
    try {
      const before = await state();
      const prepared = await prepareMeetingCsvForService(request(submission), access);
      expect(prepared.ok).toBe(true);
      if (!prepared.ok) throw new Error("Preparation refused");
      const writer = await prepareMeetingCsvForServiceV2(request(submission), access);
      expect(writer.ok).toBe(true);
      if (!writer.ok) throw new Error("Writer preparation refused");
      expect(writer.rowBinding.version).toBe(2);
      expect(writer.contentHash).toBe(prepared.contentHash);
      expect(writer.meetingStartsAt).toEqual(prepared.meetingStartsAt);
      expect(writer.calendar).toEqual(prepared.calendar);
      expect(writer.rowWrites).toHaveLength(7);
      for (const [index, payload] of writer.rowWrites.entries()) {
        expect(writer.rowBinding.rows[index]).toEqual({ rowNumber: payload.rowNumber,
          digest: createHash("sha256").update(payload.bytes).digest("hex") });
        expect(JSON.parse(payload.bytes)[3]).toBe(prepared.rowBinding.rows[index].digest);
      }
      expect(JSON.parse(writer.rowWrites[1].bytes).at(-1)).toEqual({ kind: "rejected", code: "invalid_date" });
      expect(prepared).not.toHaveProperty("rowWrites");
      const injected = await prepareMeetingCsvForServiceV2(request({ ...submission, rowWrites: writer.rowWrites }), access);
      expect(!injected.ok && injected.response.status).toBe(400);
      expect(prepared.rowBinding.version).toBe(1);
      expect(prepared.rowBinding.rows.map(row => row.rowNumber)).toEqual([2, 3, 4, 5, 6, 7, 8]);
      const [first] = preview.sampleRows;
      expect(prepared.rowBinding.rows[0]).toEqual(bindMeetingCsvRow(prepared.contentHash, first));
      expect(bindMeetingCsvRow(prepared.contentHash, { ...first, mapped: { ...first.mapped, notes: "Changed" } }))
        .not.toEqual(prepared.rowBinding.rows[0]);
      expect(bindMeetingCsvRow(prepared.contentHash, { ...first, rowNumber: 3 })).not.toEqual(prepared.rowBinding.rows[1]);
      expect(prepared.rowBinding.rows[4].digest).not.toBe(prepared.rowBinding.rows[5].digest);
      const swapped = await prepareMeetingCsvForService(request({ ...submission,
        mapping: { ...mapping, title: "Description", notes: "Subject" } }), access);
      expect(!swapped.ok && swapped.response.status).toBe(409);
      const second = ",Undated,Second", seventh = "2026-12-14,Last row,Seventh";
      const reorderedCsv = csvText.replace(second, "Swap placeholder").replace(seventh, second).replace("Swap placeholder", seventh);
      const reordered = await prepareMeetingCsvForService(request({ ...submission, csvText: reorderedCsv }), access);
      expect(!reordered.ok && reordered.response.status).toBe(409);
      expect(JSON.stringify(prepared.rowBinding)).not.toContain("Local fall transition");
      const repeated = await prepareMeetingCsvForService(request({ ...submission,
        mapping: { title: "Subject", date: "When", notes: "Description" } }), access);
      expect(repeated.ok && repeated.rowBinding).toEqual(prepared.rowBinding);
      expect(prepared.meetingStartsAt).toHaveLength(7);
      expect(prepared.meetingStartsAt[1]).toBeNull();
      expect(prepared.meetingStartsAt[6]).not.toBeNull();
      expect(prepared.calendar.deadlines).toHaveLength(7);
      expect(prepared.proof).toEqual({ channel: "web", credentialId: session.id, digest: session.sessionKeyHash,
        workspaceId: preparer.workspaceId, userId: preparer.userId, audience: null });
      expect(prepared.contentHash).toBe(preview.contentHash);
      for (const invalid of [
        request({ ...submission, actor: { workspaceId } }),
        request({ ...submission, calendar: {} }),
        request({ ...submission, expectedScope: "0".repeat(64) }),
        request({ ...submission, mapping: { ...mapping, date: "No such column" } }),
        request({ ...submission, csvText: csvText.replace("Seventh", "Changed") }),
        request({ ...submission, csvText: "When,Description,Subject\n" + "2026-12-13,Notes,Title\n".repeat(101) }),
        request({ ...submission, csvText: "When,Description,Subject\n2026-12-13,Notes," + "名".repeat(44_000) }),
        request(submission, `${SESSION_ID_COOKIE}=${key}; ${SESSION_ID_COOKIE}=${key}`),
        request(submission, `${SESSION_ID_COOKIE}=${key}`, "https://other.example.test"),
        new Request(browserOrigin),
      ]) expect((await prepareMeetingCsvForService(invalid, access)).ok).toBe(false);
      const fullCsv = "When,Description,Subject\n" + "2026-12-13,Notes,Title\n".repeat(100);
      const full = await previewWorkspaceCsvForBrowser("meetings", session.id, { csvText: fullCsv, mapping }, true);
      const fullPreparation = await prepareMeetingCsvForService(request({ ...submission, csvText: fullCsv, expectedHash: full.contentHash }), access);
      expect(fullPreparation.ok && fullPreparation.meetingStartsAt).toHaveLength(100);
      expect(fullPreparation.ok && fullPreparation.rowBinding.rows.at(-1)?.rowNumber).toBe(101);
      await db.membership.create({ data: { workspaceId: foreignWorkspace, userId: preparer.userId, role: "ADMIN", status: "ACTIVE" } });
      await db.authSession.update({ where: { id: session.id }, data: { activeWorkspaceId: foreignWorkspace } });
      expect((await prepareMeetingCsvForService(request(submission), access)).ok).toBe(false);
      await db.authSession.update({ where: { id: session.id }, data: { activeWorkspaceId: home.id, providerType: "PASSWORD" } });
      expect((await prepareMeetingCsvForService(request(submission), access)).ok).toBe(true);
      await db.authSession.update({ where: { id: session.id }, data: { expiresAt: new Date(0) } });
      expect((await prepareMeetingCsvForService(request(submission), access)).ok).toBe(false);
      await db.authSession.update({ where: { id: session.id }, data: { expiresAt: new Date(Date.now() + 600_000), revokedAt: new Date() } });
      expect((await prepareMeetingCsvForService(request(submission), access)).ok).toBe(false);
      expect(await state()).toEqual(before);

      const originalReceipt = await importMeetingCsvRows(preparer, submission);
      expect(await readMeetingCsvProgress(preparer, operationKey)).toEqual(originalReceipt);
      expect(JSON.stringify(originalReceipt)).not.toContain(prepared.rowBinding.rows[0].digest);
      const job = await db.importJob.findFirstOrThrow({ where: { workspaceId: home.id, operationKey } });
      const written = await db.importItem.findFirstOrThrow({ where: { importJobId: job.id, externalType: "meeting", externalId: "2" } });
      const meeting = await db.meeting.findUniqueOrThrow({ where: { id: written.mappedObjectId! }, include: { note: true } });
      const firstProjection = JSON.parse(writer.rowWrites[0].bytes).at(-1);
      expect(firstProjection).toMatchObject({
        kind: "ready", title: meeting.title, startsAt: meeting.startsAt.toISOString(), endsAt: meeting.endsAt?.toISOString(),
        notes: meeting.note?.summary, confirmations: meeting.note?.confirmations, keyDecisions: meeting.note?.keyDecisions,
      });
      const calendar = await db.importItem.findFirstOrThrow({ where: { importJobId: job.id, externalType: "meeting_commitments", externalId: "calendar" } });
      expect(JSON.parse(job.summaryJson!).meetingStartsAt).toEqual(prepared.meetingStartsAt);
      expect(JSON.parse(calendar.normalizedPayload!)).toEqual(prepared.calendar);
    } finally {
      if (reader !== db) await reader.$disconnect();
    }
  }, 30_000);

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
    const job = await db.importJob.findFirstOrThrow({
      where: { workspaceId, operationKey: input.operationKey }, include: { items: { where: { externalType: "meeting" } } },
    });
    expect(job.status).toBe("RUNNING");
    expect(job.finishedAt).toBeNull();
    expect(job.items).toHaveLength(2);
    expect(job.items.every(item => item.payload === null)).toBe(true);
    for (const item of job.items) expect(JSON.parse(item.normalizedPayload ?? "null")).toEqual({
      memoryStage: "pending", sourceRevision: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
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
  it.each([
    { start: "UTC", retry: "Asia/Shanghai", label: "from-utc",
      dates: ["2026-03-18 10:00", "2026-12-01", "2026-03-18T10:00:00+08:00"],
      instants: ["2026-03-18T10:00:00.000Z", "2026-12-01T09:00:00.000Z", "2026-03-18T02:00:00.000Z"] },
    { start: "Asia/Shanghai", retry: "UTC", label: "from-shanghai",
      dates: ["2026-03-18 10:00", "2026-12-01", "2026-03-18T10:00:00+08:00"],
      instants: ["2026-03-18T02:00:00.000Z", "2026-12-01T01:00:00.000Z", "2026-03-18T02:00:00.000Z"] },
    { start: "America/New_York", retry: "UTC", label: "from-new-york",
      dates: ["2026-03-18 10:00", "2026-03-08 02:30", "2026-11-01 01:30", "2026-11-01T01:30:00-05:00"],
      instants: ["2026-03-18T14:00:00.000Z", "2026-03-08T07:30:00.000Z", "2026-11-01T05:30:00.000Z", "2026-11-01T06:30:00.000Z"] },
  ])("retains the first host's meeting instants when retrying from $start in $retry", async ({ start, retry, label, dates, instants }) => {
    const titles = dates.map((_, index) => `Synthetic ${label} ${index}`);
    const marker = `Retry dated row ${label}`;
    const csvText = meet(...dates.map((date, index) => `${titles[index]},${date},${index === 0 ? "Preserved date fixture" : marker}`));
    const { contentHash: expectedHash } = await inTimezone<Awaited<ReturnType<typeof previewMeetingCsvRows>>>(
      start, "preview", admin, { csvText },
    );
    const input = { csvText, expectedHash, operationKey: randomUUID() };
    // The first row commits; all other actual row transactions roll back.
    await db.$executeRawUnsafe(`ALTER TABLE \`MemoryEntry\` ADD CONSTRAINT \`csv_meeting_timezone_test\` CHECK (content <> '${marker}')`);
    let originalRef: string;
    try {
      const partial = await inTimezone<Awaited<ReturnType<typeof importMeetingCsvRows>>>(start, "import", admin, input);
      expect(partial).toMatchObject({ created: 1, failed: dates.length - 1 });
      const first = partial.rows[0];
      if (first.status !== "created") throw new Error("The original fixture row did not commit");
      originalRef = first.meetingRef;
      const job = await db.importJob.findFirstOrThrow({ where: { workspaceId, operationKey: input.operationKey } });
      expect(JSON.parse(job.summaryJson ?? "null")).toEqual({ meetingStartsAt: instants });
    } finally {
      await db.$executeRawUnsafe("ALTER TABLE `MemoryEntry` DROP CHECK `csv_meeting_timezone_test`");
    }
    const restored = await inTimezone<Awaited<ReturnType<typeof importMeetingCsvRows>>>(retry, "import", admin, input);
    expect(restored).toMatchObject({ created: dates.length, memoryPending: dates.length, failed: 0 });
    expect(restored.rows[0]).toMatchObject({ meetingRef: originalRef });
    const found = await db.meeting.findMany({ where: { workspaceId, title: { in: titles } }, orderBy: { title: "asc" } });
    expect(found.map(row => row.startsAt.toISOString())).toEqual(instants);
    expect(found.every(row => row.endsAt.getTime() - row.startsAt.getTime() === 3_600_000)).toBe(true);
  }, 45_000);

  it("binds deterministic facts to the imported revision and atomically resumes only the unfinished row", async () => {
    const notes = ["客户明确偏好异步确认。团队承诺整理方案。", "资料仍待收齐。合同审批有阻塞。", "会议纪要必须保持原版本。"];
    const input = await command(meet(...notes.map((note, index) => `Fact stage fixture ${index},${date},${note}`)));
    const receipt = await importMeetingCsvRows(admin, input);
    const refs = receipt.rows.map(row => row.status === "created" ? row.meetingRef : null);
    if (refs.some(ref => !ref)) throw new Error("Expected the fixture rows to be staged");
    const [first, second, changed] = refs as string[];
    const auditWhere = { workspaceId, actionType: "MEETING_CSV_FACTS_STAGED" };
    const eventWhere = { workspaceId, eventName: "meeting_csv_facts_staged" };
    const facts = (sourceId: string) => db.memoryFact.findMany({ where: { workspaceId, sourceId }, select: { id: true, title: true, content: true }, orderBy: { id: "asc" } });
    expect(await db.memoryFact.count({ where: { workspaceId, sourceId: { in: [first, second, changed] } } })).toBe(0);
    expect(await db.eventLog.count({ where: eventWhere })).toBe(0);

    const original = await db.meeting.findUniqueOrThrow({ where: { id: first }, include: { contacts: true, note: true } });
    const [summary] = extractMeetingFactDrafts({
      workspaceId, actorName: "Synthetic fact actor", actorUserId: admin.userId, actorType: "USER", meeting: original,
    });
    const seeded = await createMemoryFact(summary);
    await db.meetingNote.update({ where: { meetingId: changed }, data: { summary: "Edited after import" } });
    await expect(runMeetingCsvFactStage(other, input.operationKey)).rejects.toMatchObject({ code: "not_found" });
    await expect(runMeetingCsvFactStage(viewer, input.operationKey)).rejects.toMatchObject({ code: "forbidden" });

    const failedRow = await db.importItem.findFirstOrThrow({ where: { workspaceId, mappedObjectId: second } });
    // Fail the row's final event write, after its facts and audit insert.
    await db.$executeRawUnsafe(`ALTER TABLE \`EventLog\` ADD CONSTRAINT \`csv_meeting_facts_test\`
      CHECK (eventName <> 'meeting_csv_facts_staged' OR targetId <> '${failedRow.id}')`);
    try {
      const partial = await runMeetingCsvFactStage(admin, input.operationKey);
      expect(partial).toMatchObject({ memoryPending: 3, rows: [
        { status: "created", memoryStage: "facts_ready", facts: { created: expect.any(Number), duplicates: 1, conflicts: 0 } },
        { status: "created", memoryStage: "facts_failed" },
        { status: "created", memoryStage: "source_changed" },
      ] });
      expect((await facts(first)).filter(fact => fact.title === seeded.title && fact.content === seeded.content))
        .toEqual([{ id: seeded.id, title: seeded.title, content: seeded.content }]);
      expect(await facts(second)).toEqual([]);
      expect(await facts(changed)).toEqual([]);
      expect(await db.auditLog.count({ where: auditWhere })).toBe(1);
      expect(await db.eventLog.count({ where: eventWhere })).toBe(1);
      expect(await readMeetingCsvProgress(admin, input.operationKey)).toEqual(partial);
      expect(JSON.stringify(partial)).not.toContain(notes[0]);
      expect(JSON.stringify(partial)).not.toContain("sourceRevision");
    } finally {
      await db.$executeRawUnsafe("ALTER TABLE `EventLog` DROP CHECK `csv_meeting_facts_test`");
    }

    await db.membership.update({ where: { workspaceId_userId: { workspaceId, userId: admin.userId } }, data: { status: "INACTIVE" } });
    try {
      await expect(runMeetingCsvFactStage(admin, input.operationKey)).rejects.toMatchObject({ code: "forbidden" });
      expect(await facts(second)).toEqual([]);
      expect(await db.eventLog.count({ where: eventWhere })).toBe(1);
    } finally {
      await db.membership.update({ where: { workspaceId_userId: { workspaceId, userId: admin.userId } }, data: { status: "ACTIVE" } });
    }

    const originalFacts = await facts(first);
    const [one, two] = await Promise.all([runMeetingCsvFactStage(admin, input.operationKey), runMeetingCsvFactStage(admin, input.operationKey)]);
    expect(one).toEqual(two);
    expect(one).toMatchObject({ state: "in_progress", memoryPending: 3,
      rows: [{ memoryStage: "facts_ready" }, { memoryStage: "facts_ready" }, { memoryStage: "source_changed" }],
    });
    expect(await facts(first)).toEqual(originalFacts);
    expect((await facts(second)).length).toBeGreaterThan(0);
    expect(await facts(changed)).toEqual([]);
    expect(await db.auditLog.count({ where: auditWhere })).toBe(2);
    expect(await db.eventLog.count({ where: eventWhere })).toBe(2);
    const stageAudits = await db.auditLog.findMany({ where: auditWhere, select: { summary: true, payload: true } });
    for (const entry of stageAudits) {
      expect(entry.summary).toBe("Imported meeting facts staged");
      expect(Object.keys(JSON.parse(entry.payload ?? "{}")).sort()).toEqual(["conflicts", "created", "duplicates"]);
    }
    expect(await db.eventLog.count({ where: { workspaceId, eventName: "csv_import_completed" } })).toBe(0);
  }, 45_000);

  it("preserves fact text, Unicode titles and first-run scoring across recovery on another host and day", async () => {
    const sentence = `今天内确认${"一".repeat(12)}📆方案`;
    const title = `今天内确认${"一".repeat(12)}📆...`;
    const originalFact = { id: expect.any(String), title, content: sentence, freshnessScore: 70 };
    const marker = `${sentence}。延期的基础行。`;
    const start = "2026-01-08T06:00:00Z";
    const input = await command(meet(
      `Scoring committed,${start},${sentence}。`,
      `Scoring rolled back,${start},${sentence}。`,
      `Scoring delayed base row,${start},${marker}`,
    ));
    const auditWhere = { workspaceId, actionType: "MEETING_CSV_FACTS_STAGED" };
    const before = await db.auditLog.count({ where: auditWhere });
    const facts = (sourceId: string) => db.memoryFact.findMany({
      where: { workspaceId, sourceId, content: sentence },
      select: { id: true, title: true, content: true, freshnessScore: true },
    });

    await db.$executeRawUnsafe(`ALTER TABLE \`MemoryEntry\` ADD CONSTRAINT \`csv_meeting_scoring_base_test\`
      CHECK (content <> '${marker}')`);
    let first: string, second: string, committed: Awaited<ReturnType<typeof facts>>;
    try {
      const receipt = await importMeetingCsvRows(admin, input);
      expect(receipt).toMatchObject({ created: 2, failed: 1 });
      const [firstRow, secondRow] = receipt.rows;
      if (firstRow.status !== "created" || secondRow.status !== "created") throw new Error("Expected two committed rows");
      first = firstRow.meetingRef;
      second = secondRow.meetingRef;
      const failedRow = await db.importItem.findFirstOrThrow({ where: { workspaceId, mappedObjectId: second } });
      await db.$executeRawUnsafe(`ALTER TABLE \`EventLog\` ADD CONSTRAINT \`csv_meeting_scoring_facts_test\`
        CHECK (eventName <> 'meeting_csv_facts_staged' OR targetId <> '${failedRow.id}')`);
      try {
        const partial = await inTimezone<Awaited<ReturnType<typeof runMeetingCsvFactStage>>>(
          "UTC", "facts", admin, input, "2026-01-08T20:00:00Z",
        );
        expect(partial.rows).toMatchObject([{ memoryStage: "facts_ready" }, { memoryStage: "facts_failed" }, { status: "failed" }]);
        committed = await facts(first);
        expect(committed).toEqual([originalFact]);
        expect(await facts(second)).toEqual([]);
        expect(await db.auditLog.count({ where: auditWhere })).toBe(before + 1);
      } finally {
        await db.$executeRawUnsafe("ALTER TABLE `EventLog` DROP CHECK `csv_meeting_scoring_facts_test`");
      }
    } finally {
      await db.$executeRawUnsafe("ALTER TABLE `MemoryEntry` DROP CHECK `csv_meeting_scoring_base_test`");
    }

    await inTimezone("Asia/Shanghai", "import", admin, input);
    const restored = await inTimezone<Awaited<ReturnType<typeof runMeetingCsvFactStage>>>(
      "Asia/Shanghai", "facts", admin, input, "2026-01-10T09:00:00Z",
    );
    expect(restored.rows).toMatchObject([
      { meetingRef: first, memoryStage: "facts_ready" }, { meetingRef: second, memoryStage: "facts_ready" }, { memoryStage: "facts_ready" },
    ]);
    const third = restored.rows[2];
    if (third.status !== "created") throw new Error("Expected the delayed base row to commit");
    expect(await facts(first)).toEqual(committed);
    expect(await facts(second)).toEqual([originalFact]);
    expect(await facts(third.meetingRef)).toEqual([originalFact]);
    expect(await db.auditLog.count({ where: auditWhere })).toBe(before + 3);
    const legacyInput = { meetingRef: first, sentence };
    expect(await inTimezone("Asia/Shanghai", "ordinary-facts", admin, legacyInput, "2026-01-08T20:00:00Z")).toBe(85);
    expect(await inTimezone("UTC", "ordinary-facts", admin, legacyInput, "2026-01-10T09:00:00Z")).toBe(85);
  }, 45_000);

  it("uses one scoring snapshot when two workers start the same operation", async () => {
    const sentence = "今天内确认方案";
    const date = "2026-01-08T06:00:00Z";
    const input = await command(meet(`Concurrent scoring one,${date},${sentence}。`, `Concurrent scoring two,${date},${sentence}。`));
    await importMeetingCsvRows(admin, input);
    const [first, second] = await Promise.all([
      inTimezone<Awaited<ReturnType<typeof runMeetingCsvFactStage>>>("UTC", "facts", admin, input, "2026-01-08T20:00:00Z"),
      inTimezone<Awaited<ReturnType<typeof runMeetingCsvFactStage>>>("Asia/Shanghai", "facts", admin, input, "2026-01-08T20:00:00Z"),
    ]);
    expect(second).toEqual(first);
    const refs = first.rows.flatMap(row => row.status === "created" ? [row.meetingRef] : []);
    expect(refs).toHaveLength(2);
    expect(first.rows).toMatchObject([{ memoryStage: "facts_ready" }, { memoryStage: "facts_ready" }]);
    const facts = await db.memoryFact.findMany({ where: { workspaceId, sourceId: { in: refs }, content: sentence } });
    expect(facts).toHaveLength(2);
    expect([70, 85]).toContain(facts[0].freshnessScore);
    expect(facts[1].freshnessScore).toBe(facts[0].freshnessScore);
  }, 45_000);

  it("resumes authorized blocker derivation by original row and rolls back every effect before its receipt", async () => {
    const opportunity = await db.opportunity.create({ data: {
      workspaceId, title: "Blocker fixture opportunity", type: "CLIENT", stage: "NEW", ownerId: admin.userId,
    } });
    const duplicate = "预算需要审批";
    const firstRisk = "法务审批尚未完成";
    const secondRisk = `资源${"一".repeat(15)}📆冲突`;
    const secondTitle = `资源${"一".repeat(15)}📆...`;
    const input = await command(meet(
      `Blockers committed,${date},${duplicate}。${firstRisk}。,,,${opportunity.title}`,
      `Blockers rolled back,${date},${secondRisk}。,,,${opportunity.title}`,
      `Blockers source changed,${date},预算有风险。,,,${opportunity.title}`,
      `Blockers empty,${date},No relevant phrases.`,
    ));
    const initial = await importMeetingCsvRows(admin, input);
    const refs = initial.rows.flatMap(row => row.status === "created" ? [row.meetingRef] : []);
    expect(refs).toHaveLength(4);
    const [first, second, changed, empty] = refs;
    const baseWhere = { workspaceId, sourceId: { in: refs }, sourceType: "MEETING_NOTE" } as const;
    const auditWhere = { workspaceId, actionType: "MEETING_CSV_BLOCKERS_STAGED" };
    const eventWhere = { workspaceId, eventName: "meeting_csv_blockers_staged" };
    const blockers = () => db.blocker.findMany({
      where: baseWhere, orderBy: { blockerText: "asc" },
      select: { id: true, title: true, blockerText: true, blockerType: true, severity: true, relatedMeetingId: true, relatedOpportunityId: true },
    });
    const signals = () => db.deltaEvent.findMany({ where: { workspaceId, eventType: "blocker_created" }, orderBy: { id: "asc" } });
    const analytics = () => db.eventLog.findMany({
      where: { workspaceId, eventName: "delta_event_created" }, select: { targetId: true },
    });
    const companionFacts = () => db.memoryFact.findMany({
      where: { workspaceId, factType: "BLOCKER", objectType: "OPPORTUNITY", objectId: opportunity.id }, orderBy: { id: "asc" },
    });
    expect(await runMeetingCsvBlockerStage(admin, input.operationKey)).toEqual(initial);
    expect(await blockers()).toEqual([]);
    expect(await db.auditLog.count({ where: auditWhere })).toBe(0);

    await runMeetingCsvFactStage(admin, input.operationKey);
    const extracted = await db.memoryFact.findFirstOrThrow({
      where: { workspaceId, sourceType: "MEETING_NOTE", sourceId: second, factType: "RISK_SIGNAL" },
      select: { title: true, content: true },
    });
    expect(extracted).toEqual({ title: secondTitle, content: secondRisk });
    await db.meetingNote.update({ where: { meetingId: changed }, data: { summary: "Edited after the fact stage" } });
    const seeded = await createBlocker({
      workspaceId, actorUserId: admin.userId, actorType: "USER", actorName: "Synthetic actor", suppressEvolutionRefresh: true,
      title: duplicate, blockerType: "budget", blockerText: duplicate, severity: 80, sourceType: "MEETING_NOTE", sourceId: first,
      relatedMeetingId: first, relatedOpportunityId: opportunity.id,
    });
    const seedSignal = await db.deltaEvent.findFirstOrThrow({ where: { workspaceId, sourceId: seeded.id, eventType: "blocker_created" } });
    expect(await analytics()).toEqual([{ targetId: seedSignal.id }]);
    await expect(runMeetingCsvBlockerStage(other, input.operationKey)).rejects.toMatchObject({ code: "not_found" });
    await expect(runMeetingCsvBlockerStage(viewer, input.operationKey)).rejects.toMatchObject({ code: "forbidden" });
    await expect(runMeetingCsvBlockerStage(external, input.operationKey)).rejects.toMatchObject({ code: "not_found" });
    expect(await blockers()).toHaveLength(1);

    const job = await db.importJob.findFirstOrThrow({ where: { workspaceId, operationKey: input.operationKey } });
    const originalRows = () => db.importItem.findMany({
      where: { importJobId: job.id, workspaceId, externalType: "meeting" }, orderBy: { externalId: "asc" },
    });
    const base = await originalRows();
    // In this serial fixture, reject row three's receipt after its blocker, fact, delta, audit and event writes.
    await db.$executeRawUnsafe(`ALTER TABLE \`ImportItem\` ADD CONSTRAINT \`csv_meeting_blocker_receipt_test\`
      CHECK (externalType <> 'meeting_blockers' OR externalId <> '3' OR normalizedPayload NOT LIKE '%"ready"%')`);
    let priorBlockers: Awaited<ReturnType<typeof blockers>>, priorFacts: Awaited<ReturnType<typeof companionFacts>>,
      priorSignals: Awaited<ReturnType<typeof signals>>;
    try {
      const partial = await inTimezone<Awaited<ReturnType<typeof runMeetingCsvBlockerStage>>>(
        "UTC", "blockers", admin, input, "2026-01-08T20:00:00Z",
      );
      expect(partial.rows).toMatchObject([
        { blockers: { stage: "ready", created: 1, duplicates: 1 } }, { blockers: { stage: "failed" } },
        { blockers: { stage: "source_changed" } }, { blockers: { stage: "ready", created: 0, duplicates: 0 } },
      ]);
      expect(await readMeetingCsvProgress(admin, input.operationKey)).toEqual(partial);
      expect(JSON.stringify(partial)).not.toContain(firstRisk);
      priorBlockers = await blockers();
      priorFacts = await companionFacts();
      priorSignals = await signals();
      expect(priorBlockers).toHaveLength(2);
      expect(priorBlockers).toContainEqual(expect.objectContaining({ id: seeded.id, blockerText: duplicate }));
      expect(priorBlockers).toContainEqual(expect.objectContaining({ blockerText: firstRisk, relatedMeetingId: first }));
      expect(priorFacts).toHaveLength(2);
      expect(priorSignals).toHaveLength(2);
      expect(await db.auditLog.count({ where: auditWhere })).toBe(2);
      expect(await db.eventLog.count({ where: eventWhere })).toBe(2);
      expect(await analytics()).toEqual([{ targetId: seedSignal.id }]);
      expect(await originalRows()).toEqual(base);
    } finally {
      await db.$executeRawUnsafe("ALTER TABLE `ImportItem` DROP CHECK `csv_meeting_blocker_receipt_test`");
    }

    if (admin.channel !== "browser") throw new Error("Expected a browser session");
    await db.authSession.update({ where: { id: admin.sessionId }, data: { revokedAt: new Date() } });
    try {
      await expect(runMeetingCsvBlockerStage(admin, input.operationKey)).rejects.toMatchObject({ code: "forbidden" });
      expect(await blockers()).toEqual(priorBlockers);
      expect(await companionFacts()).toEqual(priorFacts);
      expect(await signals()).toEqual(priorSignals);
    } finally {
      await db.authSession.update({ where: { id: admin.sessionId }, data: { revokedAt: null } });
    }
    const renewed = await db.authSession.create({ data: {
      userId: admin.userId, providerType: "PASSWORD", sessionKeyHash: randomUUID(), activeWorkspaceId: workspaceId,
      expiresAt: new Date(Date.now() + 600_000),
    } });
    const resumedActor = { ...admin, channel: "browser", sessionId: renewed.id } as const;
    const [resumed, concurrent] = await Promise.all([
      inTimezone<Awaited<ReturnType<typeof runMeetingCsvBlockerStage>>>("Asia/Shanghai", "blockers", resumedActor, input, "2026-01-10T09:00:00Z"),
      inTimezone<Awaited<ReturnType<typeof runMeetingCsvBlockerStage>>>("UTC", "blockers", resumedActor, input, "2026-01-10T09:00:00Z"),
    ]);
    expect(concurrent).toEqual(resumed);
    expect(resumed.rows).toMatchObject([
      { blockers: { stage: "ready", created: 1, duplicates: 1 } }, { blockers: { stage: "ready", created: 1, duplicates: 0 } },
      { blockers: { stage: "source_changed" } }, { blockers: { stage: "ready", created: 0, duplicates: 0 } },
    ]);
    const finalBlockers = await blockers();
    expect(finalBlockers).toHaveLength(3);
    expect(finalBlockers.filter(row => row.relatedMeetingId === first)).toEqual(priorBlockers);
    const resumedBlocker = finalBlockers.find(row => row.relatedMeetingId === second);
    expect(resumedBlocker).toMatchObject({
      title: secondTitle, blockerText: secondRisk, relatedOpportunityId: opportunity.id, blockerType: "resource_conflict", severity: 84,
    });
    expect(finalBlockers.some(row => row.relatedMeetingId === changed || row.relatedMeetingId === empty)).toBe(false);
    const finalFacts = await companionFacts();
    expect(finalFacts).toEqual(expect.arrayContaining(priorFacts));
    expect(finalFacts).toHaveLength(3);
    expect(finalFacts.find(row => row.sourceId === resumedBlocker?.id)).toMatchObject({ title: secondTitle, content: secondRisk });
    expect(await signals()).toEqual(expect.arrayContaining(priorSignals));
    expect(await signals()).toHaveLength(3);
    const audits = await db.auditLog.findMany({ where: auditWhere, select: { payload: true } });
    expect(audits).toHaveLength(3);
    expect(audits.map(entry => JSON.parse(entry.payload ?? "{}"))).toEqual(expect.arrayContaining([
      { created: 1, duplicates: 0 }, { created: 1, duplicates: 1 }, { created: 0, duplicates: 0 },
    ]));
    expect(await db.eventLog.count({ where: eventWhere })).toBe(3);
    expect(await analytics()).toEqual([{ targetId: seedSignal.id }]);
    expect(await originalRows()).toEqual(base);
    expect(await runMeetingCsvBlockerStage(resumedActor, input.operationKey)).toEqual(resumed);
    expect(await blockers()).toEqual(finalBlockers);
  }, 60_000);

  it("retains the imported absolute commitment deadline, author and original owner through failed writes and recovery", async () => {
    const [handoffOpportunity, inactiveOpportunity] = await Promise.all([
      db.opportunity.create({ data: { workspaceId, title: "Commitment handoff fixture", type: "CLIENT", stage: "NEW", ownerId: viewer.userId } }),
      db.opportunity.create({ data: { workspaceId, title: "Inactive owner fixture", type: "CLIENT", stage: "NEW", ownerId: operator.userId } }),
    ]);
    const date = "2026-01-08 06:00";
    const duplicate = "同步附件";
    const action = `今天内确认${"一".repeat(12)}📆方案`;
    const title = `今天内确认${"一".repeat(12)}📆...`;
    const placeholder = "导入后请在会议页确认会后动作";
    const input = await command(meet(
      `Commitment accepted,${date},今天内确认方案。${duplicate}。,,,${handoffOpportunity.title}`,
      `Commitment rolled back,${date},${action}。,,,${handoffOpportunity.title}`,
      `Meeting owner changed,${date},确认新计划。,,,${handoffOpportunity.title}`,
      `Original owner inactive,${date},确认后续。,,,${inactiveOpportunity.title}`,
      `Commitment source edited,${date},确认交付。,,,${handoffOpportunity.title}`,
      `System placeholder,${date},Meeting recorded.`,
      `Authored identical text,${date},Meeting recorded.,,,,${placeholder}。`,
    ));
    const imported = await inTimezone<Awaited<ReturnType<typeof importMeetingCsvRows>>>("UTC", "import", admin, input);
    expect(imported).toMatchObject({ created: 7, failed: 0 });
    const refs = imported.rows.flatMap(row => row.status === "created" ? [row.meetingRef] : []);
    const [first, second, reassigned, disabled, edited, synthetic, authored] = refs;
    const commitments = () => db.commitment.findMany({
      where: { workspaceId, sourceType: "MEETING_NOTE", sourceId: { in: refs } }, orderBy: { id: "asc" },
      select: { id: true, sourceId: true, ownerUserId: true, title: true, commitmentText: true, dueDate: true, status: true, overdueFlag: true },
    });
    expect(await commitments()).toEqual([]);
    expect((await db.meeting.findUniqueOrThrow({ where: { id: first } })).startsAt.toISOString()).toBe("2026-01-08T06:00:00.000Z");
    await runMeetingCsvFactStage(admin, input.operationKey);
    // The legacy commitment extractor trusts the persisted meeting owner, not a later opportunity reassignment.
    await db.opportunity.update({ where: { id: handoffOpportunity.id }, data: { ownerId: other.userId } });
    await db.meeting.update({ where: { id: reassigned }, data: { ownerId: other.userId } });
    await db.meetingNote.update({ where: { meetingId: edited }, data: { summary: "Replaced after the original import" } });
    const seeded = await createCommitment({
      workspaceId, actorUserId: admin.userId, actorType: "USER", actorName: "Synthetic actor", suppressEvolutionRefresh: true,
      title: duplicate, commitmentText: duplicate, sourceType: "MEETING_NOTE", sourceId: first,
      relatedMeetingId: first, ownerUserId: viewer.userId,
    });
    await expect(runMeetingCsvCommitmentStage(other, input.operationKey)).rejects.toMatchObject({ code: "not_found" });
    await expect(runMeetingCsvCommitmentStage(viewer, input.operationKey)).rejects.toMatchObject({ code: "forbidden" });
    await expect(runMeetingCsvCommitmentStage(external, input.operationKey)).rejects.toMatchObject({ code: "not_found" });
    expect(await commitments()).toHaveLength(1);
    const auditWhere = { workspaceId, actionType: "MEETING_CSV_COMMITMENTS_STAGED" };
    const eventWhere = { workspaceId, eventName: "meeting_csv_commitments_staged" };
    const deltasWhere = { workspaceId, objectType: "Commitment" };
    const deltas = () => db.deltaEvent.findMany({ where: deltasWhere, orderBy: { id: "asc" } });
    const job = await db.importJob.findFirstOrThrow({ where: { workspaceId, operationKey: input.operationKey } });
    const baseRows = () => db.importItem.findMany({
      where: { importJobId: job.id, workspaceId, externalType: "meeting" }, orderBy: { externalId: "asc" },
    });
    const original = await baseRows();
    const disabledMember = { workspaceId_userId: { workspaceId, userId: operator.userId } };
    await db.$executeRawUnsafe(`ALTER TABLE \`ImportItem\` ADD CONSTRAINT \`csv_meeting_commitment_receipt_test\`
      CHECK (externalType <> 'meeting_commitments' OR externalId <> '3' OR normalizedPayload NOT LIKE '%"ready"%')`);
    let prior: Awaited<ReturnType<typeof commitments>>, priorDeltas: Awaited<ReturnType<typeof deltas>>;
    try {
      await db.membership.update({ where: disabledMember, data: { status: "INACTIVE" } });
      const partial = await inTimezone<Awaited<ReturnType<typeof runMeetingCsvCommitmentStage>>>(
        "Asia/Shanghai", "commitments", admin, input, "2026-01-08T17:00:00Z",
      );
      expect(partial.rows).toMatchObject([
        { commitments: { stage: "ready", created: 1, duplicates: 1 } },
        { commitments: { stage: "failed" } },
        { commitments: { stage: "owner_changed", nextAction: "review_meeting_owner" } },
        { commitments: { stage: "owner_changed", nextAction: "review_meeting_owner" } },
        { commitments: { stage: "source_changed" } },
        { commitments: { stage: "ready", created: 0, duplicates: 0 } },
        { commitments: { stage: "ready", created: 1, duplicates: 0 } },
      ]);
      expect(await readMeetingCsvProgress(admin, input.operationKey)).toEqual(partial);
      expect(JSON.stringify(partial)).not.toContain(action);
      expect(JSON.stringify(partial)).not.toContain(viewer.userId);
      prior = await commitments();
      priorDeltas = await deltas();
      expect(prior).toHaveLength(3);
      expect(prior).toContainEqual(expect.objectContaining({ id: seeded.id, ownerUserId: viewer.userId }));
      expect(prior).toContainEqual(expect.objectContaining({ sourceId: authored, commitmentText: placeholder, ownerUserId: null, dueDate: null }));
      expect(prior).toContainEqual(expect.objectContaining({
        sourceId: first, commitmentText: "今天内确认方案", ownerUserId: viewer.userId,
        dueDate: new Date("2026-01-08T23:59:59.999Z"), status: "OPEN", overdueFlag: false,
      }));
      expect(priorDeltas).toHaveLength(3);
      expect(await db.auditLog.count({ where: auditWhere })).toBe(3);
      expect(await db.eventLog.count({ where: eventWhere })).toBe(3);
    } finally {
      await db.membership.update({ where: disabledMember, data: { status: "ACTIVE" } });
      await db.$executeRawUnsafe("ALTER TABLE `ImportItem` DROP CHECK `csv_meeting_commitment_receipt_test`");
    }

    if (admin.channel !== "browser") throw new Error("Expected a browser session");
    await db.authSession.update({ where: { id: admin.sessionId }, data: { revokedAt: new Date() } });
    try {
      await expect(runMeetingCsvCommitmentStage(admin, input.operationKey)).rejects.toMatchObject({ code: "forbidden" });
      expect(await commitments()).toEqual(prior);
      expect(await deltas()).toEqual(priorDeltas);
    } finally {
      await db.authSession.update({ where: { id: admin.sessionId }, data: { revokedAt: null } });
    }
    const [resumed, concurrent] = await Promise.all([
      inTimezone<Awaited<ReturnType<typeof runMeetingCsvCommitmentStage>>>("UTC", "commitments", admin, input, "2026-01-10T09:00:00Z"),
      inTimezone<Awaited<ReturnType<typeof runMeetingCsvCommitmentStage>>>("America/New_York", "commitments", admin, input, "2026-01-10T09:00:00Z"),
    ]);
    expect(concurrent).toEqual(resumed);
    expect(resumed.rows[1]).toMatchObject({ meetingRef: second, commitments: { stage: "ready", created: 1, duplicates: 0 } });
    const final = await commitments();
    expect(final).toHaveLength(4);
    expect(final).toEqual(expect.arrayContaining(prior));
    expect(final.find(row => row.sourceId === second)).toMatchObject({
      title, commitmentText: action, ownerUserId: viewer.userId,
      dueDate: new Date("2026-01-08T23:59:59.999Z"), status: "OPEN", overdueFlag: false,
    });
    expect(final.some(row => [reassigned, disabled, edited, synthetic].includes(row.sourceId))).toBe(false);
    expect(await deltas()).toEqual(expect.arrayContaining(priorDeltas));
    expect(await deltas()).toHaveLength(4);
    expect(await db.auditLog.count({ where: auditWhere })).toBe(4);
    expect(await db.eventLog.count({ where: eventWhere })).toBe(4);
    expect(await baseRows()).toEqual(original);
    expect(await runMeetingCsvCommitmentStage(admin, input.operationKey)).toEqual(resumed);
    expect(await commitments()).toEqual(final);
  }, 60_000);

  it("returns closed review actions when legacy rows lack owner, date or confirmation evidence", async () => {
    const opportunity = await db.opportunity.create({ data: {
      workspaceId, title: "Unproven historical owner fixture", type: "CLIENT", stage: "NEW", ownerId: viewer.userId,
    } });
    const input = await command(meet(
      `Old linked,${date},资料纪要。,,,${opportunity.title},同步方案。`,
      `Old linked with no commitment,${date},市场情况。,,,${opportunity.title},会议结束。`,
      `Old linked with only a previous commitment,${date},市场情况。,,,${opportunity.title},同步方案。`,
      `Old deadline,${date},资料纪要。,,,,今天内确认方案。`,
      `Old unassigned,${date},资料纪要。,,,,同步方案。`,
      `Old confirmation,${date},资料纪要。`,
    ));
    const imported = await importMeetingCsvRows(admin, input);
    await runMeetingCsvFactStage(admin, input.operationKey);
    const refs = imported.rows.flatMap(row => row.status === "created" ? [row.meetingRef] : []);
    expect(refs).toHaveLength(6);
    const distinct = await Promise.all(refs.slice(0, 3).map(id => db.meeting.findUniqueOrThrow({
      where: { id }, include: { contacts: true, note: true },
    })));
    expect(distinct.map(meeting => extractMeetingCommitmentDrafts({ workspaceId, actorName: "Synthetic actor", meeting }).length))
      .toEqual([1, 0, 1]);
    const existing = await createCommitment({
      workspaceId, actorUserId: admin.userId, actorType: "USER", actorName: "Synthetic actor", suppressEvolutionRefresh: true,
      title: "同步方案", commitmentText: "同步方案", sourceType: "MEETING_NOTE", sourceId: refs[2],
      relatedMeetingId: refs[2], ownerUserId: viewer.userId,
    });
    const auditWhere = { workspaceId, actionType: "MEETING_CSV_COMMITMENTS_STAGED" };
    const auditsBefore = await db.auditLog.count({ where: auditWhere });
    const job = await db.importJob.findFirstOrThrow({ where: { workspaceId, operationKey: input.operationKey } });
    // The preceding revision had no ownership, calendar or authored-confirmation records.
    const cleared = await db.importItem.deleteMany({ where: { importJobId: job.id, externalType: "meeting_commitments" } });
    expect(cleared.count).toBe(7);
    await expect(runMeetingCsvCommitmentStage(other, input.operationKey)).rejects.toMatchObject({ code: "not_found" });
    const result = await runMeetingCsvCommitmentStage(admin, input.operationKey);
    expect(result.rows).toMatchObject([
      { commitments: { stage: "owner_unproven", nextAction: "review_meeting_owner" } },
      { commitments: { stage: "ready", created: 0, duplicates: 0 } },
      { commitments: { stage: "ready", created: 0, duplicates: 1 } },
      { commitments: { stage: "calendar_unproven", nextAction: "review_meeting_deadlines" } },
      { commitments: { stage: "ready", created: 1, duplicates: 0 } },
      { commitments: { stage: "confirmation_source_unproven", nextAction: "review_meeting_confirmations" } },
    ]);
    const created = await db.commitment.findMany({
      where: { workspaceId, sourceType: "MEETING_NOTE", sourceId: { in: refs } },
      select: { id: true, sourceId: true, ownerUserId: true, dueDate: true, commitmentText: true },
    });
    expect(created).toHaveLength(2);
    expect(created).toEqual(expect.arrayContaining([
      { id: existing.id, sourceId: refs[2], ownerUserId: viewer.userId, dueDate: null, commitmentText: "同步方案" },
      { id: expect.any(String), sourceId: refs[4], ownerUserId: null, dueDate: null, commitmentText: "同步方案" },
    ]));
    expect(await db.auditLog.count({ where: auditWhere })).toBe(auditsBefore + 3);
    expect(await runMeetingCsvCommitmentStage(admin, input.operationKey)).toEqual(result);
    expect(await db.auditLog.count({ where: auditWhere })).toBe(auditsBefore + 3);
  }, 30_000);

  it("keeps the original DST calendar even for a base row first written during recovery", async () => {
    const localDate = "2026-03-08 01:30";
    const reminder = "两天内确认方案";
    const delayed = `${reminder}。延迟的基础行。`;
    const input = await command(meet(`Local calendar,${localDate},${reminder}。`, `Delayed calendar,${localDate},${delayed}`));
    await db.$executeRawUnsafe(`ALTER TABLE \`MemoryEntry\` ADD CONSTRAINT \`csv_meeting_commitment_calendar_test\`
      CHECK (content <> '${delayed}')`);
    let first: string;
    try {
      const partial = await inTimezone<Awaited<ReturnType<typeof importMeetingCsvRows>>>("America/New_York", "import", admin, input);
      expect(partial).toMatchObject({ created: 1, failed: 1 });
      const row = partial.rows[0];
      if (row.status !== "created") throw new Error("Expected the first fixture meeting to commit");
      first = row.meetingRef;
    } finally {
      await db.$executeRawUnsafe("ALTER TABLE `MemoryEntry` DROP CHECK `csv_meeting_commitment_calendar_test`");
    }
    await inTimezone("UTC", "import", admin, input);
    await runMeetingCsvFactStage(admin, input.operationKey);
    const result = await inTimezone<Awaited<ReturnType<typeof runMeetingCsvCommitmentStage>>>(
      "UTC", "commitments", admin, input, "2026-03-11T00:30:00Z",
    );
    expect(result.rows).toMatchObject([
      { meetingRef: first, commitments: { stage: "ready", created: 1 } },
      { commitments: { stage: "ready", created: 1 } },
    ]);
    const refs = result.rows.flatMap(row => row.status === "created" ? [row.meetingRef] : []);
    const commitments = await db.commitment.findMany({
      where: { workspaceId, sourceType: "MEETING_NOTE", sourceId: { in: refs } },
      select: { commitmentText: true, dueDate: true, status: true, relatedMeeting: { select: { startsAt: true } } },
    });
    expect(commitments).toHaveLength(2);
    for (const commitment of commitments) {
      expect(commitment).toEqual({
        commitmentText: reminder, dueDate: new Date("2026-03-11T03:59:59.999Z"), status: "OPEN",
        relatedMeeting: { startsAt: new Date("2026-03-08T06:30:00.000Z") },
      });
    }
  }, 45_000);

  it("writes only missing timeline slots, preserving earlier human decisions and original operation recovery", async () => {
    const company = await db.company.create({ data: { workspaceId, name: `${"一".repeat(181)}📆${"一".repeat(9)}` } });
    const opportunity = await db.opportunity.create({ data: {
      workspaceId, companyId: company.id, title: "Timeline fixture opportunity", ownerId: viewer.userId, type: "CLIENT", stage: "NEW",
    } });
    const participants = await Promise.all(["timeline-first", "timeline-second"].map(name => db.contact.create({
      data: { workspaceId, name, email: email(name) },
    })));
    const [primary, secondary] = [...participants].sort((left, right) => left.id.localeCompare(right.id));
    const summary = "参会人员提供了合成摘要📆。";
    const links = `"${participants.map(contact => contact.email).join(",")}",,${opportunity.title}`;
    const input = await command(meet(
      `Timeline committed,${date},${summary},${links}`,
      `Timeline rolled back,${date},Decision recorded.,${links}`,
      `Historical meeting only,${date},Historical recap.,,,,会议结束`,
      `Timeline edited,${date},Edited fixture.`,
      `Timeline awaiting an owner review,${date},Needs review.,${links},同步方案`,
      `Prior website contact,${date},Legacy active contact slot.,${links}`,
      `Conflicting prior website contacts,${date},Legacy conflicting contact slots.,${links}`,
    ));
    const imported = await importMeetingCsvRows(admin, input);
    const refs = imported.rows.flatMap(row => row.status === "created" ? [row.meetingRef] : []);
    expect(refs).toHaveLength(7);
    const [first, second, historical, edited, awaiting, legacyActive, ambiguous] = refs;
    const timelineWhere = { workspaceId, meetingId: { in: refs }, source: meetingTimelineSource };
    const timeline = () => db.memoryEntry.findMany({ where: timelineWhere, orderBy: { id: "asc" } });
    const facts = await runMeetingCsvFactStage(admin, input.operationKey);
    expect(await runMeetingCsvTimelineStage(admin, input.operationKey)).toEqual(facts);
    expect(await timeline()).toEqual([]);

    const job = await db.importJob.findFirstOrThrow({ where: { workspaceId, operationKey: input.operationKey } });
    // Earlier imports have only the base item, and no per-row commitment ownership or authored-input record.
    await db.importItem.deleteMany({
      where: { importJobId: job.id, externalType: "meeting_commitments", externalId: { in: ["4", "6"] } },
    });
    await runMeetingCsvCommitmentStage(admin, input.operationKey);
    await runMeetingCsvBlockerStage(admin, input.operationKey);
    await db.meetingNote.update({ where: { meetingId: edited }, data: { summary: "Revised after preparation" } });
    const softDeleted = new Date("2026-11-01T12:00:00.000Z");
    const context = { workspaceId, meetingId: first, companyId: company.id, opportunityId: opportunity.id, source: meetingTimelineSource };
    const [corrected, deleted] = await Promise.all([
      db.memoryEntry.create({ data: {
        ...context, entityType: "COMPANY", memoryType: "SUMMARY", title: "Previous company timeline", content: "Human correction",
        correctedAt: softDeleted,
      } }),
      db.memoryEntry.create({ data: {
        ...context, contactId: secondary.id, entityType: "CONTACT", memoryType: "RELATIONSHIP",
        title: "Previous contact timeline", content: "Removed by a workspace member", deletedAt: softDeleted,
      } }),
    ]);
    const oldContact = { ...context, entityType: "CONTACT", memoryType: "RELATIONSHIP",
      title: "Prior website contact timeline", content: "Original website projection" } as const;
    const [activeContact, ...ambiguousContacts] = await Promise.all([
      db.memoryEntry.create({ data: { ...oldContact, meetingId: legacyActive, contactId: secondary.id } }),
      db.memoryEntry.create({ data: { ...oldContact, meetingId: ambiguous, contactId: primary.id } }),
      db.memoryEntry.create({ data: { ...oldContact, meetingId: ambiguous, contactId: secondary.id } }),
    ]);
    await expect(runMeetingCsvTimelineStage(other, input.operationKey)).rejects.toMatchObject({ code: "not_found" });
    await expect(runMeetingCsvTimelineStage(viewer, input.operationKey)).rejects.toMatchObject({ code: "forbidden" });
    await expect(runMeetingCsvTimelineStage(external, input.operationKey)).rejects.toMatchObject({ code: "not_found" });

    const untouched = () => Promise.all([
      db.actionItem.findMany({ where: { workspaceId, meetingId: { in: refs } }, orderBy: { id: "asc" } }),
      db.approvalTask.count({ where: { workspaceId } }), db.executionReceipt.count({ where: { workspaceId } }),
      db.meeting.findMany({ where: { workspaceId, id: { in: refs } }, select: { postMeetingSummary: true, updatedAt: true }, orderBy: { id: "asc" } }),
      db.contact.findMany({ where: { workspaceId, id: { in: participants.map(contact => contact.id) } }, orderBy: { id: "asc" } }),
      db.company.findUniqueOrThrow({ where: { id: company.id } }), db.opportunity.findUniqueOrThrow({ where: { id: opportunity.id } }),
    ]);
    const priorObjects = await untouched();
    const auditWhere = { workspaceId, actionType: "MEETING_CSV_TIMELINE_STAGED" };
    const eventWhere = { workspaceId, eventName: "meeting_csv_timeline_staged" };
    const item = await db.importItem.findFirstOrThrow({ where: { workspaceId, mappedObjectId: second, externalType: "meeting" } });
    // Fail the last business event after the new memory slots and audit have been written in the row transaction.
    await db.$executeRawUnsafe(`ALTER TABLE \`EventLog\` ADD CONSTRAINT \`csv_meeting_timeline_event_test\`
      CHECK (eventName <> 'meeting_csv_timeline_staged' OR targetId <> '${item.id}')`);
    let prior: Awaited<ReturnType<typeof timeline>>;
    try {
      const partial = await runMeetingCsvTimelineStage(admin, input.operationKey);
      expect(partial.rows).toMatchObject([
        { timeline: { stage: "ready", created: 2, preserved: 2 } }, { timeline: { stage: "failed" } },
        { timeline: { stage: "ready", created: 1, preserved: 0 } }, { timeline: { stage: "source_changed" } },
        { commitments: { stage: "owner_unproven" } },
        { timeline: { stage: "ready", created: 3, preserved: 1 } },
        { timeline: { stage: "contact_unproven", nextAction: "review_meeting_contact" } },
      ]);
      expect(partial.rows[4]).not.toHaveProperty("timeline");
      expect(await readMeetingCsvProgress(admin, input.operationKey)).toEqual(partial);
      expect(JSON.stringify(partial)).not.toContain(summary);
      prior = await timeline();
      expect(prior).toHaveLength(11);
      expect(prior).toEqual(expect.arrayContaining([corrected, deleted, activeContact, ...ambiguousContacts]));
      expect(prior.some(entry => entry.meetingId === second)).toBe(false);
      expect(await db.auditLog.count({ where: auditWhere })).toBe(3);
      expect(await db.eventLog.count({ where: eventWhere })).toBe(3);
    } finally {
      await db.$executeRawUnsafe("ALTER TABLE `EventLog` DROP CHECK `csv_meeting_timeline_event_test`");
    }

    const adminMember = { workspaceId_userId: { workspaceId, userId: admin.userId } };
    await db.membership.update({ where: adminMember, data: { status: "INACTIVE" } });
    try {
      await expect(runMeetingCsvTimelineStage(admin, input.operationKey)).rejects.toMatchObject({ code: "forbidden" });
      expect(await timeline()).toEqual(prior);
    } finally {
      await db.membership.update({ where: adminMember, data: { status: "ACTIVE" } });
    }

    const [resumed, concurrent] = await Promise.all([
      inTimezone<Awaited<ReturnType<typeof runMeetingCsvTimelineStage>>>("UTC", "timeline", admin, input, "2026-01-08T20:00:00Z"),
      inTimezone<Awaited<ReturnType<typeof runMeetingCsvTimelineStage>>>("Asia/Shanghai", "timeline", admin, input, "2026-01-10T09:00:00Z"),
    ]);
    expect(concurrent).toEqual(resumed);
    expect(resumed.rows[1]).toMatchObject({ timeline: { stage: "ready", created: 4, preserved: 0 } });
    const final = await timeline();
    expect(final).toHaveLength(15);
    expect(final).toEqual(expect.arrayContaining(prior));
    expect(final.filter(entry => entry.meetingId === first && entry.id !== corrected.id && entry.id !== deleted.id)
      .every(entry => entry.content === summary)).toBe(true);
    const recovered = final.filter(entry => entry.meetingId === second);
    expect(recovered).toEqual(expect.arrayContaining([
      expect.objectContaining({ entityType: "MEETING", memoryType: "SUMMARY", contactId: null }),
      expect.objectContaining({ entityType: "CONTACT", memoryType: "RELATIONSHIP", contactId: primary.id }),
      expect.objectContaining({ entityType: "COMPANY", memoryType: "SUMMARY", companyId: company.id }),
      expect.objectContaining({ entityType: "OPPORTUNITY", memoryType: "NEXT_STEP", opportunityId: opportunity.id }),
    ]));
    const companySlot = recovered.find(entry => entry.entityType === "COMPANY");
    expect(companySlot?.title).toBe(`${"一".repeat(181)}📆一 会议记忆已更新`);
    expect(final.some(entry => [edited, awaiting].includes(entry.meetingId ?? ""))).toBe(false);
    expect(final.filter(entry => entry.meetingId === first && entry.entityType === "CONTACT")).toEqual([deleted]);
    expect(final.filter(entry => entry.meetingId === legacyActive && entry.entityType === "CONTACT")).toEqual([activeContact]);
    expect(final.filter(entry => entry.meetingId === ambiguous)).toEqual(expect.arrayContaining(ambiguousContacts));
    expect(final.filter(entry => entry.meetingId === ambiguous)).toHaveLength(2);
    expect(final.filter(entry => entry.meetingId === historical)).toMatchObject([{ entityType: "MEETING", content: "Historical recap." }]);
    expect(await db.memoryEntry.count({ where: { workspaceId, meetingId: { in: refs }, source: "CSV 导入" } })).toBe(7);
    expect(await db.auditLog.count({ where: auditWhere })).toBe(4);
    expect(await db.eventLog.count({ where: eventWhere })).toBe(4);
    expect(await untouched()).toEqual(priorObjects);
    expect(await runMeetingCsvTimelineStage(admin, input.operationKey)).toEqual(resumed);
    expect(await timeline()).toEqual(final);
  }, 60_000);

  it("registers only deterministic suggestions and recovers a rolled-back row under the original operation", async () => {
    const opportunity = await db.opportunity.create({ data: {
      workspaceId, title: "Suggestion fixture", ownerId: other.userId, type: "CLIENT", stage: "NEW", riskLevel: "HIGH",
    } });
    const changedOpportunity = await db.opportunity.create({ data: {
      workspaceId, title: "Suggestion context change", ownerId: other.userId, type: "CLIENT", stage: "NEW",
    } });
    const authored = `方案${"一".repeat(24)}📆进度`;
    const input = await command(meet(
      `Edited and withdrawn action,${date},市场情况,,,,${authored}`,
      `Retryable action registration,${date},市场情况,,,${opportunity.title}`,
      `Current context changed,${date},市场情况,,,${changedOpportunity.title}`,
      `Deleted source action,${date},市场情况,,,,同步方案`,
      `Earlier import with action,${date},市场情况,,,,确认状态`,
      `Earlier import with unproven provenance,${date},市场情况`,
      `Source revision changed,${date},市场情况`,
      `Historical unproven opportunity context,${date},市场情况,,,${opportunity.title}`,
    ));
    const imported = await importMeetingCsvRows(admin, input);
    const refs = imported.rows.flatMap(row => row.status === "created" ? [row.meetingRef] : []);
    expect(refs).toHaveLength(8);
    const [edited, failed, changed, deleted, oldWithAction, unproven, revised, legacyContext] = refs;
    const where = { workspaceId, meetingId: { in: refs } };
    const actions = () => db.actionItem.findMany({
      where, orderBy: { id: "asc" }, include: { approvalTask: true, executionReceipt: true },
    });
    expect(await runMeetingCsvDeterministicSuggestionStage(admin, input.operationKey)).toEqual(imported);
    await prepareSuggestionStage(input.operationKey);

    await db.actionItem.updateMany({ where: { workspaceId, meetingId: edited }, data: {
      title: "Human correction 📆", description: "Review cancelled this suggestion", status: "WITHDRAWN", executionStatus: "withdrawn",
    } });
    await db.actionItem.updateMany({ where: { workspaceId, meetingId: oldWithAction }, data: {
      title: "Previously archived summary", actionType: "SEND_MEETING_SUMMARY", sourceType: "USER_EDIT",
      status: "EXECUTED", executionStatus: "executed",
    } });
    await db.actionItem.deleteMany({ where: { workspaceId, meetingId: deleted } });
    await db.opportunity.update({ where: { id: changedOpportunity.id }, data: { type: "PARTNERSHIP" } });
    await db.meetingNote.update({ where: { meetingId: revised }, data: { summary: "Edited after fact staging" } });
    const job = await db.importJob.findFirstOrThrow({ where: { workspaceId, operationKey: input.operationKey } });
    await db.importItem.deleteMany({
      where: { importJobId: job.id, externalId: { in: ["6", "7", "9"] }, externalType: "meeting_suggestions" },
    });
    await db.importItem.deleteMany({
      where: { importJobId: job.id, externalId: "7", externalType: "meeting_commitments" },
    });
    await runMeetingCsvCommitmentStage(admin, input.operationKey);

    await expect(runMeetingCsvDeterministicSuggestionStage(other, input.operationKey)).rejects.toMatchObject({ code: "not_found" });
    await expect(runMeetingCsvDeterministicSuggestionStage(viewer, input.operationKey)).rejects.toMatchObject({ code: "forbidden" });
    await expect(runMeetingCsvDeterministicSuggestionStage(external, input.operationKey)).rejects.toMatchObject({ code: "not_found" });
    const original = await actions();
    const otherWrites = () => Promise.all([
      db.notification.count({ where: { workspaceId } }), db.approvalTask.count({ where: { workspaceId } }),
      db.executionReceipt.count({ where: { workspaceId } }), db.memoryEntry.count({ where }),
    ]);
    const priorOtherWrites = await otherWrites();
    const eventWhere = { workspaceId, eventName: "meeting_csv_suggestions_registered" };
    const auditWhere = { workspaceId, actionType: "MEETING_CSV_SUGGESTIONS_REGISTERED" };
    const item = await db.importItem.findFirstOrThrow({ where: { workspaceId, mappedObjectId: failed, externalType: "meeting" } });
    await db.$executeRawUnsafe(`ALTER TABLE \`EventLog\` ADD CONSTRAINT \`csv_meeting_suggestion_event_test\`
      CHECK (eventName <> 'meeting_csv_suggestions_registered' OR targetId <> '${item.id}')`);
    try {
      const partial = await runMeetingCsvDeterministicSuggestionStage(admin, input.operationKey);
      expect(partial.rows).toMatchObject([
        { suggestions: { stage: "ready", mode: "deterministic", created: 0, preservedExisting: true } },
        { suggestions: { stage: "failed" } },
        { suggestions: { stage: "context_changed", nextAction: "review_meeting_suggestions" } },
        { suggestions: { stage: "original_actions_missing", nextAction: "review_meeting_suggestions" } },
        { suggestions: { stage: "ready", mode: "deterministic", created: 0, preservedExisting: true } },
        { commitments: { stage: "confirmation_source_unproven", nextAction: "review_meeting_confirmations" } },
        { suggestions: { stage: "source_changed" } },
        { suggestions: { stage: "context_unproven", nextAction: "review_meeting_suggestions" } },
      ]);
      expect(partial.rows[5]).not.toHaveProperty("suggestions");
      expect(await readMeetingCsvProgress(admin, input.operationKey)).toEqual(partial);
      expect(await actions()).toEqual(original);
      expect(await db.auditLog.count({ where: auditWhere })).toBe(2);
      expect(await db.eventLog.count({ where: eventWhere })).toBe(2);
    } finally {
      await db.$executeRawUnsafe("ALTER TABLE `EventLog` DROP CHECK `csv_meeting_suggestion_event_test`");
    }

    const session = { id: admin.sessionId };
    await db.authSession.update({ where: session, data: { revokedAt: new Date() } });
    try {
      await expect(runMeetingCsvDeterministicSuggestionStage(admin, input.operationKey)).rejects.toMatchObject({ code: "forbidden" });
      expect(await actions()).toEqual(original);
    } finally {
      await db.authSession.update({ where: session, data: { revokedAt: null } });
    }

    const [recovered, concurrent] = await Promise.all(Array.from({ length: 2 }, () =>
      runMeetingCsvDeterministicSuggestionStage(admin, input.operationKey)));
    expect(concurrent).toEqual(recovered);
    expect(recovered.rows[1]).toMatchObject({ suggestions: { stage: "ready", mode: "deterministic", created: 3, preservedExisting: false } });
    const final = await actions();
    expect(final).toEqual(expect.arrayContaining(original));
    expect(final.filter(action => action.meetingId === edited)).toEqual(original.filter(action => action.meetingId === edited));
    expect(final.filter(action => action.meetingId === oldWithAction)).toEqual(original.filter(action => action.meetingId === oldWithAction));
    expect(final.some(action => [changed, deleted, unproven, revised, legacyContext].includes(action.meetingId ?? ""))).toBe(false);
    const newActions = final.filter(action => action.meetingId === failed);
    expect(newActions).toHaveLength(3);
    for (const item of newActions) {
      expect(item).toMatchObject({ ownerId: other.userId, createdByUserId: admin.userId, contentAuthorship: "AI",
        actionType: "CREATE_TASK", executionMode: "SUGGEST_ONLY", status: "SUGGESTED", executionStatus: "suggested",
        sourceType: "SYSTEM_INFERENCE", sourceId: failed, riskLevel: "HIGH", requiresApproval: false, approvalTask: null, executionReceipt: null });
    }
    const audits = await db.auditLog.findMany({ where: auditWhere });
    const events = await db.eventLog.findMany({ where: eventWhere });
    expect(audits).toHaveLength(3);
    expect(events).toHaveLength(3);
    const safe = JSON.stringify({ audits, events, recovered });
    expect(safe).not.toContain(authored);
    expect(safe).not.toContain("Human correction");
    for (const action of newActions) expect(safe).not.toContain(action.description);
    expect(await runMeetingCsvDeterministicSuggestionStage(admin, input.operationKey)).toEqual(recovered);
    expect(await actions()).toEqual(final);
    expect(await otherWrites()).toEqual(priorOtherWrites);
  }, 60_000);

  it("coordinates the existing automatic and manual writers while keeping manual review policy", async () => {
    web.sessionKey = randomUUID();
    await db.authSession.update({ where: { id: other.sessionId }, data: {
      sessionKeyHash: createHash("sha256").update(web.sessionKey).digest("hex"),
    } });
    await db.policyRule.create({ data: { workspaceId, name: "Manual meeting task review",
      actionType: "CREATE_TASK", mode: "REQUIRES_APPROVAL" } });
    const input = await command(meet(
      `Automatic meeting race,${date},市场情况`,
      `Manual meeting race,${date},市场情况`,
    ));
    const imported = await importMeetingCsvRows(admin, input);
    const [automatic, manual] = imported.rows.flatMap(row => row.status === "created" ? [row.meetingRef] : []);
    await prepareSuggestionStage(input.operationKey);
    const note = await db.meetingNote.findUniqueOrThrow({ where: { meetingId: automatic } });
    const confirmation = note.confirmations;
    expect(confirmation).toBeTruthy();
    const suggestions = generatePostMeetingActionSuggestions({ note });
    const actions = (meetingId: string) => db.actionItem.findMany({
      where: { workspaceId, meetingId }, include: { approvalTask: true, executionReceipt: true },
    });
    const [result, ordinary, manualResult] = await Promise.all([
      runMeetingCsvDeterministicSuggestionStage(admin, input.operationKey),
      registerAutomaticMeetingSuggestions({ workspaceId, meetingId: automatic, ownerId: other.userId }, suggestions),
      generateMeetingActionItemsAction(manual),
    ]);
    const [automaticAction] = await actions(automatic), [manualAction] = await actions(manual);
    expect(await actions(automatic)).toHaveLength(1);
    expect(automaticAction).toMatchObject({ title: confirmation, status: "SUGGESTED", approvalTask: null, executionReceipt: null });
    expect(result.rows[0]).toMatchObject({ suggestions: {
      stage: "ready", created: ordinary.length ? 0 : 1, preservedExisting: ordinary.length > 0,
    } });
    expect(await actions(manual)).toHaveLength(1);
    expect(manualAction).toMatchObject({ title: confirmation, executionReceipt: null });
    expect(manualResult).toMatchObject({ ok: true, createdCount: manualAction.approvalTask ? 1 : 0 });
    expect(await generateMeetingActionItemsAction(manual)).toMatchObject({ ok: true, createdCount: 0 });

    const manualOnly = await db.meeting.create({ data: {
      workspaceId, title: "Manual existing review flow", startsAt: new Date(date), endsAt: new Date("2026-12-01T10:00:00Z"),
      ownerId: other.userId,
    } });
    await db.meetingNote.create({ data: {
      workspaceId, meetingId: manualOnly.id, summary: "Review the hand-authored proposal", confirmations: `${"一".repeat(25)}📆方案`,
    } });
    const [left, right] = await Promise.all([
      generateMeetingActionItemsAction(manualOnly.id), generateMeetingActionItemsAction(manualOnly.id),
    ]);
    expect([left, right]).toEqual(expect.arrayContaining([
      expect.objectContaining({ ok: true, createdCount: 1 }), expect.objectContaining({ ok: true, createdCount: 0 }),
    ]));
    expect(await actions(manualOnly.id)).toMatchObject([{
      title: `${"一".repeat(25)}...`, description: `${"一".repeat(25)}📆方案`, createdByUserId: other.userId,
      status: "PENDING_APPROVAL", approvalTask: { status: "PENDING", reviewedAt: null }, executionReceipt: null,
    }]);
    expect(await runMeetingCsvDeterministicSuggestionStage(admin, input.operationKey)).toEqual(result);
    await expect(registerAutomaticMeetingSuggestions({ workspaceId, meetingId: manual, ownerId: other.userId }, suggestions)).resolves.toEqual([]);
    expect(await actions(manual)).toEqual([manualAction]);
  }, 60_000);

  it("uses the first resolved CSV participant and leaves unverifiable historical contact choices for review", async () => {
    const participants = await Promise.all(["first-participant", "second-participant", "archived-participant"].map(name =>
      db.contact.create({ data: { workspaceId, name, email: email(name) } })));
    const [first, second] = participants.slice(0, 2).sort((a, b) => a.id.localeCompare(b.id));
    const archived = participants[2];
    // The file deliberately names the participant that sorts second by database ID first.
    const emails = `"${second.email},${first.email}"`;
    const input = await command(meet(
      `First contact from input,${date},市场情况,${emails}`,
      `Historical live contact timeline,${date},市场情况,${emails}`,
      `Historical deleted contact timeline,${date},市场情况,${emails}`,
      `Preserve an existing action owner,${date},市场情况,${emails}`,
      `Source contact is no longer available,${date},市场情况,"${archived.email},${first.email}"`,
    ));
    const { rows } = await importMeetingCsvRows(admin, input);
    const [fresh, legacy, deleted, retained, unavailable] = rows.flatMap(row => row.status === "created" ? [row.meetingRef] : []);
    await prepareSuggestionStage(input.operationKey);
    const job = await db.importJob.findFirstOrThrow({ where: { workspaceId, operationKey: input.operationKey } });
    const scoped = { importJobId: job.id, workspaceId, externalType: "meeting_suggestions" };
    const initial = await db.importItem.findFirstOrThrow({ where: { ...scoped, externalId: "2" } });
    expect(JSON.parse(initial.normalizedPayload ?? "")).toMatchObject({ origin: { primaryContactId: second.id } });
    await db.importItem.deleteMany({ where: { ...scoped, externalId: "3" } });
    await db.importItem.updateMany({ where: { ...scoped, externalId: "4" }, data: {
      normalizedPayload: JSON.stringify({ origin: { originalActions: 0, opportunityType: null, riskLevel: "MEDIUM" },
        phase: { stage: "pending" } }),
    } });

    const oldEntries = await Promise.all([legacy, deleted].map((meetingId, index) => db.memoryEntry.create({ data: {
      workspaceId, meetingId, contactId: second.id, entityType: "CONTACT", memoryType: "RELATIONSHIP",
      source: meetingTimelineSource, title: "Prior meeting timeline", content: "Retained historical contact",
      deletedAt: index ? new Date("2026-11-01T12:00:00Z") : null,
    } })));
    const note = await db.meetingNote.findUniqueOrThrow({ where: { meetingId: retained } });
    const [oldAction] = await registerAutomaticMeetingSuggestions({
      workspaceId, meetingId: retained, contactId: first.id, ownerId: other.userId,
    }, generatePostMeetingActionSuggestions({ note }));
    await db.contact.update({ where: { id: archived.id }, data: { archivedAt: new Date() } });

    const result = await runMeetingCsvDeterministicSuggestionStage(admin, input.operationKey);
    const reviewContact = { suggestions: { stage: "contact_unproven", nextAction: "review_meeting_contact" } };
    expect(result.rows).toMatchObject([
      { suggestions: { stage: "ready", created: 1, preservedExisting: false } },
      reviewContact, reviewContact,
      { suggestions: { stage: "ready", created: 0, preservedExisting: true } },
      { suggestions: { stage: "source_changed" } },
    ]);
    const meetingIds = [fresh, legacy, deleted, retained, unavailable];
    const actionItems = await db.actionItem.findMany({ where: { workspaceId, meetingId: { in: meetingIds } } });
    expect(actionItems).toHaveLength(2);
    expect(actionItems).toEqual(expect.arrayContaining([oldAction,
      expect.objectContaining({ meetingId: fresh, contactId: second.id, status: "SUGGESTED", requiresApproval: false })]));
    expect(await db.memoryEntry.findMany({ where: { workspaceId, meetingId: { in: meetingIds }, source: meetingTimelineSource } }))
      .toEqual(expect.arrayContaining(oldEntries));
    expect(await db.memoryEntry.count({ where: { workspaceId, meetingId: { in: meetingIds }, source: meetingTimelineSource } })).toBe(2);
    expect(JSON.stringify(result)).not.toContain(second.id);
    expect(await runMeetingCsvDeterministicSuggestionStage(admin, input.operationKey)).toEqual(result);
    expect(await db.actionItem.count({ where: { workspaceId, meetingId: { in: meetingIds } } })).toBe(2);
  }, 60_000);

  it("fills only an untouched summary and recovers failed rows under their original operation", async () => {
    const writing = "参会人员核对会议方案📆，下一步记录于纪要。";
    const retrying = "第二行核对完成后再保存会议摘要📆。";
    const input = await command(meet(
      `New summary,${date},${writing}`,
      `Interrupted summary,${date},${retrying}`,
      `Corrected historical summary,${date},市场情况`,
      `Historical blank summary,${date},市场情况`,
      `Explicit empty summary,${date},市场情况`,
      `Cleared summary before staging,${date},市场情况`,
      `Edited source,${date},市场情况`,
    ));
    const imported = await importMeetingCsvRows(admin, input);
    const refs = imported.rows.flatMap(row => row.status === "created" ? [row.meetingRef] : []);
    expect(refs).toHaveLength(7);
    const [fresh, failed, historical, unknown, empty, cleared, edited] = refs;
    const job = await db.importJob.findFirstOrThrow({ where: { workspaceId, operationKey: input.operationKey } });
    const meetingWhere = { workspaceId, id: { in: refs } };
    const meetings = async () => new Map((await db.meeting.findMany({
      where: meetingWhere, select: { id: true, postMeetingSummary: true, updatedAt: true },
    })).map(row => [row.id, row]));
    expect(await runMeetingCsvSummaryStage(admin, input.operationKey)).toEqual(imported);
    const initial = await meetings();
    const initialReceipt = await db.importItem.findFirstOrThrow({
      where: { importJobId: job.id, externalType: "meeting_summary", externalId: "2" },
    });
    expect(JSON.parse(initialReceipt.normalizedPayload ?? "")).toEqual({
      initialMeetingUpdatedAt: initial.get(fresh)?.updatedAt.toISOString(), phase: { stage: "pending" },
    });

    await runMeetingCsvFactStage(admin, input.operationKey);
    await db.importItem.deleteMany({
      where: { importJobId: job.id, externalType: "meeting_summary", externalId: { in: ["4", "5"] } },
    });
    const corrected = "Reviewed and corrected by a workspace member.";
    const withExecution = mergeManagedSummarySection(corrected, EXECUTION_SECTION_MARKER, ["Synthetic human execution record."]);
    const managed = mergeManagedSummarySection(withExecution, OFFICIAL_WRITE_SECTION_MARKER, ["Synthetic guarded write status."]);
    await db.meeting.update({ where: { id: historical }, data: { postMeetingSummary: managed } });
    await db.meeting.update({ where: { id: empty }, data: { postMeetingSummary: "" } });
    await db.meeting.update({ where: { id: cleared }, data: { postMeetingSummary: corrected } });
    await db.meeting.update({ where: { id: cleared }, data: { postMeetingSummary: null } });
    await db.meetingNote.update({ where: { meetingId: edited }, data: { summary: "New note revision." } });
    const before = await meetings();
    expect(before.get(cleared)?.updatedAt).not.toEqual(initial.get(cleared)?.updatedAt);
    expect(before.get(cleared)?.postMeetingSummary).toBeNull();
    await expect(runMeetingCsvSummaryStage(other, input.operationKey)).rejects.toMatchObject({ code: "not_found" });
    await expect(runMeetingCsvSummaryStage(viewer, input.operationKey)).rejects.toMatchObject({ code: "forbidden" });
    await expect(runMeetingCsvSummaryStage(external, input.operationKey)).rejects.toMatchObject({ code: "not_found" });
    expect(await meetings()).toEqual(before);

    const auditWhere = { workspaceId, actionType: "MEETING_CSV_SUMMARY_STAGED" };
    const eventWhere = { workspaceId, eventName: "meeting_csv_summary_staged" };
    const item = await db.importItem.findFirstOrThrow({ where: { workspaceId, externalType: "meeting", mappedObjectId: failed } });
    await db.$executeRawUnsafe(`ALTER TABLE \`EventLog\` ADD CONSTRAINT \`csv_meeting_summary_event_test\`
      CHECK (eventName <> 'meeting_csv_summary_staged' OR targetId <> '${item.id}')`);
    let afterPartial: Awaited<ReturnType<typeof meetings>>;
    try {
      const partial = await runMeetingCsvSummaryStage(admin, input.operationKey);
      const review = { summary: { stage: "summary_unproven", nextAction: "review_meeting_summary" } };
      expect(partial.rows).toMatchObject([
        { summary: { stage: "ready", disposition: "written" } }, { summary: { stage: "failed" } },
        { summary: { stage: "ready", disposition: "preserved" } }, review,
        { summary: { stage: "ready", disposition: "preserved" } }, review,
        { summary: { stage: "source_changed" } },
      ]);
      expect(await readMeetingCsvProgress(admin, input.operationKey)).toEqual(partial);
      afterPartial = await meetings();
      expect(afterPartial.get(fresh)?.postMeetingSummary).toBe(writing);
      for (const ref of refs.slice(1)) expect(afterPartial.get(ref)).toEqual(before.get(ref));
      expect(await db.auditLog.count({ where: auditWhere })).toBe(3);
      expect(await db.eventLog.count({ where: eventWhere })).toBe(3);
    } finally {
      await db.$executeRawUnsafe("ALTER TABLE `EventLog` DROP CHECK `csv_meeting_summary_event_test`");
    }

    const adminMembership = { workspaceId_userId: { workspaceId, userId: admin.userId } };
    await db.membership.update({ where: adminMembership, data: { status: "INACTIVE" } });
    try {
      await expect(runMeetingCsvSummaryStage(admin, input.operationKey)).rejects.toMatchObject({ code: "forbidden" });
      expect(await meetings()).toEqual(afterPartial);
    } finally {
      await db.membership.update({ where: adminMembership, data: { status: "ACTIVE" } });
    }
    const [resumed, concurrent] = await Promise.all(Array.from({ length: 2 }, () => runMeetingCsvSummaryStage(admin, input.operationKey)));
    expect(concurrent).toEqual(resumed);
    expect(resumed.rows[1]).toMatchObject({ summary: { stage: "ready", disposition: "written" } });
    const completed = await meetings();
    expect(completed.get(failed)?.postMeetingSummary).toBe(retrying);
    for (const ref of [fresh, historical, unknown, empty, cleared, edited]) expect(completed.get(ref)).toEqual(afterPartial.get(ref));

    await db.meeting.update({ where: { id: fresh }, data: { postMeetingSummary: null } });
    await db.meeting.update({ where: { id: failed }, data: { postMeetingSummary: managed } });
    const afterCorrection = await meetings();
    expect(await runMeetingCsvSummaryStage(admin, input.operationKey)).toEqual(resumed);
    expect(await readMeetingCsvProgress(admin, input.operationKey)).toEqual(resumed);
    expect(await meetings()).toEqual(afterCorrection);
    const audits = await db.auditLog.findMany({ where: auditWhere });
    const events = await db.eventLog.findMany({ where: eventWhere });
    expect(audits).toHaveLength(4);
    expect(events).toHaveLength(4);
    const closedProjection = JSON.stringify({ resumed, audits, events });
    for (const text of [writing, retrying, corrected, EXECUTION_SECTION_MARKER, OFFICIAL_WRITE_SECTION_MARKER]) {
      expect(closedProjection).not.toContain(text);
    }
    expect(await db.importJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({ status: "RUNNING", finishedAt: null });
  }, 60_000);

  it("replays only the original ordered fact selection and preserves history through rollback and corrections", async () => {
    const input = await command(meet(
      `Historical duplicate links,${date},市场情况`,
      `Links interrupted after insert,${date},核对验收方案📆。`,
      `A fact was invalidated,${date},市场情况`,
      `A fact was corrected,${date},市场情况`,
      `A fact was archived,${date},市场情况`,
      `A legacy operation without a selection,${date},市场情况`,
      `Only one fact,${date},。,,,,。`,
      `Changed meeting source,${date},市场情况`,
    ));
    const imported = await importMeetingCsvRows(admin, input);
    const refs = imported.rows.flatMap(row => row.status === "created" ? [row.meetingRef] : []);
    expect(refs).toHaveLength(8);
    const [duplicate, failed, invalid, corrected, archived, legacy, single, revised] = refs;
    const fixtureFact = (meetingId: string, title: string, createdAt: Date) => db.memoryFact.create({
      data: { workspaceId, objectType: "MEETING", objectId: meetingId, sourceType: "MEETING_NOTE", sourceId: meetingId,
        factType: "NEXT_STEP", title, content: title, createdAt },
    });
    const support = await fixtureFact(duplicate, "Independently recorded support", new Date("2026-01-02T09:00:00Z"));
    const root = await fixtureFact(duplicate, "Earlier source conclusion", new Date("2026-01-01T09:00:00Z"));
    const editable = await fixtureFact(corrected, "Short verified fact", new Date("2026-01-01T09:00:00Z"));
    expect(await runMeetingCsvFactLinksStage(admin, input.operationKey)).toEqual(imported);
    await runMeetingCsvFactStage(admin, input.operationKey);

    const job = await db.importJob.findFirstOrThrow({ where: { workspaceId, operationKey: input.operationKey } });
    const phaseRows = await db.importItem.findMany({
      where: { importJobId: job.id, workspaceId, externalType: "meeting_fact_links" },
    });
    const selection = (rowNumber: number) => {
      const row = phaseRows.find(item => item.externalId === String(rowNumber));
      const selected = row && readMeetingCsvFactLinksReceipt(row.normalizedPayload)?.sourceFacts;
      if (!selected) throw new Error("Expected an original fact selection");
      return selected.map(fact => fact.id);
    };
    const historicalSelection = selection(2);
    const failedSelection = selection(3);
    expect(historicalSelection.slice(0, 2)).toEqual([root.id, support.id]);
    expect(selection(8)).toHaveLength(1);
    expect(await db.importItem.deleteMany({
      where: { importJobId: job.id, workspaceId, externalType: "meeting_fact_links", externalId: "7" },
    })).toMatchObject({ count: 1 });

    const historicalLinks = await Promise.all([
      db.memoryLink.create({ data: { workspaceId, fromFactId: support.id, toFactId: root.id, relationType: "DERIVED_FROM", weight: 60 } }),
      db.memoryLink.create({ data: { workspaceId, fromFactId: support.id, toFactId: root.id, relationType: "DERIVED_FROM", weight: 83 } }),
      db.memoryLink.create({ data: { workspaceId, fromFactId: support.id, toFactId: root.id, relationType: "SUPPORTS", weight: 72 } }),
      db.memoryLink.create({ data: { workspaceId, fromFactId: root.id, toFactId: support.id, relationType: "DERIVED_FROM", weight: 63 } }),
    ]);
    const actorContext = { workspaceId, actorUserId: admin.userId, actorType: "USER", actorName: "Synthetic correction actor", sourcePage: "/memory" } as const;
    expect(await invalidateMemoryFact({ ...actorContext, memoryFactId: selection(4)[0] })).toMatchObject({ fact: { status: "INVALID" } });
    const humanText = "Human-corrected source fact 📆";
    expect(selection(5)[0]).toBe(editable.id);
    expect(await correctMemoryFact({
      ...actorContext, memoryFactId: editable.id, correctionType: "CONTENT_UPDATE", afterValue: { content: humanText },
    })).toMatchObject({ fact: { content: humanText }, correction: { correctionType: "CONTENT_UPDATE" } });
    expect(await deleteMemoryFact({ ...actorContext, memoryFactId: selection(6)[0] })).toMatchObject({ fact: { status: "ARCHIVED" } });
    await db.meetingNote.update({ where: { meetingId: revised }, data: { summary: "Edited after selection." } });
    const added = await fixtureFact(failed, "Added after original selection", new Date("2026-01-01T09:00:00Z"));

    await expect(runMeetingCsvFactLinksStage(other, input.operationKey)).rejects.toMatchObject({ code: "not_found" });
    await expect(runMeetingCsvFactLinksStage(viewer, input.operationKey)).rejects.toMatchObject({ code: "forbidden" });
    await expect(runMeetingCsvFactLinksStage(external, input.operationKey)).rejects.toMatchObject({ code: "not_found" });
    const links = () => db.memoryLink.findMany({ where: { workspaceId, fromFact: { sourceId: { in: refs } } }, orderBy: { id: "asc" } });
    expect(await links()).toEqual(expect.arrayContaining(historicalLinks));
    expect(await links()).toHaveLength(4);
    const auditWhere = { workspaceId, actionType: "MEETING_CSV_FACT_LINKS_STAGED" };
    const eventWhere = { workspaceId, eventName: "meeting_csv_fact_links_staged" };
    const item = await db.importItem.findFirstOrThrow({ where: { workspaceId, externalType: "meeting", mappedObjectId: failed } });
    await db.$executeRawUnsafe(`ALTER TABLE \`EventLog\` ADD CONSTRAINT \`csv_meeting_fact_links_event_test\`
      CHECK (eventName <> 'meeting_csv_fact_links_staged' OR targetId <> '${item.id}')`);
    let previousLinks: Awaited<ReturnType<typeof links>>;
    try {
      const partial = await runMeetingCsvFactLinksStage(admin, input.operationKey);
      expect(partial.rows).toMatchObject([
        { factLinks: { stage: "ready", created: historicalSelection.length - 2, preserved: 1 } },
        { factLinks: { stage: "failed" } },
        ...[invalid, corrected, archived].map(meetingRef => ({ meetingRef, factLinks: {
          stage: "facts_changed", nextAction: "review_meeting_fact_links",
        } })),
        { meetingRef: legacy, factLinks: { stage: "selection_unproven", nextAction: "review_meeting_fact_links" } },
        { meetingRef: single, factLinks: { stage: "ready", created: 0, preserved: 0 } },
        { factLinks: { stage: "source_changed" } },
      ]);
      expect(await readMeetingCsvProgress(admin, input.operationKey)).toEqual(partial);
      previousLinks = await links();
      expect(previousLinks).toEqual(expect.arrayContaining(historicalLinks));
      expect(previousLinks).toHaveLength(historicalLinks.length + historicalSelection.length - 2);
      expect(await db.auditLog.count({ where: auditWhere })).toBe(2);
      expect(await db.eventLog.count({ where: eventWhere })).toBe(2);
    } finally {
      await db.$executeRawUnsafe("ALTER TABLE `EventLog` DROP CHECK `csv_meeting_fact_links_event_test`");
    }

    const session = { id: admin.sessionId };
    await db.authSession.update({ where: session, data: { revokedAt: new Date() } });
    try {
      await expect(runMeetingCsvFactLinksStage(admin, input.operationKey)).rejects.toMatchObject({ code: "forbidden" });
      expect(await links()).toEqual(previousLinks);
    } finally {
      await db.authSession.update({ where: session, data: { revokedAt: null } });
    }

    const [resumed, concurrent] = await Promise.all(Array.from({ length: 2 }, () => runMeetingCsvFactLinksStage(admin, input.operationKey)));
    expect(concurrent).toEqual(resumed);
    expect(resumed.rows[1]).toMatchObject({ factLinks: { stage: "ready", created: failedSelection.length - 1, preserved: 0 } });
    const final = await links();
    expect(final).toEqual(expect.arrayContaining(previousLinks));
    expect(final.filter(link => !previousLinks.some(previous => previous.id === link.id))).toEqual(
      expect.arrayContaining(failedSelection.slice(1).map(fromFactId => expect.objectContaining({
        fromFactId, toFactId: failedSelection[0], relationType: "DERIVED_FROM", weight: 60,
      }))),
    );
    expect(final).toHaveLength(previousLinks.length + failedSelection.length - 1);
    expect(final.some(link => link.fromFactId === added.id || link.toFactId === added.id)).toBe(false);
    const audits = await db.auditLog.findMany({ where: auditWhere });
    const events = await db.eventLog.findMany({ where: eventWhere });
    expect(audits).toHaveLength(3);
    expect(events).toHaveLength(3);
    const closedProjection = JSON.stringify({ resumed, audits, events });
    for (const secret of [...historicalSelection, ...failedSelection, added.id, humanText]) expect(closedProjection).not.toContain(secret);
    expect(await runMeetingCsvFactLinksStage(admin, input.operationKey)).toEqual(resumed);
    expect(await links()).toEqual(final);
  }, 60_000);

  it("serializes the ordinary meeting writer and CSV recovery on one relation tuple", async () => {
    const input = await command(meet(`Shared meeting link write,${date},Review was completed📆。Next check is scheduled。`));
    const imported = await importMeetingCsvRows(admin, input);
    const [meetingId] = imported.rows.flatMap(row => row.status === "created" ? [row.meetingRef] : []);
    await runMeetingCsvFactStage(admin, input.operationKey);
    const job = await db.importJob.findFirstOrThrow({ where: { workspaceId, operationKey: input.operationKey } });
    const origin = await db.importItem.findFirstOrThrow({
      where: { importJobId: job.id, externalType: "meeting_fact_links", externalId: "2" },
    });
    const source = readMeetingCsvFactLinksReceipt(origin.normalizedPayload)?.sourceFacts;
    if (!source || source.length < 2) throw new Error("Expected two or more fact references");
    const [toFact, fromFact] = source;
    const ordinary = { workspaceId, meetingId, fromFact, toFact };
    const [result] = await Promise.all([
      runMeetingCsvFactLinksStage(admin, input.operationKey),
      registerOrdinaryMeetingFactLink(ordinary),
      registerOrdinaryMeetingFactLink(ordinary),
    ]);
    const where = { workspaceId, fromFact: { sourceId: meetingId } };
    const stored = await db.memoryLink.findMany({ where, orderBy: { id: "asc" } });
    expect(stored).toHaveLength(source.length - 1);
    expect(stored.filter(link => link.fromFactId === fromFact.id && link.toFactId === toFact.id)).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({ factLinks: { stage: "ready" } });
    expect(await readMeetingCsvProgress(admin, input.operationKey)).toEqual(result);
    const later = await db.memoryFact.create({ data: {
      workspaceId, objectType: "MEETING", objectId: meetingId, sourceType: "MEETING_NOTE", sourceId: meetingId,
      factType: "NEXT_STEP", title: "Another candidate", content: "Awaiting verification",
    } });
    await invalidateMemoryFact({
      workspaceId, actorUserId: admin.userId, actorType: "USER", actorName: "Synthetic correction actor",
      sourcePage: "/memory", memoryFactId: later.id,
    });
    await registerOrdinaryMeetingFactLink({ ...ordinary, fromFact: meetingFactLinkVersion(later) });
    expect(await db.memoryLink.findMany({ where, orderBy: { id: "asc" } })).toEqual(stored);
    expect(await runMeetingCsvFactLinksStage(admin, input.operationKey)).toEqual(result);
  }, 60_000);

  it("uses the same live fact direction through the ordinary meeting pipeline and the CSV stage", async () => {
    for (const order of ["ordinary-first", "csv-first", "concurrent"] as const) {
      const input = await command(meet(`Meeting fact ordering ${order},${date},已经核对交付信息📆。下一次确认时间。`));
      const imported = await importMeetingCsvRows(admin, input);
      const [meetingId] = imported.rows.flatMap(row => row.status === "created" ? [row.meetingRef] : []);
      const seed = (idPrefix: string, content: string, instant: string, status: "ACTIVE" | "INVALID") => db.memoryFact.create({
        data: { id: `${idPrefix}-${randomUUID()}`, workspaceId, objectType: "MEETING", objectId: meetingId,
          sourceType: "MEETING_NOTE", sourceId: meetingId, factType: "NEXT_STEP", title: content, content, status, createdAt: new Date(instant) },
      });
      const later = await seed("a-later", "Existing later decision", "2026-01-02T10:00:00Z", "ACTIVE");
      const earliest = await seed("b-earliest", "Existing earlier decision", "2026-01-01T10:00:00Z", "ACTIVE");
      const withdrawn = await seed(order === "ordinary-first" ? "0-invalid" : "z-invalid", "Withdrawn old statement",
        "2025-12-30T10:00:00Z", "INVALID");
      const historic = await db.memoryLink.create({
        data: { workspaceId, fromFactId: earliest.id, toFactId: later.id, relationType: "SUPPORTS", weight: 77 },
      });
      await runMeetingCsvFactStage(admin, input.operationKey);
      const job = await db.importJob.findFirstOrThrow({ where: { workspaceId, operationKey: input.operationKey } });
      const origin = await db.importItem.findFirstOrThrow({
        where: { importJobId: job.id, externalType: "meeting_fact_links", externalId: "2" },
      });
      const selected = readMeetingCsvFactLinksReceipt(origin.normalizedPayload)?.sourceFacts?.map(fact => fact.id);
      if (!selected?.length) throw new Error("Missing fact selection");
      expect(selected[0]).toBe(earliest.id);
      expect(selected[1]).toBe(later.id);
      expect(selected).not.toContain(withdrawn.id);
      const ordinary = () => processMeetingMemory({
        workspaceId, meetingId, actorUserId: admin.userId, actorType: "USER", actorName: "Synthetic meeting owner",
        sourcePage: "/meetings", suppressEvolutionRefresh: true,
      });
      const csv = () => runMeetingCsvFactLinksStage(admin, input.operationKey);
      const checkLinks = async () => {
        const links = await db.memoryLink.findMany({ where: { workspaceId, fromFact: { sourceId: meetingId } } });
        expect(links).toContainEqual(historic);
        const derived = links.filter(link => link.relationType === "DERIVED_FROM");
        expect(derived).toHaveLength(selected.length - 1);
        expect(derived).toEqual(expect.arrayContaining(selected.slice(1).map(fromFactId => expect.objectContaining({
          fromFactId, toFactId: earliest.id, weight: 60,
        }))));
      };

      if (order === "ordinary-first") {
        await ordinary();
        await checkLinks();
        await csv();
      } else if (order === "csv-first") {
        await csv();
        await checkLinks();
        await ordinary();
      } else {
        await Promise.all([ordinary(), csv()]);
      }
      await checkLinks();
    }
  }, 60_000);

  it("advances the original related activity dates and preserves later dates under replay and concurrent meetings", async () => {
    const start = new Date(date);
    const later = new Date("2026-12-02T09:00:00Z");
    const next = new Date("2026-12-04T09:00:00Z");
    const company = await db.company.create({ data: { workspaceId, name: "Activity company fixture" } });
    const opportunity = await db.opportunity.create({ data: { workspaceId, companyId: company.id, title: "Activity opportunity fixture",
      type: "CLIENT", stage: "NEW", lastProgressAt: later, nextStepSummary: "Existing maintained next step",
    } });
    const contacts = await Promise.all([null, start, later].map((lastInteractionAt, index) => db.contact.create({
      data: { workspaceId, name: `Activity person ${index}`, email: email(`activity-${index}`), companyId: company.id, lastInteractionAt },
    })));
    const line = (title: string, startsAt: string) =>
      `${title},${startsAt},Internal fixture observation,"${contacts.map(contact => contact.email).join(",")}",${company.name},${opportunity.title}`;
    const input = await command(meet(line("Initial activity", "2026-12-01T17:00:00+08:00")));
    const imported = await importMeetingCsvRows(admin, input);
    expect(await runMeetingCsvActivityStage(admin, input.operationKey)).toEqual(imported);
    await runMeetingCsvFactStage(admin, input.operationKey);
    const initial = await inTimezone("Asia/Shanghai", "activity", admin, { operationKey: input.operationKey });
    expect(initial).toMatchObject({ rows: [{ activity: {
      stage: "ready", company: "advanced", contacts: { advanced: 1, preserved: 2 }, opportunity: "preserved",
    } }] });
    const timestamps = async () => [
      (await db.company.findUniqueOrThrow({ where: { id: company.id } })).lastInteractionAt,
      ...await Promise.all(contacts.map(async contact =>
        (await db.contact.findUniqueOrThrow({ where: { id: contact.id } })).lastInteractionAt)),
      (await db.opportunity.findUniqueOrThrow({ where: { id: opportunity.id } })).lastProgressAt,
    ];
    expect(await timestamps()).toEqual([start, start, start, later, later]);
    const concurrent = [];
    for (const [index, instant] of [next, later].entries()) {
      const operation = await command(meet(line(`Concurrent activity ${index}`, instant.toISOString())));
      await importMeetingCsvRows(admin, operation);
      await runMeetingCsvFactStage(admin, operation.operationKey);
      concurrent.push(operation.operationKey);
    }
    const results = await Promise.all(concurrent.map(key => runMeetingCsvActivityStage(admin, key)));
    expect(results.every(result => result.rows[0].status === "created" && result.rows[0].activity?.stage === "ready")).toBe(true);
    expect(await timestamps()).toEqual([next, next, next, next, next]);
    expect(await db.opportunity.findUniqueOrThrow({ where: { id: opportunity.id } })).toMatchObject({
      nextStepSummary: opportunity.nextStepSummary,
    });
    expect(await inTimezone("UTC", "activity", admin, { operationKey: input.operationKey })).toEqual(initial);
    expect(await timestamps()).toEqual([next, next, next, next, next]);
  }, 60_000);

  it("rolls back all linked dates on a failed row and recovers it under the same authorized number", async () => {
    const company = await db.company.create({ data: { workspaceId, name: "Retry activity company" } });
    const opportunity = await db.opportunity.create({ data: { workspaceId, companyId: company.id, title: "Retry activity opportunity",
      type: "CLIENT", stage: "NEW",
    } });
    const [contact, archived] = await Promise.all(["retry-activity", "archived-activity"].map(label => db.contact.create({
      data: { workspaceId, companyId: company.id, name: label, email: email(label) },
    })));
    const input = await command(meet(
      `Unlinked activity,${date},Internal fixture text`,
      `Reversible activity,${date},Internal fixture text,${contact.email},${company.name},${opportunity.title}`,
      `Archived participant,${date},Internal fixture text,${archived.email},${company.name}`,
      `Changed meeting date,${date},Internal fixture text,,${company.name}`,
    ));
    const imported = await importMeetingCsvRows(admin, input);
    const [, failedId, , changedId] = imported.rows.flatMap(row => row.status === "created" ? [row.meetingRef] : []);
    await runMeetingCsvFactStage(admin, input.operationKey);
    await db.contact.update({ where: { id: archived.id }, data: { archivedAt: new Date() } });
    await db.meeting.update({ where: { id: changedId }, data: { startsAt: new Date("2026-12-02T09:00:00Z") } });
    const item = await db.importItem.findFirstOrThrow({ where: { workspaceId, externalType: "meeting", mappedObjectId: failedId } });
    const writeback = async () => [
      (await db.company.findUniqueOrThrow({ where: { id: company.id } })).lastInteractionAt,
      (await db.contact.findUniqueOrThrow({ where: { id: contact.id } })).lastInteractionAt,
      (await db.opportunity.findUniqueOrThrow({ where: { id: opportunity.id } })).lastProgressAt,
    ];
    const audit = { workspaceId, actionType: "MEETING_CSV_ACTIVITY_STAGED" };
    const event = { workspaceId, eventName: "meeting_csv_activity_staged" };
    const beforeLogs = await Promise.all([db.auditLog.count({ where: audit }), db.eventLog.count({ where: event })]);
    await expect(runMeetingCsvActivityStage(other, input.operationKey)).rejects.toMatchObject({ code: "not_found" });
    await expect(runMeetingCsvActivityStage(external, input.operationKey)).rejects.toMatchObject({ code: "not_found" });
    await expect(runMeetingCsvActivityStage(viewer, input.operationKey)).rejects.toMatchObject({ code: "forbidden" });
    await db.$executeRawUnsafe(`ALTER TABLE \`EventLog\` ADD CONSTRAINT \`csv_meeting_activity_event_test\`
      CHECK (eventName <> 'meeting_csv_activity_staged' OR targetId <> '${item.id}')`);
    try {
      const partial = await runMeetingCsvActivityStage(admin, input.operationKey);
      expect(partial.rows).toMatchObject([
        { activity: { stage: "ready", company: "unlinked", contacts: { advanced: 0, preserved: 0 }, opportunity: "unlinked" } },
        { activity: { stage: "failed" } },
        { activity: { stage: "source_changed" } },
        { activity: { stage: "source_changed" } },
      ]);
      expect(await writeback()).toEqual([null, null, null]);
      expect(await readMeetingCsvProgress(admin, input.operationKey)).toEqual(partial);
      expect(await Promise.all([db.auditLog.count({ where: audit }), db.eventLog.count({ where: event })])).toEqual(beforeLogs.map(count => count + 1));
    } finally {
      await db.$executeRawUnsafe("ALTER TABLE `EventLog` DROP CHECK `csv_meeting_activity_event_test`");
    }

    const membership = await db.membership.findFirstOrThrow({ where: { workspaceId, userId: admin.userId } });
    await db.membership.update({ where: { id: membership.id }, data: { role: "MEMBER" } });
    try {
      await expect(runMeetingCsvActivityStage(admin, input.operationKey)).rejects.toMatchObject({ code: "forbidden" });
      expect(await writeback()).toEqual([null, null, null]);
    } finally {
      await db.membership.update({ where: { id: membership.id }, data: { role: membership.role } });
    }
    const resumed = await runMeetingCsvActivityStage(admin, input.operationKey);
    expect(resumed.rows[1]).toMatchObject({ activity: {
      stage: "ready", company: "advanced", contacts: { advanced: 1, preserved: 0 }, opportunity: "advanced",
    } });
    expect(await writeback()).toEqual(Array(3).fill(new Date(date)));
    expect(await db.contact.findUniqueOrThrow({ where: { id: archived.id } })).toMatchObject({ lastInteractionAt: null });
    expect(await runMeetingCsvActivityStage(admin, input.operationKey)).toEqual(resumed);
    expect(await Promise.all([db.auditLog.count({ where: audit }), db.eventLog.count({ where: event })])).toEqual(beforeLogs.map(count => count + 2));
    const recorded = await db.auditLog.findFirstOrThrow({ where: { ...audit, targetId: item.id } });
    const telemetry = await db.eventLog.findFirstOrThrow({ where: { ...event, targetId: item.id } });
    const outcome = { company: "advanced", contacts: { advanced: 1, preserved: 0 }, opportunity: "advanced" };
    expect(JSON.parse(recorded.payload ?? "")).toEqual(outcome);
    expect(JSON.parse(telemetry.metadata ?? "")).toEqual(outcome);
    expect(JSON.stringify(resumed)).not.toContain(company.name);
  }, 60_000);

  it("keeps the latest activity dates when ordinary meeting processing and CSV touch the same records", async () => {
    const earlier = new Date("2026-12-01T09:00:00Z");
    const later = new Date("2026-12-03T09:00:00Z");
    for (const order of ["csv-first", "ordinary-first", "concurrent"] as const) {
      const company = await db.company.create({ data: { workspaceId, name: `Shared activity company ${order}` } });
      const contact = await db.contact.create({
        data: { workspaceId, companyId: company.id, name: `Shared activity participant ${order}`, email: email(`shared-${order}`) },
      });
      const nextAction = "Call to discuss the current requirements";
      const previousSummary = "Existing maintained next step";
      const opportunity = await db.opportunity.create({ data: {
        workspaceId, companyId: company.id, title: `Shared activity opportunity ${order}`, type: "CLIENT", stage: "NEW",
        nextAction, nextStepSummary: previousSummary,
      } });
      const meeting = await db.meeting.create({ data: {
        workspaceId, companyId: company.id, opportunityId: opportunity.id, ownerId: admin.userId,
        status: "COMPLETED", title: `Older ordinary meeting ${order}`, startsAt: earlier, endsAt: new Date(earlier.getTime() + 1_800_000),
        contacts: { connect: { id: contact.id } },
        note: { create: { workspaceId, summary: "市场情况", keyDecisions: "会议结束" } },
      } });
      const input = await command(meet(
        `Newer CSV meeting,${later.toISOString()},市场情况,${contact.email},${company.name},${opportunity.title}`,
      ));
      await importMeetingCsvRows(admin, input);
      await runMeetingCsvFactStage(admin, input.operationKey);
      const asOrdinary = async () => {
        const result = await processMeetingMemory({
          workspaceId, meetingId: meeting.id, actorUserId: admin.userId, actorType: "USER",
          actorName: "Synthetic meeting owner", sourcePage: "/meetings", suppressEvolutionRefresh: true,
        });
        expect(result.commitments).toEqual([]);
      };
      const asCsv = async () => {
        const result = await runMeetingCsvActivityStage(admin, input.operationKey);
        expect(result.rows).toMatchObject([{ activity: { stage: "ready" } }]);
      };
      const check = async (startsAt: Date, summary: string) => {
        expect(await db.company.findUniqueOrThrow({ where: { id: company.id } })).toMatchObject({ lastInteractionAt: startsAt });
        expect(await db.contact.findUniqueOrThrow({ where: { id: contact.id } })).toMatchObject({ lastInteractionAt: startsAt });
        expect(await db.opportunity.findUniqueOrThrow({ where: { id: opportunity.id } })).toMatchObject({
          lastProgressAt: startsAt, nextStepSummary: summary,
        });
      };
      if (order === "csv-first") {
        await asCsv();
        await check(later, previousSummary);
        await asOrdinary();
      } else if (order === "ordinary-first") {
        await asOrdinary();
        await check(earlier, nextAction);
        await asCsv();
      } else {
        await Promise.all([asOrdinary(), asCsv()]);
      }
      await check(later, nextAction);
      expect(await db.auditLog.count({ where: { workspaceId, targetId: meeting.id, actionType: "MEETING_MEMORY_PROCESSED" } })).toBe(1);
      expect(await db.eventLog.count({ where: { workspaceId, targetId: meeting.id, eventName: "meeting_memory_processed" } })).toBe(1);
    }
  }, 60_000);

  it("resumes only the failed distillation object, retaining human decisions and the original object scope", async () => {
    const company = await db.company.create({ data: { workspaceId, name: "Review candidate company" } });
    const otherCompany = await db.company.create({ data: { workspaceId, name: "Unrelated initialized company" } });
    const scope = { workspaceId, objectType: "COMPANY", objectId: company.id } as const;
    const note = "公司内部资源安排已经确认。";
    const loadFacts = async (title: string) => {
      const input = await command(meet(`${title},${date},${note},,${company.name}`));
      const imported = await importMeetingCsvRows(admin, input);
      const [meetingId] = imported.rows.flatMap(row => row.status === "created" ? [row.meetingRef] : []);
      await runMeetingCsvFactStage(admin, input.operationKey);
      return { operationKey: input.operationKey, meetingId };
    };
    const first = await loadFacts("First original candidate source");
    const second = await loadFacts("Second original candidate source");
    const selected = await db.importItem.findFirstOrThrow({
      where: { workspaceId, externalType: "meeting", mappedObjectId: second.meetingId },
    });
    expect(await db.memoryFact.count({ where: { ...scope, sourceId: { in: [first.meetingId, second.meetingId] } } })).toBe(2);
    await db.memoryFact.create({ data: {
      workspaceId, objectType: "COMPANY", objectId: otherCompany.id, factType: "SUMMARY", sourceType: "MEETING_NOTE",
      sourceId: second.meetingId, title: "Later unrelated fixture fact", content: "Later unrelated fixture fact",
    } });
    const audit = { workspaceId, actionType: "MEETING_CSV_DISTILLATION_STAGED", targetId: selected.id };
    const event = { workspaceId, eventName: "meeting_csv_distillation_staged", targetId: selected.id };
    await expect(runMeetingCsvDistillationStage(other, second.operationKey)).rejects.toMatchObject({ code: "not_found" });
    await expect(runMeetingCsvDistillationStage(external, second.operationKey)).rejects.toMatchObject({ code: "not_found" });
    await expect(runMeetingCsvDistillationStage(viewer, second.operationKey)).rejects.toMatchObject({ code: "forbidden" });
    await db.$executeRawUnsafe(`ALTER TABLE \`EventLog\` ADD CONSTRAINT \`csv_meeting_distill_event_test\`
      CHECK (eventName <> 'meeting_csv_distillation_staged' OR targetId <> '${selected.id}' OR metadata NOT LIKE '%"COMPANY"%')`);
    try {
      const partial = await runMeetingCsvDistillationStage(admin, second.operationKey);
      expect(partial.rows).toMatchObject([{ distillation: {
        stage: "failed", objects: 2, processed: 1, failed: 1, candidates: 0, created: 0,
      } }]);
      expect(await readMeetingCsvProgress(admin, second.operationKey)).toEqual(partial);
      expect(await db.memoryDistillationCandidate.count({ where: scope })).toBe(0);
      expect(await db.auditLog.count({ where: audit })).toBe(1);
      expect(await db.eventLog.count({ where: event })).toBe(1);
    } finally {
      await db.$executeRawUnsafe("ALTER TABLE `EventLog` DROP CHECK `csv_meeting_distill_event_test`");
    }

    const memberWhere = { workspaceId_userId: { workspaceId, userId: admin.userId } };
    await db.membership.update({ where: memberWhere, data: { role: "MEMBER" } });
    try {
      await expect(runMeetingCsvDistillationStage(admin, second.operationKey)).rejects.toMatchObject({ code: "forbidden" });
      expect(await db.memoryDistillationCandidate.count({ where: scope })).toBe(0);
    } finally {
      await db.membership.update({ where: memberWhere, data: { role: "ADMIN" } });
    }
    const [resumed, otherWorker] = await Promise.all(Array.from({ length: 2 }, () => runMeetingCsvDistillationStage(admin, second.operationKey)));
    expect(otherWorker).toEqual(resumed);
    expect(resumed.rows).toMatchObject([{ distillation: {
      stage: "ready", objects: 2, processed: 2, failed: 0, candidates: 1, created: 1, updated: 0, omitted: 0, reviewed: 0,
    } }]);
    expect(await db.auditLog.count({ where: audit })).toBe(2);
    expect(await db.eventLog.count({ where: event })).toBe(2);
    const candidate = await db.memoryDistillationCandidate.findFirstOrThrow({ where: scope });
    expect(candidate).toMatchObject({ status: "PENDING_REVIEW", repeatCount: 2 });
    expect(JSON.parse(candidate.sourceRefs)).toEqual([`MEETING_NOTE:${first.meetingId}`, `MEETING_NOTE:${second.meetingId}`].sort());
    expect(await runMeetingCsvDistillationStage(admin, second.operationKey)).toEqual(resumed);
    expect(await db.memoryDistillationCandidate.findMany({ where: scope })).toEqual([candidate]);

    const third = await loadFacts("Another authorized source");
    const refreshed = await runMeetingCsvDistillationStage(admin, first.operationKey);
    expect(refreshed.rows).toMatchObject([{ distillation: { stage: "ready", updated: 1, created: 0 } }]);
    expect(await db.memoryDistillationCandidate.findFirstOrThrow({ where: scope })).toMatchObject({
      id: candidate.id, status: "PENDING_REVIEW", repeatCount: 3,
    });
    const reason = "Synthetic reviewer judgment";
    await Promise.all([
      reviewMemoryDistillationCandidate({
        workspaceId, candidateId: candidate.id, actorUserId: other.userId, actorType: "USER",
        actorName: "Synthetic authorized reviewer", sourcePage: "/memory", decision: "reject", reason,
      }),
      runMeetingCsvDistillationStage(admin, third.operationKey),
    ]);
    const reviewed = await db.memoryDistillationCandidate.findFirstOrThrow({ where: scope });
    expect(reviewed).toMatchObject({ id: candidate.id, status: "REJECTED", decisionReason: reason, decidedByUserId: other.userId });
    expect(JSON.parse(reviewed.auditPayload ?? "")).toMatchObject({ decision: "reject", reason });
    const fourth = await loadFacts("An authorized follow-up");
    const factCount = await db.memoryFact.count({ where: scope });
    const subsequent = await runMeetingCsvDistillationStage(admin, fourth.operationKey);
    expect(subsequent.rows).toMatchObject([{ distillation: { stage: "ready", created: 0, updated: 0, omitted: 1, reviewed: 1 } }]);
    expect(await db.memoryFact.count({ where: scope })).toBe(factCount);
    expect(await db.memoryDistillationCandidate.findMany({ where: scope })).toEqual([reviewed]);
    expect(JSON.stringify({ resumed, subsequent })).not.toContain(candidate.id);
    expect(JSON.stringify({ resumed, subsequent })).not.toContain(note);
  }, 60_000);

  it("recovers a provable legacy distillation selection and closes changed or unproven sources", async () => {
    const input = await command(meet(
      `Proven old meeting,${date},市场情况`,
      `Unproven old meeting,${date},市场情况`,
      `Source changed afterward,${date},市场情况`,
      `Legacy source reached the proof limit,${date},已经确认第一项备案。已经确认第二项说明。已经确认第三项资料。已经确认第四项检查。已经确认第五项范围。已经确认第六项交付。已经确认第七项安排。`,
    ));
    const imported = await importMeetingCsvRows(admin, input);
    expect(await runMeetingCsvDistillationStage(admin, input.operationKey)).toEqual(imported);
    const [, , changed] = imported.rows.flatMap(row => row.status === "created" ? [row.meetingRef] : []);
    await runMeetingCsvFactStage(admin, input.operationKey);
    const job = await db.importJob.findFirstOrThrow({ where: { workspaceId, operationKey: input.operationKey } });
    const phaseRows = { workspaceId, importJobId: job.id };
    const boundedProof = await db.importItem.findFirstOrThrow({ where: { ...phaseRows, externalType: "meeting_fact_links", externalId: "5" } });
    expect(readMeetingCsvFactLinksReceipt(boundedProof.normalizedPayload)?.sourceFacts).toHaveLength(6);
    expect(await db.importItem.deleteMany({ where: { ...phaseRows, externalType: "meeting_distillation", externalId: { in: ["2", "3", "5"] } } }))
      .toMatchObject({ count: 3 });
    expect(await db.importItem.deleteMany({ where: { ...phaseRows, externalType: "meeting_fact_links", externalId: "3" } }))
      .toMatchObject({ count: 1 });
    await db.meetingNote.update({ where: { meetingId: changed }, data: { summary: "An edited meeting note." } });
    const result = await runMeetingCsvDistillationStage(admin, input.operationKey);
    expect(result.rows).toMatchObject([
      { distillation: { stage: "ready", processed: 1, candidates: 0 } },
      { distillation: { stage: "scope_unproven", nextAction: "review_meeting_distillation_scope", processed: 0, candidates: 0 } },
      { distillation: { stage: "source_changed", processed: 0, candidates: 0 } },
      { distillation: { stage: "scope_unproven", nextAction: "review_meeting_distillation_scope", processed: 0, candidates: 0 } },
    ]);
    expect(await readMeetingCsvProgress(admin, input.operationKey)).toEqual(result);
    expect(await runMeetingCsvDistillationStage(admin, input.operationKey)).toEqual(result);
  }, 60_000);

  it("selects the same eight related objects from the ordinary and CSV meeting entries", async () => {
    const contacts = [];
    for (let rank = 1; rank <= 9; rank++) {
      contacts.push(await db.contact.create({ data: {
        workspaceId, name: `Related fact attendee ${rank}`, email: email(`p${rank}`),
      } }));
    }
    const input = await command(meet(
      `Meeting with nine linked attendees,${date},市场情况,"${contacts.map(contact => contact.email).join(";")}"`,
    ));
    const imported = await importMeetingCsvRows(admin, input);
    const [meetingId] = imported.rows.flatMap(row => row.status === "created" ? [row.meetingRef] : []);
    for (const rank of [5, 2, 9, 1, 8, 4, 6, 3, 7]) {
      const day = rank === 8 ? 7 : rank;
      await db.memoryFact.create({ data: {
        id: `z-related-fact-${10 - rank}-${suffix}`, workspaceId, objectType: "CONTACT", objectId: contacts[rank - 1].id,
        factType: "NEXT_STEP", title: "Recorded note evidence", content: `Recorded observation for attendee ${rank}`,
        sourceType: "MEETING_NOTE", sourceId: meetingId, status: "ACTIVE", createdAt: new Date(`2026-01-0${day}T09:00:00Z`),
      } });
    }
    await runMeetingCsvFactStage(admin, input.operationKey);
    const csv = await runMeetingCsvDistillationStage(admin, input.operationKey);
    expect(csv.rows).toMatchObject([{ distillation: { stage: "ready", objects: 8, processed: 8 } }]);
    const job = await db.importJob.findFirstOrThrow({ where: { workspaceId, operationKey: input.operationKey } });
    const receipt = await db.importItem.findFirstOrThrow({
      where: { workspaceId, importJobId: job.id, externalType: "meeting_distillation", externalId: "2" },
    });
    const expected = [1, 2, 3, 4, 5, 6, 8, 7].map(rank => ({ objectType: "CONTACT", objectId: contacts[rank - 1].id }));
    expect(readMeetingCsvDistillationReceipt(receipt.normalizedPayload)?.subjects.map(({ objectType, objectId }) => ({ objectType, objectId })))
      .toEqual(expected);
    const ordinaryWhere = { workspaceId, actionType: "MEMORY_DISTILLATION_CANDIDATES_SYNCED", sourcePage: "/meetings" };
    const prior = new Set((await db.auditLog.findMany({ where: ordinaryWhere, select: { id: true } })).map(event => event.id));
    await processMeetingMemory({
      workspaceId, meetingId, actorType: "USER", actorName: "Synthetic meeting owner", actorUserId: admin.userId,
      sourcePage: "/meetings", suppressEvolutionRefresh: true,
    });
    const ordinary = (await db.auditLog.findMany({ where: ordinaryWhere, select: { id: true, targetId: true } }))
      .filter(event => !prior.has(event.id)).map(event => event.targetId).sort();
    expect(ordinary).toEqual(expected.map(subject => `${subject.objectType}:${subject.objectId}`).sort());
    expect(await runMeetingCsvDistillationStage(admin, input.operationKey)).toEqual(csv);
    expect(await db.importItem.findUniqueOrThrow({ where: { id: receipt.id } })).toEqual(receipt);
  }, 60_000);

  it("repairs a failed rule briefing with the original clock and preserves an existing summary", async () => {
    const input = await command(meet(
      `Existing ordinary snapshot,${date},市场情况`,
      `Failed snapshot commit,${date},已经核对资料📆。`,
      `Original note changed,${date},市场情况`,
      `Snapshot link belongs to another meeting,${date},市场情况`,
    ));
    const imported = await importMeetingCsvRows(admin, input);
    const refs = imported.rows.flatMap(row => row.status === "created" ? [row.meetingRef] : []);
    const [existing, failed, changed, wrongLink] = refs;
    expect(await runMeetingCsvBriefingStage(admin, input.operationKey)).toEqual(imported);
    await prepareSuggestionStage(input.operationKey);
    await runMeetingCsvSummaryStage(admin, input.operationKey);
    const actor = { workspaceId, actorUserId: admin.userId, actorName: "Synthetic meeting owner", actorType: "USER", sourcePage: "/meetings" } as const;
    const original = await generateMeetingBriefingSnapshot({ ...actor, meetingId: existing });
    const previousSnapshot = await db.briefingSnapshot.findUniqueOrThrow({ where: { id: original.snapshot.id } });
    expect(original.payload.generationMode).toBe("fallback");
    const dueDate = new Date(Date.now() + 48 * 60 * 60_000);
    const commitment = await createCommitment({
      ...actor, suppressEvolutionRefresh: true, sourceType: "MEETING_NOTE", sourceId: failed,
      relatedMeetingId: failed, title: "Scheduled follow-up on the original calendar", commitmentText: "Confirm the scheduled follow-up",
      dueDate,
    });
    await db.meetingNote.update({ where: { meetingId: changed }, data: { summary: "Source was deliberately changed." } });
    await db.meeting.update({ where: { id: wrongLink }, data: { briefingSnapshotId: original.snapshot.id } });
    const item = await db.importItem.findFirstOrThrow({ where: { workspaceId, externalType: "meeting", mappedObjectId: failed } });
    const snapshotScope = { workspaceId, objectType: "MEETING", objectId: { in: refs } } as const;
    const audit = { workspaceId, actionType: "MEETING_CSV_BRIEFING_STAGED" };
    const event = { workspaceId, eventName: "meeting_csv_briefing_staged" };
    const beforeLogs = await Promise.all([db.auditLog.count({ where: audit }), db.eventLog.count({ where: event })]);
    await expect(runMeetingCsvBriefingStage(other, input.operationKey)).rejects.toMatchObject({ code: "not_found" });
    await expect(runMeetingCsvBriefingStage(viewer, input.operationKey)).rejects.toMatchObject({ code: "forbidden" });
    await db.$executeRawUnsafe(`ALTER TABLE \`EventLog\` ADD CONSTRAINT \`csv_meeting_briefing_event_test\`
      CHECK (eventName <> 'meeting_csv_briefing_staged' OR targetId <> '${item.id}')`);
    try {
      const partial = await runMeetingCsvBriefingStage(admin, input.operationKey);
      expect(partial.rows).toMatchObject([
        { briefing: { stage: "ready", disposition: "preserved", briefingRef: original.snapshot.id } },
        { briefing: { stage: "failed" } },
        { briefing: { stage: "source_changed" } },
        { briefing: { stage: "link_unproven", nextAction: "review_meeting_briefing" } },
      ]);
      expect(await db.briefingSnapshot.findMany({ where: snapshotScope })).toEqual([previousSnapshot]);
      expect(await db.meeting.findUniqueOrThrow({ where: { id: failed } })).toMatchObject({ briefingSnapshotId: null });
      expect(await readMeetingCsvProgress(admin, input.operationKey)).toEqual(partial);
      expect(await Promise.all([db.auditLog.count({ where: audit }), db.eventLog.count({ where: event })])).toEqual(beforeLogs.map(count => count + 1));
    } finally {
      await db.$executeRawUnsafe("ALTER TABLE `EventLog` DROP CHECK `csv_meeting_briefing_event_test`");
    }
    const memberWhere = { workspaceId_userId: { workspaceId, userId: admin.userId } };
    await db.membership.update({ where: memberWhere, data: { role: "MEMBER" } });
    try {
      await expect(runMeetingCsvBriefingStage(admin, input.operationKey)).rejects.toMatchObject({ code: "forbidden" });
      expect(await db.briefingSnapshot.count({ where: snapshotScope })).toBe(1);
    } finally {
      await db.membership.update({ where: memberWhere, data: { role: "ADMIN" } });
    }
    const job = await db.importJob.findFirstOrThrow({ where: { workspaceId, operationKey: input.operationKey } });
    const clockWhere = { workspaceId, importJobId: job.id, externalType: "meeting_briefing", externalId: "clock" };
    const clock = await db.importItem.findFirstOrThrow({ where: clockWhere });
    expect(Date.parse(clock.normalizedPayload ?? "")).toBeLessThan(dueDate.getTime());
    const future = new Date(dueDate.getTime() + 24 * 60 * 60_000).toISOString();
    const resumed = await inTimezone("Asia/Shanghai", "briefing", admin, { operationKey: input.operationKey }, future);
    const snapshot = await db.briefingSnapshot.findFirstOrThrow({ where: { ...snapshotScope, objectId: failed } });
    expect(resumed).toMatchObject({ rows: [
      { briefing: { stage: "ready", disposition: "preserved", briefingRef: original.snapshot.id } },
      { briefing: { stage: "ready", disposition: "created", briefingRef: snapshot.id } },
      { briefing: { stage: "source_changed" } },
      { briefing: { stage: "link_unproven" } },
    ] });
    expect(JSON.parse(snapshot.content)).toMatchObject({
      generationMode: "fallback", openCommitments: expect.arrayContaining([expect.objectContaining({ id: commitment.id, status: "OPEN" })]),
    });
    expect(JSON.parse(snapshot.sourceCommitmentIds ?? "")).toContain(commitment.id);
    expect(await db.meeting.findUniqueOrThrow({ where: { id: failed } })).toMatchObject({ briefingSnapshotId: snapshot.id });
    expect(await db.importItem.findFirstOrThrow({ where: clockWhere })).toEqual(clock);
    expect(await Promise.all([
      db.usageLedger.count({ where: { workspaceId, usageType: "BRIEFING_GENERATION" } }),
      db.lLMWorkflowOperation.count({ where: { workspaceId, kind: "briefing" } }),
      db.lLMSpendLedgerEntry.count({ where: { workspaceId } }),
      db.modelEgressReceipt.count({ where: { workspaceId } }),
    ])).toEqual([0, 0, 0, 0]);
    expect(await inTimezone("UTC", "briefing", admin, { operationKey: input.operationKey }, future)).toEqual(resumed);
    expect(await generateMeetingBriefingSnapshot({ ...actor, meetingId: failed })).toMatchObject({ snapshot: { id: snapshot.id }, usageReceipt: null });
    expect(await db.briefingSnapshot.count({ where: snapshotScope })).toBe(2);
    expect(await Promise.all([db.auditLog.count({ where: audit }), db.eventLog.count({ where: event })])).toEqual(beforeLogs.map(count => count + 2));
  }, 60_000);

  it("reuses one active snapshot when the ordinary meeting opens during CSV briefing", async () => {
    const actor = { workspaceId, actorUserId: admin.userId, actorName: "Synthetic meeting owner", actorType: "USER", sourcePage: "/meetings" } as const;
    const input = await command(meet(`Concurrent briefing, ${date},市场情况`));
    const imported = await importMeetingCsvRows(admin, input);
    const [meetingId] = imported.rows.flatMap(row => row.status === "created" ? [row.meetingRef] : []);
    await prepareSuggestionStage(input.operationKey);
    await runMeetingCsvSummaryStage(admin, input.operationKey);
    const [csv, ordinary] = await Promise.all([
      runMeetingCsvBriefingStage(admin, input.operationKey),
      generateMeetingBriefingSnapshot({ ...actor, meetingId }),
    ]);
    const open = await db.briefingSnapshot.findMany({ where: {
      workspaceId, objectType: "MEETING", objectId: meetingId, snapshotType: "pre_meeting_brief", expiresAt: null,
    } });
    expect(open).toHaveLength(1);
    expect(open[0].id).toBe(ordinary.snapshot.id);
    expect(csv.rows).toMatchObject([{ briefing: { stage: "ready", briefingRef: ordinary.snapshot.id } }]);
    expect(await db.meeting.findUniqueOrThrow({ where: { id: meetingId } })).toMatchObject({ briefingSnapshotId: ordinary.snapshot.id });
    const refreshed = await generateMeetingBriefingSnapshot({ ...actor, meetingId, force: true });
    expect(refreshed.snapshot).toMatchObject({
      version: open[0].version + 1,
      sourceFactIds: open[0].sourceFactIds,
      sourceCommitmentIds: open[0].sourceCommitmentIds,
      sourceBlockerIds: open[0].sourceBlockerIds,
    });
    const previous = JSON.parse(open[0].content);
    expect(refreshed.payload).toMatchObject({
      summary: previous.summary,
      recentFacts: previous.recentFacts,
      recommendedQuestions: previous.recommendedQuestions,
      recommendedNextSteps: previous.recommendedNextSteps,
    });
    expect(await runMeetingCsvBriefingStage(admin, input.operationKey)).toEqual(csv);
    expect(await db.meeting.findUniqueOrThrow({ where: { id: meetingId } })).toMatchObject({ briefingSnapshotId: refreshed.snapshot.id });
    expect(await db.briefingSnapshot.findUniqueOrThrow({ where: { id: open[0].id } })).toMatchObject({ expiresAt: expect.any(Date) });
  }, 60_000);
  it("settles a fully staged original job once and rolls back a failed usage write", async () => {
    const input = await command(meet(
      `Ready for settlement,${date},Market update`,
      `,${date},A row with a permanent validation error`,
    ));
    const imported = await importMeetingCsvRows(admin, input);
    const [meetingId] = imported.rows.flatMap(row => row.status === "created" ? [row.meetingRef] : []);
    const job = await db.importJob.findFirstOrThrow({ where: { workspaceId, operationKey: input.operationKey } });
    const billing = { workspaceId, operationKey: `meeting-csv:${job.id}` };
    const audit = { workspaceId, targetId: job.id, actionType: "CSV_IMPORT_COMPLETED" };
    const event = { workspaceId, targetId: job.id, eventName: "csv_import_completed" };
    const completions = () => Promise.all([
      db.usageLedger.count({ where: billing }), db.auditLog.count({ where: audit }), db.eventLog.count({ where: event }),
    ]);
    expect(await settleMeetingCsvImport(admin, input.operationKey)).toEqual(imported);
    await expect(settleMeetingCsvImport(external, input.operationKey)).rejects.toMatchObject({ code: "not_found" });
    await expect(settleMeetingCsvImport(other, input.operationKey)).rejects.toMatchObject({ code: "not_found" });
    await prepareSettlementStage(input.operationKey);
    expect(await settleMeetingCsvImport(admin, input.operationKey)).toMatchObject({ state: "in_progress" });
    expect(await completions()).toEqual([0, 0, 0]);
    const staged = await runMeetingCsvBriefingStage(admin, input.operationKey);
    expect(staged.rows).toMatchObject([{
      status: "created", memoryStage: "facts_ready", blockers: { stage: "ready" }, commitments: { stage: "ready" },
      timeline: { stage: "ready" }, suggestions: { stage: "ready" }, summary: { stage: "ready" },
      factLinks: { stage: "ready" }, activity: { stage: "ready" }, distillation: { stage: "ready" }, briefing: { stage: "ready" },
    }, { status: "failed", error: "missing_title" }]);

    const member = { workspaceId_userId: { workspaceId, userId: admin.userId } };
    await db.membership.update({ where: member, data: { role: "MEMBER" } });
    try {
      await expect(settleMeetingCsvImport(admin, input.operationKey)).rejects.toMatchObject({ code: "forbidden" });
      expect(await completions()).toEqual([0, 0, 0]);
    } finally {
      await db.membership.update({ where: member, data: { role: "ADMIN" } });
    }

    const before = await db.importJob.findUniqueOrThrow({ where: { id: job.id } });
    await db.$executeRawUnsafe(`ALTER TABLE \`UsageLedger\` ADD CONSTRAINT \`csv_meeting_usage_test\`
      CHECK (operationKey <> '${billing.operationKey}')`);
    try {
      await expect(settleMeetingCsvImport(admin, input.operationKey)).rejects.toThrow();
      expect(await completions()).toEqual([0, 0, 0]);
      expect(await db.importJob.findUniqueOrThrow({ where: { id: job.id } })).toEqual(before);
      expect(await readMeetingCsvProgress(admin, input.operationKey)).toEqual(staged);
    } finally {
      await db.$executeRawUnsafe("ALTER TABLE `UsageLedger` DROP CHECK `csv_meeting_usage_test`");
    }

    const parallel = await Promise.all(Array.from({ length: 3 }, () => settleMeetingCsvImport(admin, input.operationKey)));
    const finished = { ...staged, state: "partial", memoryPending: 0 };
    expect(parallel).toEqual([finished, finished, finished]);
    expect(await completions()).toEqual([1, 1, 1]);
    const settledJob = await db.importJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(settledJob).toMatchObject({ status: "COMPLETED_WITH_WARNINGS", successRecords: 1, failedRecords: 1, finishedAt: expect.any(Date) });
    expect(await db.usageLedger.findFirstOrThrow({ where: billing })).toMatchObject({
      userId: admin.userId, usageType: "CRM_IMPORT", quantity: 1, sourcePage: "/imports",
    });
    expect(await importMeetingCsvRows(admin, input)).toEqual(finished);
    expect(await settleMeetingCsvImport(admin, input.operationKey)).toEqual(finished);
    expect(await readMeetingCsvProgress(admin, input.operationKey)).toEqual(finished);
    expect(await db.importJob.findUniqueOrThrow({ where: { id: job.id } })).toEqual(settledJob);
    expect(await db.meeting.count({ where: { workspaceId, id: meetingId } })).toBe(1);
    expect(await completions()).toEqual([1, 1, 1]);
  }, 60_000);

  it("records one completed import when every original row failed validation", async () => {
    const input = await command(meet(`,${date},Missing title`, `Bad date,invalid,Invalid date detail`));
    const staged = await importMeetingCsvRows(admin, input);
    const job = await db.importJob.findFirstOrThrow({ where: { workspaceId, operationKey: input.operationKey } });
    const billing = { workspaceId, operationKey: `meeting-csv:${job.id}` };
    expect(await db.usageLedger.count({ where: billing })).toBe(0);
    expect(staged).toMatchObject({ state: "partial", created: 0, failed: 2, rows: [
      { status: "failed", error: "missing_title" }, { status: "failed", error: "invalid_date" },
    ] });
    expect(await settleMeetingCsvImport(admin, input.operationKey)).toEqual(staged);
    const settled = await db.importJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(settled).toMatchObject({ status: "COMPLETED_WITH_WARNINGS", successRecords: 0, failedRecords: 2, finishedAt: expect.any(Date) });
    expect(await settleMeetingCsvImport(admin, input.operationKey)).toEqual(staged);
    expect(await importMeetingCsvRows(admin, input)).toEqual(staged);
    const receipts = await db.importItem.findMany({ where: { workspaceId, importJobId: job.id }, orderBy: { id: "asc" } });
    expect(await runMeetingCsvFactStage(admin, input.operationKey)).toEqual(staged);
    expect(await runMeetingCsvCommitmentStage(admin, input.operationKey)).toEqual(staged);
    expect(await runMeetingCsvBriefingStage(admin, input.operationKey)).toEqual(staged);
    expect(await db.importJob.findUniqueOrThrow({ where: { id: job.id } })).toEqual(settled);
    expect(await db.importItem.findMany({ where: { workspaceId, importJobId: job.id }, orderBy: { id: "asc" } })).toEqual(receipts);
    expect(await db.usageLedger.count({ where: { ...billing, usageType: "CRM_IMPORT", quantity: 1 } })).toBe(1);
  }, 60_000);

  it("does not settle an unproven stage and completes a fresh all-success job", async () => {
    const input = await command(meet(`Single successful row,${date},Market update`));
    await importMeetingCsvRows(admin, input);
    await prepareSettlementStage(input.operationKey);
    const staged = await runMeetingCsvBriefingStage(admin, input.operationKey);
    const job = await db.importJob.findFirstOrThrow({ where: { workspaceId, operationKey: input.operationKey } });
    const where = { workspaceId, importJobId: job.id, externalType: "meeting_briefing", externalId: "2" };
    const briefing = await db.importItem.findFirstOrThrow({ where });
    await db.importItem.updateMany({ where, data: { normalizedPayload: JSON.stringify({ stage: "link_unproven" }) } });
    try {
      expect(await settleMeetingCsvImport(admin, input.operationKey)).toMatchObject({
        state: "in_progress", memoryPending: 1, rows: [{ briefing: { stage: "link_unproven", nextAction: "review_meeting_briefing" } }],
      });
      expect(await db.usageLedger.count({ where: { workspaceId, operationKey: `meeting-csv:${job.id}` } })).toBe(0);
    } finally {
      await db.importItem.updateMany({ where, data: { normalizedPayload: briefing.normalizedPayload } });
    }
    const finished = { ...staged, state: "complete", memoryPending: 0 };
    expect(await settleMeetingCsvImport(admin, input.operationKey)).toEqual(finished);
    expect(await importMeetingCsvRows(admin, input)).toEqual(finished);
    expect(await db.importJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({
      status: "COMPLETED", successRecords: 1, failedRecords: 0, finishedAt: expect.any(Date),
    });
  }, 60_000);
  it("keeps an unknown base write failure resumable without charging", async () => {
    const input = await command(meet(`Transient settlement fixture,${date},Market update`));
    await db.$executeRawUnsafe("ALTER TABLE `Meeting` ADD CONSTRAINT `csv_meeting_settle_retry_test` CHECK (title <> 'Transient settlement fixture')");
    try {
      expect(await importMeetingCsvRows(admin, input)).toMatchObject({ failed: 1, rows: [{ status: "failed", error: "row_failed" }] });
      expect(await settleMeetingCsvImport(admin, input.operationKey)).toMatchObject({ state: "in_progress", failed: 1 });
      const job = await db.importJob.findFirstOrThrow({ where: { workspaceId, operationKey: input.operationKey } });
      expect(job).toMatchObject({ status: "RUNNING", finishedAt: null });
      expect(await db.usageLedger.count({ where: { workspaceId, operationKey: `meeting-csv:${job.id}` } })).toBe(0);
    } finally {
      await db.$executeRawUnsafe("ALTER TABLE `Meeting` DROP CHECK `csv_meeting_settle_retry_test`");
    }
    expect(await importMeetingCsvRows(admin, input)).toMatchObject({ state: "in_progress", created: 1, failed: 0 });
    await prepareSettlementStage(input.operationKey);
    await runMeetingCsvBriefingStage(admin, input.operationKey);
    expect(await settleMeetingCsvImport(admin, input.operationKey)).toMatchObject({ state: "complete", created: 1, failed: 0 });
  }, 60_000);
  it("uses the website preview, original operation and settled meeting receipt", async () => {
    await expect(workspaceCsvBrowserStateAction("meetings")).resolves.toEqual({ ok: true, enabled: false });
    vi.stubEnv("HELM_MEETING_CSV_WEB_IMPORT", "1");
    web.sessionKey = randomUUID();
    const session = await db.authSession.create({ data: {
      userId: operator.userId, activeWorkspaceId: workspaceId, providerType: "PASSWORD",
      sessionKeyHash: createHash("sha256").update(web.sessionKey).digest("hex"),
      expiresAt: new Date(Date.now() + 600_000),
    } });
    try {
      const csvText = meet(`Website meeting,${date},Synthetic meeting note`, `,${date},Missing title`);
      const mapping = { title: "title", date: "date", notes: "notes" };
      const input = { type: "meetings", csvText, mapping, locale: "en-US" } as const;
      const before = await counts();
      const preview = await previewCsvImportAction(input);
      if (!preview.preview || !("contentHash" in preview.preview)) throw new Error("Expected the durable meeting preview");
      const { contentHash: expectedHash, recoveryScope: expectedScope } = preview.preview;
      const operationKey = `meeting-csv:${randomUUID()}`;
      const submission = { ...input, operationKey, expectedHash, expectedScope };
      expect(await counts()).toEqual(before);
      expect(await runCsvImportAction({ ...submission, expectedHash: "a".repeat(64) })).toMatchObject({ ok: false });
      expect(await counts()).toEqual(before);
      const completed = await runCsvImportAction(submission);
      expect(completed).toMatchObject({
        ok: true, result: { importedCount: 1, failedCount: 1 },
        meetingReceipt: { state: "partial", memoryPending: 0, rows: [
          { status: "created", summary: { stage: "ready" }, briefing: { stage: "ready" } },
          { status: "failed", error: "missing_title" },
        ] },
      });
      const finished = await counts();
      expect(finished[0]).toBe(before[0] + 1);
      expect(finished[6]).toBe(before[6] + 1);
      expect(await workspaceCsvBrowserStateAction("meetings", operationKey)).toMatchObject({ ok: true, state: "partial" });
      expect(await runCsvImportAction(submission)).toEqual(completed);
      expect(await counts()).toEqual(finished);
      await db.authSession.update({ where: { id: session.id }, data: { revokedAt: new Date() } });
      expect(await workspaceCsvBrowserStateAction("meetings", operationKey)).toEqual({ ok: false });
    } finally {
      web.sessionKey = "";
      vi.unstubAllEnvs();
    }
  }, 60_000);
  it("audits a scoped operator's meeting CSV refusal only in the supplied transaction", async () => {
    enableBusinessActionChannel(Object.values(MEETING_CSV_ROUTES));
    const privateClient = new PrismaClient({ datasourceUrl: databaseUrl, log: [] });
    try {
      const workspaceId = await createBusinessWorkspace("meeting-preparation-refusal-" + suffix, Object.values(MEETING_CSV_CAPABILITIES));
      const now = await databaseNow();
      const operator = await addBusinessMember(workspaceId, email("preparation-operator"), "OPERATOR", now);
      const approver = await addBusinessMember(workspaceId, email("preparation-approver"), "OWNER", now);
      const writer = await claimBusinessAccessToken(operator, approver, [MEETING_CSV_CAPABILITIES.import], now);
      const previewMember = await addBusinessMember(workspaceId, email("preparation-previewer"), "ADMIN", now);
      const previewer = await claimBusinessAccessToken(previewMember, approver, [MEETING_CSV_CAPABILITIES.preview], now);
      const endpoint = "https://site.example.test/api/imports/csv/meetings";
      const request = (url: string, accessToken: string, body: object) => new Request(url, {
        method: "POST", body: JSON.stringify(body),
        headers: { "content-type": "application/json", authorization: `Bearer ${accessToken}` },
      });
      const csvText = meet(`Synthetic refusal,${date},Synthetic notes`);
      const preview = await meetingPreviewRoute(request(endpoint + "/preview", previewer.accessToken, { csvText }));
      expect(preview.status).toBe(200);
      const { contentHash: expectedHash } = await preview.json();
      expect(expectedHash).toMatch(/^[a-f0-9]{64}$/);
      const submission = request(endpoint, writer.accessToken, { csvText, operationKey: randomUUID(), expectedHash });
      const auditWhere = {
        workspaceId, targetId: writer.connectionId, actionType: "BUSINESS_ACTION_CALL_REFUSED",
      };
      const businessCounts = (client: Prisma.TransactionClient) => Promise.all([
        client.importSource.count({ where: { workspaceId } }),
        client.importJob.count({ where: { workspaceId } }),
        client.importItem.count({ where: { workspaceId } }),
        client.meeting.count({ where: { workspaceId } }),
        client.usageLedger.count({ where: { workspaceId, usageType: "CRM_IMPORT" } }),
      ]);
      const before = await businessCounts(db);
      expect(await db.auditLog.count({ where: auditWhere })).toBe(0);
      const rollback = new Error("roll back the refusal fixture");
      await expect(privateClient.$transaction(async tx => {
        const refused = await prepareMeetingCsvForService(submission, { channel: "cli", client: tx });
        if (refused.ok) throw new Error("Meeting CSV preparation admitted the operator.");
        expect(refused.response.status).toBe(403);
        expect(await refused.response.json()).toEqual({ error: { code: "route_not_allowed" } });

        // The default client cannot see an audit written in this transaction.
        expect(await db.auditLog.count({ where: auditWhere })).toBe(0);
        const rows = await tx.auditLog.findMany({ where: auditWhere, select: { targetType: true, userId: true, payload: true } });
        expect(rows).toEqual([{ targetType: "MemberAgentConnection", userId: operator.actor.userId, payload: expect.any(String) }]);
        expect(JSON.parse(rows[0]?.payload ?? "null")).toEqual({
          code: "role_refused", route: MEETING_CSV_ROUTES.import, capability: MEETING_CSV_CAPABILITIES.import,
        });
        expect(await businessCounts(tx)).toEqual(before);
        throw rollback;
      }, { timeout: 15_000 })).rejects.toBe(rollback);
      expect(await db.auditLog.count({ where: auditWhere })).toBe(0);
      expect(await businessCounts(db)).toEqual(before);
    } finally {
      await privateClient.$disconnect();
      vi.unstubAllEnvs();
    }
  }, 60_000);

  it("registers separate terminal authority and verifies the receipt against the original content hash", async () => {
    enableBusinessActionChannel(Object.values(MEETING_CSV_ROUTES));
    const main = await createBusinessWorkspace("meeting-terminal-" + suffix, Object.values(MEETING_CSV_CAPABILITIES));
    const elsewhere = await createBusinessWorkspace("other-meeting-terminal-" + suffix, Object.values(MEETING_CSV_CAPABILITIES));
    const now = await databaseNow();
    try {
      const member = await addBusinessMember(main, email("terminal"), "ADMIN", now);
      const approver = await addBusinessMember(main, email("terminal-approver"), "OWNER", now);
      const other = await addBusinessMember(elsewhere, email("terminal-other"), "ADMIN", now);
      const otherApprover = await addBusinessMember(elsewhere, email("terminal-other-approver"), "OWNER", now);
      const preview = await claimBusinessAccessToken(member, approver, [MEETING_CSV_CAPABILITIES.preview], now);
      const writer = await claimBusinessAccessToken(member, approver, [MEETING_CSV_CAPABILITIES.import], now);
      const reader = await claimBusinessAccessToken(member, approver, [MEETING_CSV_CAPABILITIES.result], now);
      const otherUser = await claimBusinessAccessToken(approver, member, [MEETING_CSV_CAPABILITIES.result], now);
      const foreignReader = await claimBusinessAccessToken(other, otherApprover, [MEETING_CSV_CAPABILITIES.result], now);
      const endpoint = "http://127.0.0.1/api/imports/csv/meetings";
      const request = (token: string | null, path: string, input?: object, headers: Record<string, string> = {}) =>
        new Request(endpoint + path, {
          ...(input && { method: "POST", body: JSON.stringify(input) }),
          headers: { ...headers, ...(token && { authorization: `Bearer ${token}` }), ...(input && { "content-type": "application/json" }) },
        });
      const csvText = meet(`Terminal confidential fixture,${date},Market update`);
      const previewInput = { csvText };
      vi.stubEnv("HELM_BUSINESS_ACTION_ROUTES", "");
      expect((await meetingPreviewRoute(request(preview.accessToken, "/preview", previewInput))).status).toBe(404);
      enableBusinessActionChannel(Object.values(MEETING_CSV_ROUTES));
      expect((await meetingPreviewRoute(request(null, "/preview", previewInput))).status).toBe(404);
      expect((await meetingPreviewRoute(request(writer.accessToken, "/preview", previewInput))).status).toBe(403);
      const prepared = await meetingPreviewRoute(request(preview.accessToken, "/preview", previewInput));
      expect(prepared.status).toBe(200);
      const { contentHash } = await prepared.json();
      const operationKey = randomUUID();
      const command = { csvText, operationKey, expectedHash: contentHash };
      const privateUrl = process.env.CSV_PREPARATION_TEST_READ_URL;
      const readerClient = privateUrl ? new PrismaClient({ datasourceUrl: privateUrl, log: [] }) : db;
      try {
        const access = { channel: "cli" as const, client: readerClient };
        const ready = await prepareMeetingCsvForService(request(writer.accessToken, "", command), access);
        expect(ready.ok).toBe(true);
        if (!ready.ok) throw new Error("Preparation refused");
        expect(ready).toMatchObject({ operationKey, contentHash, proof: { channel: "cli", workspaceId: main,
          userId: member.actor.userId, audience: "https://site.example.test/business-actions" } });
        expect(Object.values(ready.proof)).not.toContain(writer.accessToken);
        expect(ready.rowBinding).toEqual({ version: 1, rows: [{ rowNumber: 2, digest: expect.stringMatching(/^[a-f0-9]{64}$/) }] });
        expect(JSON.stringify(ready.rowBinding)).not.toContain("Terminal confidential fixture");

        const dedicated = await prepareDedicatedMeetingCsvForServiceV2(request(writer.accessToken, "", command), access);
        expect(dedicated).toEqual(await prepareMeetingCsvForServiceV2(request(writer.accessToken, "", command), access));
        const audit = vi.fn(async () => {});
        const persistedRefusals = () => db.auditLog.count({
          where: { workspaceId: main, actionType: "BUSINESS_ACTION_CALL_REFUSED" },
        });
        const beforeDedicated = await persistedRefusals();
        const privateRefused = await prepareDedicatedMeetingCsvForServiceV2(request(preview.accessToken, "", command), access, audit);
        expect(privateRefused.ok ? null : privateRefused.response.status).toBe(403);
        expect(audit).toHaveBeenCalledExactlyOnceWith({
          workspaceId: main, userId: member.actor.userId, connectionId: preview.connectionId,
          route: MEETING_CSV_ROUTES.import, capability: MEETING_CSV_CAPABILITIES.import, code: "scope_missing",
        });
        expect(await persistedRefusals()).toBe(beforeDedicated);
        const withoutSink = await prepareDedicatedMeetingCsvForServiceV2(request(preview.accessToken, "", command), access);
        expect(withoutSink.ok ? null : withoutSink.response.status).toBe(403);
        expect(await persistedRefusals()).toBe(beforeDedicated);

        for (const invalid of [
          request(preview.accessToken, "", command),
          request(reader.accessToken, "", command),
          request(writer.accessToken, "", { ...command, workspaceId: elsewhere }),
          request(writer.accessToken, "", command, { cookie: `${SESSION_ID_COOKIE}=mixed` }),
          request(writer.accessToken, "", { ...command, expectedHash: "0".repeat(64) }),
        ]) {
          const refused = await prepareMeetingCsvForService(invalid, access);
          expect(refused.ok).toBe(false);
          if (!refused.ok) {
            const payload = await refused.response.text();
            for (const privateValue of [writer.accessToken, preview.accessToken, reader.accessToken, csvText, ready.proof.digest]) {
              expect(payload).not.toContain(privateValue);
            }
          }
        }
        vi.stubEnv("HELM_BUSINESS_ACTION_RESOURCE", "https://other.example.test/business-actions");
        expect((await prepareMeetingCsvForService(request(writer.accessToken, "", command), access)).ok).toBe(false);
        enableBusinessActionChannel(Object.values(MEETING_CSV_ROUTES));
      } finally {
        if (readerClient !== db) await readerClient.$disconnect();
      }
      const query = `?operationKey=${operationKey}`;
      expect((await meetingApplyRoute(request(preview.accessToken, "", command))).status).toBe(403);
      expect((await meetingApplyRoute(request(reader.accessToken, "", command))).status).toBe(403);
      expect((await meetingResultRoute(request(writer.accessToken, query))).status).toBe(403);
      expect(await db.importJob.count({ where: { workspaceId: main } })).toBe(0);
      const applied = await meetingApplyRoute(request(writer.accessToken, "", command));
      expect(applied.status).toBe(200);
      expect(applied.headers.get("cache-control")).toBe("no-store");
      const receipt = await applied.json();
      expect(receipt).toMatchObject({ state: "complete", created: 1, memoryPending: 0, rows: [
        { status: "created", meetingRef: expect.any(String), briefing: { stage: "ready", briefingRef: expect.any(String) } },
      ] });
      expect(JSON.stringify(receipt)).not.toContain("Terminal confidential fixture");
      expect(JSON.stringify(receipt)).not.toContain("Market update");
      const lookup = (token: string, hash?: string) => meetingResultRoute(request(token, query, undefined,
        hash === undefined ? {} : { "x-import-expected-hash": hash }));
      const ordinary = await lookup(reader.accessToken);
      expect(ordinary.headers.get("x-import-hash-verified")).toBeNull();
      expect(await ordinary.json()).toEqual(receipt);
      for (const [token, digest, status] of [
        [reader.accessToken, "different", 400], [reader.accessToken, "f".repeat(64), 409],
        [foreignReader.accessToken, contentHash, 404], [otherUser.accessToken, contentHash, 404],
      ] as const) {
        const refused = await lookup(token, digest);
        expect(refused.status).toBe(status);
        expect(refused.headers.get("x-import-hash-verified")).toBeNull();
      }
      const verified = await lookup(reader.accessToken, contentHash);
      expect(verified.headers.get("x-import-hash-verified")).toBe("1");
      expect(verified.headers.get("cache-control")).toBe("no-store");
      expect(await verified.json()).toEqual(receipt);
      // Each successful read leaves one fixed-field audit row; refused, conflicting and foreign lookups leave none.
      const readAudits = await db.auditLog.findMany({
        where: { actionType: "BUSINESS_ACTION_READ_SUCCEEDED", targetId: { in: [
          reader.connectionId, writer.connectionId, otherUser.connectionId, foreignReader.connectionId,
        ] } },
        select: { workspaceId: true, userId: true, targetId: true, payload: true, relatedObjectId: true },
      });
      const readRow = {
        workspaceId: main, userId: member.actor.userId, targetId: reader.connectionId, relatedObjectId: null,
        payload: { route: MEETING_CSV_ROUTES.result, capability: MEETING_CSV_CAPABILITIES.result },
      };
      expect(readAudits.map(({ payload, ...row }) => ({ ...row, payload: JSON.parse(payload ?? "null") as unknown })))
        .toEqual([readRow, readRow]);
      for (const value of [operationKey, contentHash]) expect(JSON.stringify(readAudits)).not.toContain(value);
      expect(await (await meetingApplyRoute(request(writer.accessToken, "", command))).json()).toEqual(receipt);
      expect(await db.auditLog.count({ where: { workspaceId: main, actionType: "CSV_IMPORT_COMPLETED" } })).toBe(1);
      await revokeMemberAgentConnection({ workspaceId: main, connectionId: reader.connectionId, actor: member.actor });
      const revoked = await lookup(reader.accessToken, contentHash);
      expect(revoked.status).toBe(401);
      expect(revoked.headers.get("x-import-hash-verified")).toBeNull();
      expect(await db.usageLedger.count({ where: { workspaceId: main, usageType: "CRM_IMPORT" } })).toBe(1);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);
});
