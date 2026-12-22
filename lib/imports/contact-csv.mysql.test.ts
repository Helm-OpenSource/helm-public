import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { WorkspaceRole } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GET as resultRoute, POST as importRoute } from "@/app/api/imports/csv/contacts/route";
import { POST as previewRoute } from "@/app/api/imports/csv/contacts/preview/route";
import { contactCsvBrowserStateAction, previewCsvImportAction, runCsvImportAction } from "@/features/imports/actions";
import { getCrmImportData, getImportJobDetail } from "@/features/imports/queries";
import { getSettingsData } from "@/features/settings/queries";
import { writeAuditLog } from "@/lib/audit";
import { getCurrentWorkspaceSession, getSessionId } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { addBusinessMember, claimBusinessAccessToken, createBusinessWorkspace, databaseNow, enableBusinessActionChannel,
  type FixtureMember } from "@/lib/ai-device/business-action.mysql-test-fixtures";
import { rerunImportWarmup } from "@/lib/imports/crm-entry.service";
import { CONTACT_CSV_CAPABILITIES, CONTACT_CSV_ROUTES } from "@/lib/ai-device/business-action-caller";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/audit", async importOriginal => {
  const actual = await importOriginal<typeof import("@/lib/audit")>();
  return { ...actual, writeAuditLog: vi.fn(actual.writeAuditLog) };
});
vi.mock("@/lib/auth/session", async importOriginal => {
  const sessionModule = await importOriginal<typeof import("@/lib/auth/session")>();
  return {
    ...sessionModule, getCurrentWorkspaceSession: vi.fn(sessionModule.getCurrentWorkspaceSession),
    getSessionId: vi.fn(sessionModule.getSessionId),
  };
});

const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
if (process.env.CONTACT_CSV_MYSQL_REQUIRED === "1" && (!databaseUrl || databaseUrl !== process.env.DATABASE_URL)) {
  throw new Error("The contact CSV suite requires its migrated MySQL database.");
}

it("runs the contact CSV suite against the migrated MySQL database on labeled pull requests", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  const job = workflow.match(/^  caio-access-gateway-mysql:[\s\S]+?(?=^  [\w-]+:)/m)?.[0] ?? "";
  expect(job).toContain("contains(github.event.pull_request.labels.*.name, 'ci:required-checks')");
  expect(job).not.toContain("head_ref");
  const migration = job.indexOf("prisma/setup-db.ts prepare");
  const suite = job.indexOf("lib/imports/contact-csv.mysql.test.ts");
  expect(migration).toBeGreaterThan(0);
  expect(suite).toBeGreaterThan(migration);
  expect(job).toContain("CONTACT_CSV_MYSQL_REQUIRED: '1'");
  expect(job).toContain('export MEMBER_MCP_DATABASE_URL="${DATABASE_URL:?}"');
});
const capabilities = Object.values(CONTACT_CSV_CAPABILITIES);
const routes = Object.values(CONTACT_CSV_ROUTES);
const url = "https://site.example.test/api/imports/csv/contacts";
const headers = (credential: string) => ({ Authorization: `Bearer ${credential}`, "Content-Type": "application/json" });
const post = (credential: string, input: object, preview = false) =>
  (preview ? previewRoute : importRoute)(new Request(preview ? url + "/preview" : url, {
    method: "POST", headers: headers(credential), body: JSON.stringify(input),
  }));
const read = (credential: string, operationKey: string) =>
  resultRoute(new Request(url + `?operationKey=${encodeURIComponent(operationKey)}`, { headers: headers(credential) }));

(databaseUrl ? describe.sequential : describe.skip)("contact CSV import on MySQL", () => {
  let workspaceId: string;
  let anotherWorkspace: string;
  let operator: FixtureMember;
  let member: FixtureMember;
  let admin: FixtureMember;
  let credential: string;
  let credentialConnection: string;
  let secondary: string;
  let nonAdmin: string;
  let seat: string;
  let otherWorkspace: string;
  const suffix = randomUUID().slice(0, 8);
  const email = (label: string) => `csv-${label}-${suffix}@example.test`;
  const operations = (createdByUserId: string) => db.importJob.count({ where: { workspaceId, createdByUserId } });

  beforeAll(async () => {
    if (databaseUrl !== process.env.DATABASE_URL) throw new Error("Use the isolated fixture database.");
    enableBusinessActionChannel(routes);
    vi.mocked(getSessionId).mockResolvedValue(null);
    workspaceId = await createBusinessWorkspace(`contact-csv-${suffix}`, capabilities);
    anotherWorkspace = await createBusinessWorkspace(`contact-csv-other-${suffix}`, capabilities);
    const now = await databaseNow();
    const owner = await addBusinessMember(workspaceId, email("owner"), WorkspaceRole.OWNER, now);
    admin = await addBusinessMember(workspaceId, email("admin"), WorkspaceRole.ADMIN, now);
    operator = await addBusinessMember(workspaceId, email("operator"), WorkspaceRole.OPERATOR, now);
    member = await addBusinessMember(workspaceId, email("member"), WorkspaceRole.MEMBER, now);
    const outsider = await addBusinessMember(anotherWorkspace, email("other-admin"), WorkspaceRole.ADMIN, now);
    const otherOwner = await addBusinessMember(anotherWorkspace, email("other-owner"), WorkspaceRole.OWNER, now);
    ({ accessToken: credential, connectionId: credentialConnection } = await claimBusinessAccessToken(admin, owner, capabilities, now));
    secondary = (await claimBusinessAccessToken(owner, admin, capabilities, now)).accessToken;
    nonAdmin = (await claimBusinessAccessToken(operator, owner, capabilities, now)).accessToken;
    seat = (await claimBusinessAccessToken(member, owner, capabilities, now)).accessToken;
    otherWorkspace = (await claimBusinessAccessToken(outsider, otherOwner, capabilities, now)).accessToken;
  }, 120_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.$disconnect();
  });

  async function tallies() {
    const where = { workspaceId };
    return Promise.all([
      db.contact.count({ where }), db.company.count({ where }), db.memoryEntry.count({ where }),
      db.importSource.count({ where }), db.importJob.count({ where }), db.importItem.count({ where }),
      db.usageLedger.count({ where }), db.auditLog.count({ where }), db.eventLog.count({ where }),
      db.trialState.count({ where }), db.billingAccount.count({ where }),
    ]);
  }

  it("defaults closed and protects a pure preview with the product administrator and import roles", async () => {
    const csvText = "name,email,companyName,owner\nSynthetic hidden name,sample@example.test,Hidden Company,Hidden Person";
    const before = await tallies();
    vi.stubEnv("HELM_BUSINESS_ACTION_ROUTES", "");
    try { expect((await post(credential, { csvText }, true)).status).toBe(404); }
    finally { enableBusinessActionChannel(routes); }
    for (const refused of [nonAdmin, seat]) {
      expect((await post(refused, { csvText }, true)).status).toBe(403);
      expect((await read(refused, randomUUID())).status).toBe(403);
    }
    const response = await post(credential, { csvText }, true);
    expect(response.status).toBe(200);
    const answer = await response.json();
    expect(answer).toEqual({ contentHash: expect.stringMatching(/^[0-9a-f]{64}$/), totalRows: 1, rows: [{ rowNumber: 2, issue: null }] });
    expect(JSON.stringify(answer)).not.toMatch(/hidden|sample@|companyName/i);
    const unclosed = await post(credential, { csvText: 'name\n"Unclosed synthetic row' }, true);
    expect([unclosed.status, await unclosed.json()]).toEqual([400, { error: { code: "invalid_csv" } }]);
    for (const refused of [nonAdmin, seat]) {
      expect((await post(refused, { csvText, expectedHash: answer.contentHash, operationKey: randomUUID() })).status).toBe(403);
    }
    expect(await tallies()).toEqual(before);
  });

  it("rolls back a failed row and retries only that row under the original operation key", async () => {
    const operationKey = "import-" + randomUUID();
    const input = {
      csvText: `name,email,companyName,owner\nFirst fixture,${email("shared")},First company,${email("operator")}\nBreak fixture ${suffix},,Rolled back company,`,
    };
    const digest = (await (await post(credential, input, true)).json()).contentHash;
    const command = { ...input, operationKey, expectedHash: digest };
    const foreign = await db.contact.create({ data: { workspaceId: anotherWorkspace, name: "Foreign fixture", email: email("shared") } });
    const constraint = `contact_csv_test_${suffix}`;
    await db.$executeRawUnsafe(`ALTER TABLE \`MemoryEntry\` ADD CONSTRAINT \`${constraint}\`
      CHECK (content NOT LIKE '%Break fixture ${suffix}%')`);
    try {
      const applied = await post(credential, command);
      expect(applied.status).toBe(200);
      const partial = await applied.json();
      expect(partial).toEqual({
        state: "partial", totalRows: 2, created: 1, updated: 0, failed: 1,
        rows: [{ rowNumber: 2, status: "created", company: "created" }, { rowNumber: 3, status: "failed", error: "row_failed" }],
      });
      expect(await (await read(credential, operationKey)).json()).toEqual(partial);
      const settings = await getSettingsData(workspaceId, admin.actor.userId);
      expect(settings.integrationSummary.recentImportFailures).toBe(1);
      expect(await db.company.count({ where: { workspaceId, name: "Rolled back company" } })).toBe(0);
      expect(await db.contact.count({ where: { workspaceId, name: `Break fixture ${suffix}` } })).toBe(0);
      expect(await db.memoryEntry.count({ where: { workspaceId } })).toBe(1);
    } finally {
      await db.$executeRawUnsafe(`ALTER TABLE \`MemoryEntry\` DROP CHECK \`${constraint}\``);
    }

    const makeRequest = () => post(credential, command);
    const replies = await Promise.all([makeRequest(), makeRequest()]);
    expect(replies.map(reply => reply.status)).toEqual([200, 200]);
    const outcomes = await Promise.all(replies.map(reply => reply.json()));
    expect(outcomes[0]).toEqual(outcomes[1]);
    expect(outcomes[0]).toMatchObject({ state: "complete", failed: 0, created: 2 });
    expect(await (await read(credential, operationKey)).json()).toEqual(outcomes[0]);
    const settings = await getSettingsData(workspaceId, admin.actor.userId);
    expect(settings.integrationSummary.recentImportFailures).toBe(0);
    expect((await read(credential, operationKey.toUpperCase())).status).toBe(404);
    expect((await read(secondary, operationKey)).status).toBe(404);
    expect((await read(otherWorkspace, operationKey)).status).toBe(404);
    expect(await db.contact.findUniqueOrThrow({ where: { id: foreign.id }, select: { name: true } })).toEqual({ name: "Foreign fixture" });
    expect(await db.contact.count({ where: { workspaceId } })).toBe(2);
    expect(await db.company.count({ where: { workspaceId } })).toBe(2);
    expect(await db.memoryEntry.count({ where: { workspaceId } })).toBe(2);
    expect(await db.usageLedger.count({ where: { workspaceId, usageType: "CRM_IMPORT", operationKey: { not: null } } })).toBe(1);
    expect(await db.auditLog.count({ where: { workspaceId, actionType: "CSV_IMPORT_COMPLETED" } })).toBe(1);
    const events = await db.eventLog.findMany({ where: { workspaceId, eventName: "csv_import_completed" } });
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0].metadata ?? "{}")).toEqual({ type: "contacts" });
    const existingJob = await db.importJob.findFirstOrThrow({ where: { workspaceId, operationKey } });
    const connectorData = await getCrmImportData(workspaceId);
    expect(connectorData.jobs.some(job => job.id === existingJob.id)).toBe(false);
    expect(connectorData.recentItems.some(item => item.importJobId === existingJob.id)).toBe(false);
    expect(await getImportJobDetail(workspaceId, existingJob.id)).toBeNull();
    await expect(rerunImportWarmup({ workspaceId, jobId: existingJob.id, userId: admin.actor.userId })).rejects.toThrow();
    await db.importSource.update({ where: { id: existingJob.sourceId }, data: { status: "DISCONNECTED" } });
    try { expect((await read(credential, operationKey)).status).toBe(404); }
    finally {
      await db.importSource.update({ where: { id: existingJob.sourceId }, data: { status: "CONNECTED" } });
    }

    const changed = { csvText: input.csvText + "\nChanged fixture,,," };
    const changedDigest = (await (await post(credential, changed, true)).json()).contentHash;
    const conflict = await post(credential, { ...changed, expectedHash: changedDigest, operationKey });
    expect([conflict.status, await conflict.json()]).toEqual([409, { error: { code: "operation_conflict" } }]);
    await db.membership.update({ where: { id: admin.membershipId }, data: { role: "OPERATOR" } });
    try {
      expect((await read(credential, operationKey)).status).toBe(403);
      expect((await post(credential, command)).status).toBe(403);
    } finally {
      await db.membership.update({ where: { id: admin.membershipId }, data: { role: "ADMIN" } });
    }
  }, 60_000);

  it("audits each successful terminal result read before answering, apart from the import's own records", async () => {
    const readAudits = async () => (await db.auditLog.findMany({
      where: { workspaceId, actionType: "BUSINESS_ACTION_READ_SUCCEEDED", targetId: credentialConnection },
      select: { id: true, userId: true, actorType: true, targetType: true, summary: true, payload: true,
        sourcePage: true, relatedObjectType: true, relatedObjectId: true },
    })).map(({ payload, ...row }) => ({ ...row, payload: JSON.parse(payload ?? "null") as unknown }));
    const expectedRow = {
      userId: admin.actor.userId, actorType: "USER", targetType: "MemberAgentConnection", summary: "业务操作终端读取",
      payload: { route: CONTACT_CSV_ROUTES.result, capability: CONTACT_CSV_CAPABILITIES.result },
      sourcePage: null, relatedObjectType: null, relatedObjectId: null,
    };
    const operationKey = "audit-" + randomUUID();
    const csvText = `name,email\nAudited fixture ${suffix},${email("audited")}`;
    const digest = (await (await post(credential, { csvText }, true)).json()).contentHash;
    const command = { csvText, operationKey, expectedHash: digest };
    const applied = await post(credential, command);
    expect(applied.status).toBe(200);
    const receipt = await applied.json();
    const job = await db.importJob.findFirstOrThrow({ where: { workspaceId, operationKey }, select: { id: true } });
    const importRecords = () => Promise.all([
      db.importJob.count({ where: { workspaceId } }), db.importItem.count({ where: { importJobId: job.id } }),
      db.usageLedger.count({ where: { workspaceId, usageType: "CRM_IMPORT" } }),
      db.auditLog.count({ where: { workspaceId, targetId: job.id } }), db.eventLog.count({ where: { workspaceId, targetId: job.id } }),
    ]);
    const before = await readAudits();
    const records = await importRecords();
    expect(records[3]).toBe(1);

    const ordinary = await read(credential, operationKey);
    expect([ordinary.status, ordinary.headers.get("cache-control"), ordinary.headers.get("x-import-hash-verified")])
      .toEqual([200, "no-store", null]);
    expect(await ordinary.json()).toEqual(receipt);
    const verified = await resultRoute(new Request(url + `?operationKey=${encodeURIComponent(operationKey)}`,
      { headers: { ...headers(credential), "X-Import-Expected-Hash": digest } }));
    expect([verified.status, verified.headers.get("x-import-hash-verified")]).toEqual([200, "1"]);
    expect(await verified.json()).toEqual(receipt);
    // Missing, malformed, conflicting and refused reads keep their answers and leave no read audit.
    expect((await read(credential, "audit-" + randomUUID())).status).toBe(404);
    expect((await read(credential, "")).status).toBe(400);
    const conflicting = await resultRoute(new Request(url + `?operationKey=${encodeURIComponent(operationKey)}`,
      { headers: { ...headers(credential), "X-Import-Expected-Hash": "f".repeat(64) } }));
    expect([conflicting.status, await conflicting.json()]).toEqual([409, { error: { code: "operation_conflict" } }]);
    expect((await read(nonAdmin, operationKey)).status).toBe(403);

    const added = (await readAudits()).filter(({ id }) => !before.some(row => row.id === id));
    expect(added.map(({ id: _id, ...row }) => row)).toEqual([expectedRow, expectedRow]);
    for (const value of [operationKey, digest, job.id, csvText, `Audited fixture ${suffix}`]) {
      expect(JSON.stringify(added)).not.toContain(value);
    }
    // The read audit rows are not import records: a replay answers as before and records nothing new.
    expect(await importRecords()).toEqual(records);
    const replayed = await post(credential, command);
    expect([replayed.status, await replayed.json()]).toEqual([200, receipt]);
    expect(await importRecords()).toEqual(records);
    expect(await db.auditLog.count({ where: { workspaceId, actionType: "CSV_IMPORT_COMPLETED", targetId: job.id } })).toBe(1);

    // Without its audit row the read answers the closed 503 and carries no receipt.
    vi.mocked(writeAuditLog).mockRejectedValueOnce(new Error("Fixture audit failure"));
    const unaudited = await read(credential, operationKey);
    expect([unaudited.status, unaudited.headers.get("cache-control"), unaudited.headers.get("x-import-hash-verified"),
      await unaudited.text()]).toEqual([503, "no-store", null, JSON.stringify({ error: { code: "temporarily_unavailable" } })]);
    expect((await readAudits()).length).toBe(before.length + 2);
    expect(await importRecords()).toEqual(records);
  }, 60_000);

  it("preserves the existing website's operator permission and requires a live authenticated subject", async () => {
    vi.stubEnv("HELM_CONTACT_CSV_WEB_IMPORT", "1");
    const asWebsite = async (who: FixtureMember) => {
      const session = await db.authSession.create({ data: {
        userId: who.actor.userId, activeWorkspaceId: workspaceId, sessionKeyHash: randomUUID(),
        providerType: "PASSWORD", expiresAt: new Date(Date.now() + 60_000),
      } });
      const [user, membership, workspace] = await Promise.all([
        db.user.findUniqueOrThrow({ where: { id: who.actor.userId } }),
        db.membership.findUniqueOrThrow({ where: { id: who.membershipId } }),
        db.workspace.findUniqueOrThrow({ where: { id: workspaceId } }),
      ]);
      const context = { authSessionId: session.id, user, membership, workspace };
      vi.mocked(getCurrentWorkspaceSession).mockResolvedValue(context as Awaited<ReturnType<typeof getCurrentWorkspaceSession>>);
      vi.mocked(getSessionId).mockResolvedValue(session.id);
      return session.id;
    };
    const input = { type: "contacts", csvText: "name,email\nBrowser synthetic,website@example.test", mapping: { name: "name", email: "email" } } as const;
    await asWebsite(member);
    expect(await previewCsvImportAction(input)).toMatchObject({ ok: false });
    expect(await contactCsvBrowserStateAction()).toMatchObject({ ok: false });
    expect(await runCsvImportAction(input)).toMatchObject({ ok: false });
    expect(await operations(member.actor.userId)).toBe(0);
    const sessionId = await asWebsite(operator);
    const beforePreview = await tallies();
    for (const csvText of ['name\n"Unclosed', "name,NAME\nfirst,second", "name,\nfirst,second", "name\nfirst,extra",
      "name\n" + Array(101).fill("First").join("\n")]) {
      expect(await previewCsvImportAction({ ...input, csvText })).toMatchObject({ ok: false });
    }
    const approved = await previewCsvImportAction(input);
    expect(approved).toMatchObject({ ok: true, preview: { totalRows: 1, mapping: { name: "name" } } });
    if (!approved.preview || !("contentHash" in approved.preview)) throw new Error("Expected protected preview.");
    expect(await tallies()).toEqual(beforePreview);
    const { contentHash, recoveryScope } = approved.preview;
    const operationKey = `contact-csv:${contentHash}`;
    const command = { ...input, operationKey, expectedHash: contentHash, expectedScope: recoveryScope };
    expect(await runCsvImportAction(command)).toMatchObject({ ok: true, result: { importedCount: 1, failedCount: 0 } });
    expect(await contactCsvBrowserStateAction(operationKey)).toMatchObject({
      ok: true, state: "complete", scope: recoveryScope, result: { importedCount: 1, failedCount: 0 },
    });
    expect(await runCsvImportAction(command)).toMatchObject({ ok: true, result: { importedCount: 1, failedCount: 0 } });
    const separate = { ...command, operationKey: "contact-csv:" + randomUUID() };
    await db.contact.updateMany({ where: { workspaceId, name: "Browser synthetic" }, data: { name: "Browser changed" } });
    expect(await runCsvImportAction(separate)).toMatchObject({ ok: true, result: { importedCount: 1, failedCount: 0, stats: { updatedCount: 1 } } });
    expect(await contactCsvBrowserStateAction(separate.operationKey)).toMatchObject({ state: "complete", result: { importedCount: 1 } });
    expect(await db.usageLedger.count({ where: { workspaceId, userId: operator.actor.userId, usageType: "CRM_IMPORT" } })).toBe(2);
    await db.authSession.update({ where: { id: sessionId }, data: { revokedAt: new Date() } });
    expect(await previewCsvImportAction(input)).toMatchObject({ ok: false });
    expect(await runCsvImportAction(command)).toMatchObject({ ok: false });
    expect(await contactCsvBrowserStateAction(operationKey)).toMatchObject({ ok: false });
    await asWebsite(admin);
    const isolated = await contactCsvBrowserStateAction(operationKey);
    expect(isolated).toMatchObject({ ok: true, enabled: true, result: null });
    expect(isolated).not.toMatchObject({ scope: recoveryScope });
    expect(await runCsvImportAction(command)).toMatchObject({ ok: false });
    expect(await operations(operator.actor.userId)).toBe(2);
    expect(await db.contact.count({ where: { workspaceId, name: "Browser synthetic" } })).toBe(1);
    vi.mocked(getCurrentWorkspaceSession).mockReset();
    vi.mocked(getSessionId).mockReset();
    vi.stubEnv("HELM_CONTACT_CSV_WEB_IMPORT", "");
    expect(await contactCsvBrowserStateAction(operationKey)).toEqual({ ok: true, enabled: false });
    expect(await previewCsvImportAction({ type: "opportunities", csvText: "name\nLegacy preview" })).toMatchObject({ ok: true });
  });
});
