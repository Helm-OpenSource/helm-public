import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { WorkspaceRole } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GET as resultRoute, POST as importRoute } from "@/app/api/imports/csv/opportunities/route";
import { POST as previewRoute } from "@/app/api/imports/csv/opportunities/preview/route";
import { GET as contactResult, POST as contactImport } from "@/app/api/imports/csv/contacts/route";
import { POST as contactPreview } from "@/app/api/imports/csv/contacts/preview/route";
import { contactCsvBrowserStateAction, previewCsvImportAction, runCsvImportAction, workspaceCsvBrowserStateAction } from "@/features/imports/actions";
import { getSettingsData } from "@/features/settings/queries";
import {
  CONTACT_CSV_CAPABILITIES, CONTACT_CSV_ROUTES, OPPORTUNITY_CSV_CAPABILITIES, OPPORTUNITY_CSV_ROUTES,
} from "@/lib/ai-device/business-action-caller";
import { addBusinessMember, claimBusinessAccessToken, createBusinessWorkspace, databaseNow, enableBusinessActionChannel,
  type FixtureMember } from "@/lib/ai-device/business-action.mysql-test-fixtures";
import { getCurrentWorkspaceSession, getSessionId } from "@/lib/auth/session";
import { db } from "@/lib/db";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth/session", async importOriginal => {
  const actual = await importOriginal<typeof import("@/lib/auth/session")>();
  return { ...actual, getCurrentWorkspaceSession: vi.fn(actual.getCurrentWorkspaceSession), getSessionId: vi.fn(actual.getSessionId) };
});

const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
if (process.env.CONTACT_CSV_MYSQL_REQUIRED === "1" && (!databaseUrl || databaseUrl !== process.env.DATABASE_URL)) {
  throw new Error("The opportunity CSV suite requires its migrated MySQL database.");
}
it("runs the opportunity tests in the labeled, migrated CSV MySQL lane", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  const job = workflow.match(/^  caio-access-gateway-mysql:[\s\S]+?(?=^  [\w-]+:)/m)?.[0] ?? "";
  expect(job).toContain("contains(github.event.pull_request.labels.*.name, 'ci:required-checks')");
  expect(job).not.toContain("head_ref");
  const migration = job.indexOf("prisma/setup-db.ts prepare");
  expect(migration).toBeGreaterThan(0);
  expect(job.indexOf("lib/imports/opportunity-csv.mysql.test.ts")).toBeGreaterThan(migration);
  expect(job).toContain("CONTACT_CSV_MYSQL_REQUIRED: '1'");
});

const allRoutes = [...Object.values(CONTACT_CSV_ROUTES), ...Object.values(OPPORTUNITY_CSV_ROUTES)];
const allCapabilities = [...Object.values(CONTACT_CSV_CAPABILITIES), ...Object.values(OPPORTUNITY_CSV_CAPABILITIES)];
const endpoint = "https://site.example.test/api/imports/csv/";
const body = (where: string, bearer: string, input: object) => new Request(endpoint + where, {
  method: "POST", headers: { Authorization: "Bearer " + bearer, "Content-Type": "application/json" }, body: JSON.stringify(input),
});
const lookup = (type: string, bearer: string, key: string, expectedHash?: string) => new Request(endpoint + type + "?operationKey=" + encodeURIComponent(key), {
  headers: { Authorization: "Bearer " + bearer, ...(expectedHash !== undefined && { "X-Import-Expected-Hash": expectedHash }) },
});

(databaseUrl ? describe.sequential : describe.skip)("opportunity CSV import on MySQL", () => {
  let workspaceId: string, foreignWorkspaceId: string;
  let admin: FixtureMember, operator: FixtureMember, seat: FixtureMember;
  let adminToken: string, ownerToken: string, operatorToken: string, seatToken: string;
  const suffix = randomUUID().slice(0, 8);
  const email = (stem: string) => `${stem}-${suffix}@example.test`;
  const counts = () => Promise.all([
    db.opportunity.count({ where: { workspaceId } }), db.company.count({ where: { workspaceId } }),
    db.memoryEntry.count({ where: { workspaceId } }), db.importJob.count({ where: { workspaceId } }),
    db.usageLedger.count({ where: { workspaceId, usageType: "CRM_IMPORT" } }),
    db.eventLog.count({ where: { workspaceId, eventName: "csv_import_completed" } }),
  ]);
  async function prepare(bearer: string, csvText: string) {
    const response = await previewRoute(body("opportunities/preview", bearer, { csvText }));
    expect(response.status).toBe(200);
    return response.json();
  }

  beforeAll(async () => {
    if (databaseUrl !== process.env.DATABASE_URL) throw new Error("Use the isolated fixture database.");
    vi.mocked(getSessionId).mockResolvedValue(null);
    enableBusinessActionChannel(allRoutes);
    workspaceId = await createBusinessWorkspace("opportunity-csv-" + suffix, allCapabilities);
    foreignWorkspaceId = await createBusinessWorkspace("opportunity-other-" + suffix, []);
    const now = await databaseNow();
    const owner = await addBusinessMember(workspaceId, email("owner"), WorkspaceRole.OWNER, now);
    admin = await addBusinessMember(workspaceId, email("admin"), WorkspaceRole.ADMIN, now);
    operator = await addBusinessMember(workspaceId, email("operator"), WorkspaceRole.OPERATOR, now);
    seat = await addBusinessMember(workspaceId, email("seat"), WorkspaceRole.MEMBER, now);
    adminToken = (await claimBusinessAccessToken(admin, owner, allCapabilities, now)).accessToken;
    ownerToken = (await claimBusinessAccessToken(owner, admin, allCapabilities, now)).accessToken;
    operatorToken = (await claimBusinessAccessToken(operator, owner, allCapabilities, now)).accessToken;
    seatToken = (await claimBusinessAccessToken(seat, owner, allCapabilities, now)).accessToken;
  }, 120_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.$disconnect();
  });

  it("defaults closed and previews the same validator without disclosing cells or writing", async () => {
    const csvText = "title,type,stage,dueDate\nSynthetic confidential value,CLIENT,NEW,invalid";
    const before = await counts();
    vi.stubEnv("HELM_BUSINESS_ACTION_ROUTES", "");
    expect((await previewRoute(body("opportunities/preview", adminToken, { csvText }))).status).toBe(404);
    enableBusinessActionChannel(allRoutes);
    for (const bearer of [operatorToken, seatToken]) {
      expect((await previewRoute(body("opportunities/preview", bearer, { csvText }))).status).toBe(403);
      expect((await resultRoute(lookup("opportunities", bearer, randomUUID()))).status).toBe(403);
    }
    const receipt = await prepare(adminToken, csvText);
    expect(receipt).toEqual({
      totalRows: 1, contentHash: expect.stringMatching(/^[0-9a-f]{64}$/), rows: [{ rowNumber: 2, issue: "invalid_due_date" }],
    });
    expect(JSON.stringify(receipt)).not.toContain("Synthetic confidential value");
    expect((await prepare(adminToken, "title,type,stage\nInvalid type,constructor,NEW\nInvalid stage,CLIENT,toString")).rows)
      .toEqual([{ rowNumber: 2, issue: "invalid_type" }, { rowNumber: 3, issue: "invalid_stage" }]);
    expect(await counts()).toEqual(before);
    expect((await previewRoute(body("opportunities/preview", adminToken, { csvText: 'title,stage\n"Unclosed,NEW' }))).status).toBe(400);
  });

  it("keeps company, opportunity, contact relation and memory atomic, then retries failed rows under the original number", async () => {
    const contact = await db.contact.create({ data: { workspaceId, name: "Synthetic opportunity contact", email: email("linked") } });
    const retryContact = await db.contact.create({ data: { workspaceId, name: "Recoverable opportunity contact", email: email("retry") } });
    const foreign = await db.contact.create({ data: { workspaceId: foreignWorkspaceId, name: "Foreign fixture", email: email("foreign") } });
    const csvText = [
      "title,type,stage,companyName,contactEmail,owner",
      `Repeated title,CLIENT,NEW,First company,${contact.email},${email("operator")}`,
      `Rollback fixture ${suffix},CLIENT,CONTACTED,Rollback company,${retryContact.email},`,
      `Repeated title,CLIENT,CONTACTED,First company,${contact.email},`,
      `Refuse foreign contact,CLIENT,NEW,No new company,${foreign.email},`,
    ].join("\n");
    const { contentHash } = await prepare(adminToken, csvText);
    const operationKey = randomUUID();
    const command = { csvText, operationKey, expectedHash: contentHash };
    const send = () => importRoute(body("opportunities", adminToken, command));
    const constraint = `opportunity_csv_check_${suffix}`;
    // Refuse the second row's actual memory INSERT after creating its opportunity and contact join.
    await db.$executeRawUnsafe(`ALTER TABLE \`MemoryEntry\` ADD CONSTRAINT \`${constraint}\`
      CHECK (content NOT LIKE '%Rollback fixture ${suffix}%')`);
    try {
      const partial = await send();
      expect(partial.status).toBe(200);
      expect(await partial.json()).toMatchObject({ state: "partial", created: 2, failed: 2,
        rows: [{ status: "created", company: "created", contactLinked: true }, { status: "failed", error: "row_failed" },
          { status: "created", company: "linked", contactLinked: true }, { status: "failed", error: "contact_unavailable" }] });
      expect(await db.company.count({ where: { workspaceId, name: "Rollback company" } })).toBe(0);
      expect(await db.opportunity.count({ where: { workspaceId } })).toBe(2);
      expect(await db.contact.findUniqueOrThrow({ where: { id: retryContact.id }, select: { opportunities: true } }))
        .toEqual({ opportunities: [] });
      const settings = await getSettingsData(workspaceId, admin.actor.userId);
      expect(settings.integrationSummary.recentImportFailures).toBe(2);
    } finally {
      await db.$executeRawUnsafe(`ALTER TABLE \`MemoryEntry\` DROP CHECK \`${constraint}\``);
    }

    const [first, replayed] = await Promise.all([send(), send()]);
    expect([first.status, replayed.status]).toEqual([200, 200]);
    const result = await first.json();
    expect(await replayed.json()).toEqual(result);
    expect(result).toMatchObject({ state: "partial", created: 3, failed: 1,
      rows: [{ status: "created", company: "created", contactLinked: true },
        { status: "created", company: "created", contactLinked: true }, { status: "created", company: "linked", contactLinked: true },
        { error: "contact_unavailable" }] });
    expect(await (await resultRoute(lookup("opportunities", adminToken, operationKey))).json()).toEqual(result);
    const linked = await db.opportunity.findMany({
      where: { workspaceId, title: "Repeated title" }, select: { ownerId: true, companyId: true, stage: true, contacts: { select: { id: true } } },
    });
    expect(linked).toHaveLength(2);
    expect(linked.every(row => row.companyId && row.contacts.length === 1)).toBe(true);
    expect(linked.find(row => row.stage === "NEW")).toMatchObject({ ownerId: operator.actor.userId, contacts: [{ id: contact.id }] });
    expect(linked.find(row => row.stage === "CONTACTED")).toMatchObject({ contacts: [{ id: contact.id }] });
    expect(await db.opportunity.findFirstOrThrow({
      where: { workspaceId, title: `Rollback fixture ${suffix}` }, select: { contacts: { select: { id: true } } },
    })).toEqual({ contacts: [{ id: retryContact.id }] });
    expect(await counts()).toEqual([3, 2, 3, 1, 1, 1]);
    const settings = await getSettingsData(workspaceId, admin.actor.userId);
    expect(settings.integrationSummary.recentImportFailures).toBe(1);
    expect((await resultRoute(lookup("opportunities", ownerToken, operationKey))).status).toBe(404);
    expect((await contactResult(lookup("contacts", adminToken, operationKey))).status).toBe(404);
    // Only the one successful result read above is audited, with fixed fields.
    const readAudits = await db.auditLog.findMany({
      where: { workspaceId, actionType: "BUSINESS_ACTION_READ_SUCCEEDED" }, select: { userId: true, payload: true, relatedObjectId: true },
    });
    expect(readAudits.map(({ payload, ...row }) => ({ ...row, payload: JSON.parse(payload ?? "null") as unknown }))).toEqual([{
      userId: admin.actor.userId, relatedObjectId: null,
      payload: { route: OPPORTUNITY_CSV_ROUTES.result, capability: OPPORTUNITY_CSV_CAPABILITIES.result },
    }]);
    expect(JSON.stringify(readAudits)).not.toContain(operationKey);
    const contactCsv = "name\nSynthetic contact";
    const contactReceipt = await contactPreview(body("contacts/preview", adminToken, { csvText: contactCsv }));
    expect(contactReceipt.status).toBe(200);
    const { contentHash: contactDigest } = await contactReceipt.json();
    const wrongObject = await contactImport(body("contacts", adminToken, { csvText: contactCsv, operationKey, expectedHash: contactDigest }));
    expect(wrongObject.status).toBe(409);
    const changed = csvText.replace("Repeated title", "Changed title");
    const changedHash = (await prepare(adminToken, changed)).contentHash;
    expect((await importRoute(body("opportunities", adminToken, { ...command, csvText: changed, expectedHash: changedHash }))).status).toBe(409);
    expect(await counts()).toEqual([3, 2, 3, 1, 1, 1]);
    const local = await db.contact.create({ data: { workspaceId, name: "Local matching contact", email: foreign.email } });
    const complete = await send();
    expect(await complete.json()).toMatchObject({ state: "complete", created: 4, failed: 0 });
    expect(await counts()).toEqual([4, 3, 4, 1, 1, 1]);
    expect((await db.opportunity.findFirstOrThrow({
      where: { workspaceId, title: "Refuse foreign contact" }, select: { contacts: { select: { id: true } } },
    })).contacts).toEqual([{ id: local.id }]);
    expect((await getSettingsData(workspaceId, admin.actor.userId)).integrationSummary.recentImportFailures).toBe(0);
  }, 60_000);

  it("preserves authorized website operators and binds both the preview and readback to the selected type", async () => {
    vi.stubEnv("HELM_OPPORTUNITY_CSV_WEB_IMPORT", "1");
    const session = await db.authSession.create({ data: {
      userId: operator.actor.userId, activeWorkspaceId: workspaceId, sessionKeyHash: randomUUID(),
      providerType: "PASSWORD", expiresAt: new Date(Date.now() + 60_000),
    } });
    const [user, membership, workspace] = await Promise.all([
      db.user.findUniqueOrThrow({ where: { id: operator.actor.userId } }),
      db.membership.findUniqueOrThrow({ where: { id: operator.membershipId } }),
      db.workspace.findUniqueOrThrow({ where: { id: workspaceId } }),
    ]);
    const currentSession = { authSessionId: session.id, user, membership, workspace };
    vi.mocked(getCurrentWorkspaceSession).mockResolvedValue(currentSession as Awaited<ReturnType<typeof getCurrentWorkspaceSession>>);
    vi.mocked(getSessionId).mockResolvedValue(session.id);
    const input = { type: "opportunities", csvText: "title,type,stage\nWebsite fixture,CLIENT,NEW", mapping: { title: "title", type: "type", stage: "stage" } } as const;
    const preview = await previewCsvImportAction(input);
    if (!preview.preview || !("contentHash" in preview.preview)) throw new Error("Expected protected preview.");
    const operationKey = "opportunity-csv:" + randomUUID();
    expect(await runCsvImportAction({ ...input, operationKey, expectedScope: preview.preview.recoveryScope, expectedHash: preview.preview.contentHash }))
      .toMatchObject({ ok: true, result: { importedCount: 1, failedCount: 0 } });
    expect(await contactCsvBrowserStateAction(operationKey)).toEqual({ ok: true, enabled: false });
    expect(await workspaceCsvBrowserStateAction("opportunities", operationKey)).toMatchObject({ ok: true, state: "complete" });
    await db.membership.update({ where: { id: operator.membershipId }, data: { accessScope: "fixture-external" } });
    try {
      expect(await previewCsvImportAction(input)).toMatchObject({ ok: false });
      expect(await workspaceCsvBrowserStateAction("opportunities", operationKey)).toEqual({ ok: false });
    } finally {
      await db.membership.update({ where: { id: operator.membershipId }, data: { accessScope: null } });
    }
    await db.authSession.update({ where: { id: session.id }, data: { revokedAt: new Date() } });
    expect(await previewCsvImportAction(input)).toMatchObject({ ok: false });
    expect(await workspaceCsvBrowserStateAction("opportunities", operationKey)).toEqual({ ok: false });
  });
  it.each([
    { type: "contacts", csvText: "name,companyName\nRecovery contact,Fixture company\n,Failure", preview: contactPreview, apply: contactImport, get: contactResult },
    { type: "opportunities", csvText: "title,type,stage\nRecovery opportunity,CLIENT,NEW\n,CLIENT,NEW",
      preview: previewRoute, apply: importRoute, get: resultRoute },
  ])("proves the digest only on the authorized original $type receipt", async ({ type, csvText, preview, apply, get }) => {
    const operationKey = randomUUID();
    const plan = await preview(body(type + "/preview", adminToken, { csvText }));
    expect(plan.status).toBe(200);
    const { contentHash } = await plan.json();
    const committed = await apply(body(type, adminToken, { csvText, expectedHash: contentHash, operationKey }));
    expect(committed.status).toBe(200);
    const receipt = await committed.json();
    expect(receipt).toMatchObject({ state: "partial", totalRows: 2, created: 1, failed: 1 });
    const initially = await counts();
    const ordinary = await get(lookup(type, adminToken, operationKey));
    expect(ordinary.headers.get("X-Import-Hash-Verified")).toBeNull();
    expect(await ordinary.json()).toEqual(receipt);

    const proof = await get(lookup(type, adminToken, operationKey, contentHash));
    expect(proof.status).toBe(200);
    expect(proof.headers.get("Cache-Control")).toBe("no-store");
    expect(proof.headers.get("X-Import-Hash-Verified")).toBe("1");
    expect(await proof.json()).toEqual(receipt);

    const otherCsv = csvText.replace("Recovery", "Different");
    const { contentHash: otherHash, totalRows } = await (await preview(body(type + "/preview", adminToken, { csvText: otherCsv }))).json();
    expect(totalRows).toBe(receipt.totalRows);
    const mismatch = await get(lookup(type, adminToken, operationKey, otherHash));
    expect(mismatch.status).toBe(409);
    expect(mismatch.headers.get("X-Import-Hash-Verified")).toBeNull();
    expect(await mismatch.json()).toEqual({ error: { code: "operation_conflict" } });

    expect((await get(lookup(type, adminToken, operationKey, "invalid"))).status).toBe(400);
    expect((await get(lookup(type, adminToken, randomUUID(), contentHash))).status).toBe(404);
    expect((await get(lookup(type, ownerToken, operationKey, contentHash))).status).toBe(404);
    expect((await get(lookup(type, operatorToken, operationKey, contentHash))).status).toBe(403);
    const wrongType = type === "contacts" ? "opportunities" : "contacts";
    const wrongRoute = type === "contacts" ? resultRoute : contactResult;
    expect((await wrongRoute(lookup(wrongType, adminToken, operationKey, contentHash))).status).toBe(404);
    expect(await counts()).toEqual(initially);
  });

});
