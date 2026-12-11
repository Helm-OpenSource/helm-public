import { WorkspaceRole } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The contact page resolves the signed-in member through these; the test
// answers with the fixture member's own records.
vi.mock("@/lib/auth/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/session")>();
  return { ...actual, requireCurrentUser: vi.fn(), getCurrentWorkspace: vi.fn() };
});
// Page-view analytics reads request cookies; it records nothing under test.
vi.mock("@/lib/analytics/session-events", () => ({ logPageViewEvent: vi.fn() }));

import { getCurrentWorkspace, requireCurrentUser } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { getCompanyDetailData } from "@/features/companies/queries";
import { loadContactDetailPageData } from "@/features/contacts/page-loader";
import { getDashboardData } from "@/features/dashboard/queries";
import { getInboxData } from "@/features/inbox/queries";
import { getMeetingDetailData } from "@/features/meetings/queries";
import { getWorkspaceLayoutData } from "@/features/workspace/queries";

/**
 * Workspace pages hand client components only the contact and member fields
 * they show. Reaching details (email, phone) stay on the views that list them;
 * notes stay on the contact's own page.
 *
 * Shares the gateway job's isolated database, like api-user-fields.mysql.test.ts.
 */
const databaseUrl = process.env.CAIO_ACCESS_GATEWAY_DATABASE_URL;
const mysql = databaseUrl ? describe.sequential : describe.skip;
const suffix = `${process.pid.toString(36)}-${Date.now().toString(36)}`;
// All synthetic.
const shown = {
  email: `page-fields-shown-${suffix}@example.test`,
  phone: `fixture-shown-phone-${suffix}`,
  notes: `fixture-shown-notes-${suffix}`,
  externalObjectId: `fixture-shown-external-${suffix}`,
};
const other = {
  email: `page-fields-other-${suffix}@example.test`,
  phone: `fixture-other-phone-${suffix}`,
  notes: `fixture-other-notes-${suffix}`,
};
const member = {
  email: `page-fields-member-${suffix}@example.test`,
  phone: `fixture-member-phone-${suffix}`,
  passwordHash: `fixture-member-credential-${suffix}`,
};

function expectAbsent(text: string, values: Record<string, string>, label: string) {
  for (const [field, value] of Object.entries(values)) expect.soft(text, `${label}: ${field}`).not.toContain(value);
}

mysql("people in workspace page data", () => {
  let workspaceId: string;
  let userId: string;
  let companyId: string;
  let meetingId: string;
  let shownId: string;
  let otherId: string;

  beforeAll(async () => {
    const databaseName = new URL(databaseUrl!).pathname.replace(/^\/+/u, "");
    if (process.env.DATABASE_URL !== databaseUrl || !databaseName.startsWith("helm_caio_gw_")) {
      throw new Error("Use the isolated helm_caio_gw_ fixture database.");
    }
    workspaceId = (await db.workspace.create({ data: { name: `Fixture ${suffix}`, slug: `page-fields-${suffix}` } })).id;
    userId = (await db.user.create({ data: { name: "Fixture Member", ...member } })).id;
    await db.membership.create({ data: { workspaceId, userId, role: WorkspaceRole.MEMBER, status: "ACTIVE" } });
    companyId = (await db.company.create({ data: { workspaceId, name: "Fixture Company" } })).id;
    shownId = (await db.contact.create({ data: {
      workspaceId, companyId, ownerId: userId, name: "Shown Contact", title: "Fixture title", ...shown,
    } })).id;
    otherId = (await db.contact.create({ data: { workspaceId, companyId, name: "Other Contact", ...other } })).id;
    const opportunity = await db.opportunity.create({ data: {
      workspaceId, companyId, ownerId: userId, title: "Fixture opportunity", type: "CLIENT", stage: "ADVANCING",
      riskLevel: "HIGH", dueDate: new Date(Date.now() - 86_400_000), contacts: { connect: [{ id: shownId }, { id: otherId }] },
    } });
    meetingId = (await db.meeting.create({ data: {
      workspaceId, companyId, ownerId: userId, opportunityId: opportunity.id, title: "Fixture meeting",
      startsAt: new Date(), endsAt: new Date(Date.now() + 3_600_000), contacts: { connect: { id: shownId } },
    } })).id;
    await db.emailThread.create({ data: {
      workspaceId, contactId: shownId, companyId, subject: "Fixture thread", counterpart: "Shown Contact",
    } });
    await db.actionItem.create({ data: {
      workspaceId, meetingId, contactId: shownId, ownerId: userId, actionType: "CREATE_TASK", title: "Fixture action",
      status: "MANUAL",
    } });
    await db.commitment.create({ data: {
      workspaceId, title: "Fixture commitment", commitmentText: "Fixture commitment text", sourceType: "MEETING",
      sourceId: meetingId, relatedMeetingId: meetingId, relatedCompanyId: companyId, relatedContactId: shownId,
    } });
    await db.blocker.create({ data: {
      workspaceId, title: "Fixture blocker", blockerType: "fixture", blockerText: "Fixture blocker text",
      sourceType: "MEETING", sourceId: meetingId, relatedMeetingId: meetingId, relatedCompanyId: companyId,
      relatedContactId: shownId,
    } });
    vi.mocked(requireCurrentUser).mockResolvedValue(
      await db.user.findUniqueOrThrow({ where: { id: userId }, include: { memberships: { include: { workspace: true } } } }),
    );
    vi.mocked(getCurrentWorkspace).mockResolvedValue(
      await db.workspace.findUniqueOrThrow({ where: { id: workspaceId }, include: { billingAccount: true, trialState: true, workerEntitlements: true } }),
    );
  });
  afterAll(async () => {
    await db.$disconnect();
  });

  const reachable = () => ({ id: shownId, name: "Shown Contact", email: shown.email, phone: shown.phone });
  const named = () => ({ id: shownId, name: "Shown Contact" });

  it("shows the inbox thread's contact with how to reach them, nothing more", async () => {
    const { threads } = await getInboxData(workspaceId);
    expect(threads.map((thread) => thread.contact)).toEqual([reachable()]);
    expectAbsent(JSON.stringify(threads), { notes: shown.notes, externalObjectId: shown.externalObjectId }, "inbox");
  });

  it("lists meeting attendees with how to reach them and names everyone else", async () => {
    const meeting = await getMeetingDetailData(workspaceId, meetingId);
    expect(meeting).not.toBeNull();
    expect.soft(meeting!.contacts).toEqual([{ ...reachable(), title: "Fixture title" }]);
    expect.soft(meeting!.actionItems.map((item) => item.contact)).toEqual([named()]);
    expect.soft(meeting!.commitments.map((item) => item.relatedContact)).toEqual([named()]);
    expect.soft(meeting!.blockers.map((item) => item.relatedContact)).toEqual([named()]);
    const text = JSON.stringify(meeting);
    expectAbsent(text, { notes: shown.notes, externalObjectId: shown.externalObjectId }, "meeting");
    expectAbsent(text, other, "meeting, other opportunity contact");
  });

  it("lists company contacts with how to reach them and names them elsewhere", async () => {
    const company = await getCompanyDetailData(workspaceId, companyId);
    expect(company).not.toBeNull();
    expect.soft(company!.contacts.map((contact) => contact.id).sort()).toEqual([shownId, otherId].sort());
    expect.soft(company!.commitments.map((item) => item.relatedContact)).toEqual([named()]);
    expect.soft(company!.blockers.map((item) => item.relatedContact)).toEqual([named()]);
    expectAbsent(JSON.stringify(company), {
      shownNotes: shown.notes, otherNotes: other.notes, externalObjectId: shown.externalObjectId,
    }, "company");
  });

  it("shows a contact's own details and only the names of other contacts", async () => {
    const page = await loadContactDetailPageData(shownId);
    expect(page).not.toBeNull();
    expect.soft(page!.contact.notes).toBe(shown.notes);
    expect.soft(page!.contact.phone).toBe(shown.phone);
    expect.soft(page!.contacts).toEqual([{ id: otherId, name: "Other Contact" }]);
    const text = JSON.stringify(page);
    expectAbsent(text, other, "contact page, other contact");
    expectAbsent(text, { externalObjectId: shown.externalObjectId }, "contact page");
  });

  it("gives the dashboard names and links, not contact or member records", async () => {
    const data = await getDashboardData(workspaceId, userId);
    const text = JSON.stringify(data);
    expectAbsent(text, { ...shown, title: "Fixture title" }, "dashboard, shown contact");
    expectAbsent(text, other, "dashboard, other contact");
    expectAbsent(text, member, "dashboard, member");
  });

  it("hands the shell's quick-create pickers names and titles only", async () => {
    const { quickCreateData } = await getWorkspaceLayoutData(workspaceId, userId);
    expect(quickCreateData.memberships.map((membership) => membership.user)).toEqual([{ id: userId, name: "Fixture Member" }]);
    expect.soft(quickCreateData.companies).toEqual([{ id: companyId, name: "Fixture Company" }]);
    expect.soft(quickCreateData.contacts).toEqual([{ id: otherId, name: "Other Contact" }, named()]);
    expect.soft(quickCreateData.opportunities.map((opportunity) => Object.keys(opportunity).sort())).toEqual([["id", "title"]]);
    expect.soft(quickCreateData.opportunities.map((opportunity) => opportunity.title)).toEqual(["Fixture opportunity"]);
    const text = JSON.stringify(quickCreateData);
    expectAbsent(text, member, "quick-create, member");
    expectAbsent(text, shown, "quick-create, shown contact");
    expectAbsent(text, other, "quick-create, other contact");
  });
});
