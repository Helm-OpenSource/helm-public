import { createHash, randomUUID } from "node:crypto";
import { Prisma, PrismaClient, WorkspaceRole } from "@prisma/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import Page from "@/app/operator-device/confirmations/[confirmationRef]/page";
import { POST } from "@/app/api/settings/operator-device/confirmations/[confirmationRef]/route";
import { hashPassword } from "@/lib/auth/formal-auth";
import { AUTH_SESSION_PROVIDER_TYPES } from "@/lib/auth/provider-seam";
import { getCurrentBusinessActionConfirmationSessionOrNull } from "@/lib/auth/session";
import { ACTIVE_WORKSPACE_COOKIE, SESSION_ID_COOKIE } from "@/lib/auth/session-cookies";
import { db } from "@/lib/db";
import { runWithWriteConflictRetry } from "@/lib/db/conflict-aware-write";
import { __resetPackRegistryForTest, registerPackContributions } from "@/lib/extensions/registry-contract";
import { UI_LOCALE_COOKIE } from "@/lib/i18n/config";
import {
  decideMemberAgentConnection, endBusinessActionSession, requestMemberAgentConnection, type MemberMcpActor,
} from "@/lib/member-mcp/connection-service";
import {
  BUSINESS_ACTION_CONFIRMATION_SUMMARY_MAX_CHARS,
  bindTicketHost, prepareTicket as prepareDedicated, decideTicket, withTicketHost, type TicketHost,
  CASE_TERM_RENEWAL_CONFIRMATION_TARGET, decideCaseTermRenewalConfirmationForWebsite, prepareCaseTermRenewalConfirmation,
  readCaseTermRenewalConfirmationForWebsite, type CaseTermRenewalWebsiteConfirmationHooks,
  cancelStaleCaseTermRenewalConfirmation, consumeCaseTermRenewalConfirmation, readCaseTermRenewalConfirmation,
  cancelBusinessActionConfirmation, consumeBusinessActionConfirmation, decideBusinessActionConfirmation, prepareBusinessActionConfirmation,
  executeConfirmedQcDraw, findExternalBusinessActionConfirmationForWebsite, listExternalBusinessActionConfirmationsForWebsite, listQcDrawConfirmationsForWebsite, prepareQcDrawConfirmation, readQcDrawConfirmationForWebsite,
  readBusinessActionConfirmation, readBusinessActionConfirmationForWebsite,
  consumeSeatRosterConfirmation, decideSeatRosterConfirmationForWebsite, prepareSeatRosterConfirmation, readSeatRosterConfirmation, readSeatRosterConfirmationForWebsite,
  PORTAL_BLOCKLIST_CONFIRMATION_TARGET, preparePortalBlocklistConfirmation, decidePortalBlocklistConfirmationForWebsite,
  consumePortalBlocklistRemovalConfirmation,
  SEAT_ROSTER_CONFIRMATION_TARGET, type SeatRosterWebsiteConfirmationHooks, type SeatRosterWebsiteTransactionHost,
  type ConfirmationActor, type ConfirmationIntent, type ConfirmationSurface,
} from "./business-action-confirmation";
import { handleBusinessActionConfirmationWebsiteRequest, handleQcDrawConfirmationWebsiteRequest } from "./website-routes";
import { businessActionConfirmationApiPath } from "./business-action-confirmation-paths";
import { BUSINESS_ACTION_EXTERNAL_APPROVAL_SCHEMA } from "./business-action-contract";
import {
  bindBusinessActionPairing, claimBusinessActionDevice, classifyBusinessActionAccessToken,
  lookupBusinessActionPairing, requestBusinessActionPairing,
} from "./business-action-device";
import { addBusinessMember, claimBusinessAccessToken, createBusinessWorkspace, databaseNow, enableBusinessActionChannel } from "./business-action.mysql-test-fixtures";

const cookie = vi.hoisted(() => ({ sessionKey: "", workspaceId: "" }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get(name: string) {
      if (name === SESSION_ID_COOKIE) return { value: cookie.sessionKey };
      if (name === ACTIVE_WORKSPACE_COOKIE) return { value: cookie.workspaceId };
      if (name === UI_LOCALE_COOKIE) return { value: "en-US" };
    },
  }),
}));

const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
if (process.env.HELM_CONFIRMATION_MYSQL_TEST === "1" && !databaseUrl) {
  throw new Error("Confirmation website tests require an isolated MySQL URL.");
}
const mysql = databaseUrl ? describe.sequential : describe.skip;
const capability = "fixture.record.approve";
const route = "fixture/records:POST";
const issuer = "https://issuer.example.test";
const summary = "Approve record ••• 1 <sample>";
const password = `Fixture-${randomUUID()}`;

function prepareTicket(actor: ConfirmationActor, intent: ConfirmationIntent, surface?: ConfirmationSurface, ticketSummary = summary) {
  return runWithWriteConflictRetry(
    () => db.$transaction(
      tx => prepareBusinessActionConfirmation(tx, actor, intent, ticketSummary, surface),
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
    { maxAttempts: 8 },
  );
}

mysql("operator terminal action confirmation website against MySQL", () => {
  let workspaceId: string, otherWorkspaceId: string, userId: string, membershipId: string, connectionId: string;
  let ownerKey: string, otherUserKey: string, wrongWorkspaceKey: string, nonPasswordKey: string, unseatedKey: string;
  let unseatedSessionId: string, ownerSessionId: string;
  let operatorActor: MemberMcpActor;
  let terminal: ConfirmationActor;
  let targetMembershipId: string;
  let ticketSession: { key: string; id: string }, ticketUnseatedSessionId: string;

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== databaseUrl) throw new Error("Use the isolated fixture database.");
    enableBusinessActionChannel([route]);
    const now = await databaseNow();
    const suffix = randomUUID();
    const email = `website-operator-${suffix}@example.test`;
    workspaceId = await createBusinessWorkspace(`website-confirmation-${suffix}`, [capability]);
    otherWorkspaceId = await createBusinessWorkspace(`website-other-${suffix}`, [capability]);
    const operator = await addBusinessMember(workspaceId, email, WorkspaceRole.OPERATOR, now);
    const admin = await addBusinessMember(workspaceId, `website-admin-${suffix}@example.test`, WorkspaceRole.ADMIN, now);
    operatorActor = operator.actor;
    await addBusinessMember(otherWorkspaceId, email, WorkspaceRole.OPERATOR, now);
    userId = operator.actor.userId;
    membershipId = operator.membershipId;
    cookie.workspaceId = workspaceId;
    await db.user.update({ where: { id: userId }, data: { passwordHash: hashPassword(password), passwordSetAt: now } });
    ({ connectionId } = await claimBusinessAccessToken(operator, admin, [capability], now));

    async function session(subject: string, scope: string | null, providerType: string = AUTH_SESSION_PROVIDER_TYPES.PASSWORD) {
      const key = randomUUID();
      const row = await db.authSession.create({ data: {
        userId: subject, activeWorkspaceId: scope, providerType,
        sessionKeyHash: createHash("sha256").update(key).digest("hex"),
        expiresAt: new Date(now.getTime() + 3_600_000),
      } });
      return { key, id: row.id };
    }
    ({ key: ownerKey, id: ownerSessionId } = await session(userId, workspaceId));
    otherUserKey = (await session(admin.actor.userId, workspaceId)).key;
    wrongWorkspaceKey = (await session(userId, otherWorkspaceId)).key;
    nonPasswordKey = (await session(userId, workspaceId, AUTH_SESSION_PROVIDER_TYPES.EMAIL_ENTRY)).key;
    ({ key: unseatedKey, id: unseatedSessionId } = await session(userId, null));

    // The audit fault checks also apply to existing rows. Keep every ticket in
    // the mixed-limit and dedicated decision tests on a separate connection.
    const scope = await createBusinessWorkspace(`ticket-review-${suffix}`, [capability]);
    const member = await addBusinessMember(scope, `ticket-member-${suffix}@example.test`, WorkspaceRole.OPERATOR, now);
    const approver = await addBusinessMember(scope, `ticket-admin-${suffix}@example.test`, WorkspaceRole.ADMIN, now);
    targetMembershipId = approver.membershipId;
    await db.user.update({ where: { id: member.actor.userId }, data: { passwordHash: hashPassword(password), passwordSetAt: now } });
    const device = await claimBusinessAccessToken(member, approver, [capability], now);
    const classified = await classifyBusinessActionAccessToken(device.accessToken);
    if (!classified.ok) throw new Error("Fixture device authorization failed.");
    terminal = { ...classified, route, capability };
    ticketSession = await session(terminal.userId, scope);
    ticketUnseatedSessionId = (await session(terminal.userId, null)).id;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.$disconnect();
  });

  async function ticket(reauth = false, ticketSummary = summary) {
    const row = await prepareTicket({ userId, workspaceId, connectionId, capability, route }, {
      operationKey: randomUUID(), body: { reference: "synthetic-record", version: 1 }, approval: { kind: "presence" }, reauth,
    }, undefined, ticketSummary);
    cookie.sessionKey = ownerKey;
    return row.confirmationRef;
  }

  function routeContext(confirmationRef: string) {
    return { params: Promise.resolve({ confirmationRef }) };
  }

  async function decide(ref: string, body: object, options: { origin?: string; site?: string; contentType?: string } = {}) {
    return POST(new Request(`${issuer}${businessActionConfirmationApiPath(ref)}`, {
      method: "POST",
      headers: {
        origin: options.origin ?? issuer, "sec-fetch-site": options.site ?? "same-origin",
        "content-type": options.contentType ?? "application/json",
      },
      body: JSON.stringify(body),
    }), routeContext(ref));
  }

  async function expectIsolatedAudits(refs: string[], count: number) {
    const rows = await db.auditLog.findMany({ where: { targetId: { in: refs } }, select: { payload: true } });
    expect(rows).toHaveLength(count);
    for (const { payload } of rows) {
      expect(payload).toContain(terminal.connectionId);
      expect(payload).not.toContain(connectionId);
    }
  }

  async function expectTerminalAudit(ref: string, action: "CANCELLED" | "CONSUMED") {
    const events = await db.auditLog.findMany({
      where: { targetId: ref, actionType: `BUSINESS_ACTION_CONFIRMATION_${action}` },
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      workspaceId: terminal.workspaceId, userId: terminal.userId, actor: "Operator terminal",
      actorType: "USER", targetType: "BusinessActionConfirmation",
    });
    expect(JSON.parse(events[0].payload!)).toEqual({ capability, connectionId: terminal.connectionId, surface: "dedicated_ticket" });
  }

  async function expectTerminalAuditRollback(
    ref: string, action: "CANCELLED" | "CONSUMED",
    transition: (tx: Prisma.TransactionClient, actor: ConfirmationActor) => Promise<unknown>,
  ) {
    const before = await stored(ref);
    const target = () => db.membership.findUniqueOrThrow({ where: { id: targetMembershipId }, select: { role: true } });
    expect(await target()).toEqual({ role: WorkspaceRole.ADMIN });
    const audits = () => db.auditLog.findMany({ where: { targetId: ref }, orderBy: { id: "asc" } });
    const original = await audits();
    for (const actor of [
      { ...terminal, workspaceId: otherWorkspaceId }, { ...terminal, userId },
      { ...terminal, connectionId }, { ...terminal, grantId: randomUUID() },
    ]) {
      await expect(db.$transaction(tx => transition(tx, actor), { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }))
        .rejects.toMatchObject({ code: "not_found" });
    }
    expect(await stored(ref)).toEqual(before);
    expect(await audits()).toEqual(original);
    await failAuditInsert(action, async constraint => {
      await expect(db.$transaction(async tx => {
        // A synthetic business write must roll back with the ticket.
        await tx.membership.update({ where: { id: targetMembershipId }, data: { role: WorkspaceRole.REVIEWER } });
        return transition(tx, terminal);
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })).rejects.toThrow(constraint);
      expect(await target()).toEqual({ role: WorkspaceRole.ADMIN });
      expect(await stored(ref)).toEqual(before);
      expect(await audits()).toEqual(original);
    }, terminal.connectionId);
    await expect(db.$transaction(async tx => {
      await transition(tx, terminal);
      throw new Error("Fixture business write failed");
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })).rejects.toThrow("Fixture business write failed");
    expect(await stored(ref)).toEqual(before);
    expect(await audits()).toEqual(original);
  }

  it.each(["confirm", "reject"] as const)("isolates a dedicated ticket through website %s and replay", async kind => {
    const website = { authSessionId: ticketSession.id, userId: terminal.userId, workspaceId: terminal.workspaceId };
    const operationKey = randomUUID();
    const digest = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
    // The synthetic action reviews another membership. Serializable reads hold shared locks until commit.
    async function review(tx: Prisma.TransactionClient, subject: typeof website) {
      const { userId, workspaceId, authSessionId } = subject;
      const member = await tx.membership.findUnique({
        where: { workspaceId_userId: { workspaceId, userId } },
        select: { role: true, status: true, accessScope: true },
      });
      if (member?.role !== WorkspaceRole.OPERATOR || member.status !== "ACTIVE" || member.accessScope !== null) return null;
      const target = await tx.membership.findFirst({
        where: { id: targetMembershipId, workspaceId, status: "ACTIVE" },
        select: { id: true, role: true, joinedAt: true },
      });
      if (!target) return null;
      const command = digest(operationKey, workspaceId, userId, target.id);
      const terms = digest(command, target.role, target.joinedAt.toISOString());
      const intent: ConfirmationIntent = { operationKey, reauth: true, approval: { kind: "presence" }, body: { command, terms } };
      return { intent, view: digest(authSessionId, terms) };
    }
    const run = <T,>(work: (tx: Prisma.TransactionClient) => Promise<T>) => runWithWriteConflictRetry(
      () => db.$transaction(work, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }),
      { maxAttempts: 8 },
    );
    const preview = await run(tx => review(tx, website));
    if (!preview) throw new Error("Fixture review unavailable.");
    const { intent, view } = preview;
    const host = {
      route, capability, surface: "fixture_ticket",
      async qualify(tx, ticket) {
        if (ticket.authSessionId !== ticketSession.id || ticket.connectionId !== terminal.connectionId ||
            ticket.grantId !== terminal.grantId) return null;
        const current = await review(tx, ticket);
        return current?.view === ticket.view ? current.intent : null;
      },
    } satisfies TicketHost;
    const executor = bindTicketHost({ route, capability, surface: host.surface });
    const { decideTicket: decideBound } = bindTicketHost(host);
    const issue = (input = intent) => run(async tx => {
      expect(await review(tx, website)).toEqual(preview);
      const receipt = await executor.prepareTicket(tx, terminal, input, { lock: "pending_tickets" });
      const row = await tx.businessActionConfirmation.findUniqueOrThrow({
        where: { id: receipt.confirmationRef }, select: { route: true, capability: true },
      });
      expect(receipt.surface).toBe(host.surface);
      expect(executor.matchesTicketTarget(row)).toBe(true);
      expect(row).toEqual({ route: host.route, capability: `ticket:${host.surface}:${host.capability}` });
      return receipt;
    });
    const prepared = await issue();
    const ref = prepared.confirmationRef;
    const original = await stored(ref);
    expect(original).toMatchObject({ capability: "ticket:fixture_ticket:fixture.record.approve", route, status: "pending", reauth: true });
    expect(prepared).toEqual({ confirmationRef: ref, surface: host.surface, state: "pending", expiresAt: original.expiresAt.toISOString() });
    const audits = () => db.auditLog.findMany({ where: { targetId: ref }, select: { id: true, actionType: true } });
    const before = await audits();
    expect(before).toEqual([{ id: expect.any(String), actionType: "BUSINESS_ACTION_CONFIRMATION_PREPARED" }]);
    expect(await issue()).toEqual(prepared);
    await expect(issue({ ...intent, body: { ...intent.body, terms: "d".repeat(64) } }))
      .rejects.toMatchObject({ code: "idempotency_conflict" });

    const missing = { code: "not_found" };
    const previous = { ...cookie };
    cookie.sessionKey = ticketSession.key;
    cookie.workspaceId = terminal.workspaceId;
    try {
      expect(await getCurrentBusinessActionConfirmationSessionOrNull()).toMatchObject(website);
      await expect(Page(routeContext(ref))).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
      await expect(readBusinessActionConfirmationForWebsite(website, ref)).rejects.toMatchObject(missing);
      for (const decision of [{ kind: "confirm", password }, { kind: "reject" }] as const) {
        await expect(decideBusinessActionConfirmation(website, ref, decision)).rejects.toMatchObject(missing);
        expect((await decide(ref, decision)).status).toBe(404);
      }
    } finally {
      Object.assign(cookie, previous);
    }
    const decision = kind === "confirm" ? { kind, password } : { kind };
    const submit = (who = website, presented = view) => decideBound(who, ref, decision, presented);
    await expect(submit({ ...website, workspaceId: otherWorkspaceId })).rejects.toMatchObject(missing);
    await expect(submit({ ...website, userId: randomUUID() })).rejects.toMatchObject(missing);
    await expect(submit(website, "e".repeat(64))).rejects.toMatchObject(missing);
    await expect(submit({ ...website, authSessionId: ticketUnseatedSessionId })).rejects.toMatchObject({ code: "reauthentication_required" });
    const changeTarget = (role: WorkspaceRole) => db.membership.update({ where: { id: targetMembershipId }, data: { role } });
    await changeTarget(WorkspaceRole.REVIEWER);
    try {
      await expect(submit()).rejects.toMatchObject(missing);
    } finally {
      await changeTarget(WorkspaceRole.ADMIN);
    }
    const changeReviewer = (role: WorkspaceRole) => db.membership.update({
      where: { workspaceId_userId: { workspaceId: website.workspaceId, userId: website.userId } }, data: { role },
    });
    await changeReviewer(WorkspaceRole.MEMBER);
    try {
      await expect(submit()).rejects.toMatchObject(missing);
    } finally {
      await changeReviewer(WorkspaceRole.OPERATOR);
    }
    expect(await stored(ref)).toEqual(original);
    expect(await audits()).toEqual(before);

    if (decision.kind === "confirm") {
      const verified: boolean[] = [];
      const qualify: TicketHost["qualify"] = async (tx, ticket) => {
        const current = await host.qualify(tx, ticket);
        if (!current) return null;
        const session = await tx.authSession.findUniqueOrThrow({
          where: { id: ticket.authSessionId }, select: { passwordVerifiedAt: true },
        });
        verified.push(session.passwordVerifiedAt !== null);
        return session.passwordVerifiedAt
          ? { ...current, body: { ...current.body, terms: "f".repeat(64) } }
          : current;
      };
      await expect(withTicketHost({ ...host, qualify }, () => decideTicket(website, ref, decision, view)))
        .rejects.toMatchObject(missing);
      expect(verified).toEqual([false, true]);
      expect(await stored(ref)).toEqual(original);
      expect(await audits()).toEqual(before);
    }

    const state = kind === "confirm" ? "confirmed" : "rejected";
    await expect(submit()).resolves.toMatchObject({ confirmationRef: ref, state });
    await expect(submit()).rejects.toMatchObject({ code: `confirmation_${state}` });
    await expect(readBusinessActionConfirmationForWebsite(website, ref)).rejects.toMatchObject(missing);
    expect(await audits()).toHaveLength(2);
    expect(await audits()).toContainEqual({ id: expect.any(String), actionType: `BUSINESS_ACTION_CONFIRMATION_${state.toUpperCase()}` });
    await expectIsolatedAudits([ref], 2);
    if (kind === "confirm") {
      expect(await stored(ref)).toMatchObject({ confirmedSessionId: ticketSession.id, passwordVerifiedAt: expect.any(Date), method: "website" });
      await expectTerminalAuditRollback(ref, "CONSUMED", (tx, actor) => executor.consumeTicket(tx, actor, ref, intent));
      const consume = () => run(async tx => {
        expect(await review(tx, website)).toEqual(preview);
        const proof = await executor.consumeTicket(tx, terminal, ref, intent);
        const consumed = await tx.businessActionConfirmation.findUniqueOrThrow({ where: { id: ref } });
        expect(executor.matchesTicketTarget(consumed)).toBe(true);
        expect(consumed).toMatchObject({
          route: host.route, capability: `ticket:${host.surface}:${host.capability}`, status: "consumed",
          connectionId: terminal.connectionId, grantId: terminal.grantId, confirmedSessionId: ticketSession.id,
          operationKeyDigest: original.operationKeyDigest, inputDigest: original.inputDigest, reauth: true,
        });
        expect(consumed.confirmedAt?.toISOString()).toBe(proof.confirmedAt);
        return proof;
      });
      await expect(consume()).resolves.toMatchObject({ confirmationRef: ref, method: "website" });
      await expect(consume()).rejects.toMatchObject({ code: "confirmation_consumed" });
      await expectTerminalAudit(ref, "CONSUMED");
      await expectIsolatedAudits([ref], 3);
    }
  });

  it("binds a dual approval ticket to stored members and refuses it while either is inactive", async () => {
    const now = await databaseNow();
    const suffix = randomUUID();
    const scope = await createBusinessWorkspace(`ticket-members-${suffix}`, [capability]);
    const member = await addBusinessMember(scope, `ticket-holder-${suffix}@example.test`, WorkspaceRole.OPERATOR, now);
    const admin = await addBusinessMember(scope, `ticket-owner-${suffix}@example.test`, WorkspaceRole.ADMIN, now);
    const requester = await addBusinessMember(scope, `ticket-requester-${suffix}@example.test`, WorkspaceRole.OPERATOR, now);
    const { userId: holderId } = member.actor;
    await db.user.update({ where: { id: holderId }, data: { passwordHash: hashPassword(password), passwordSetAt: now } });
    const device = await claimBusinessAccessToken(member, admin, [capability], now);
    const classified = await classifyBusinessActionAccessToken(device.accessToken);
    if (!classified.ok) throw new Error("Fixture device authorization failed.");
    const actor = { ...classified, route, capability };
    const session = await db.authSession.create({ data: {
      userId: holderId, activeWorkspaceId: scope, providerType: AUTH_SESSION_PROVIDER_TYPES.PASSWORD,
      sessionKeyHash: createHash("sha256").update(randomUUID()).digest("hex"), expiresAt: new Date(now.getTime() + 3_600_000),
    } });
    const request = (requesterUserId: string): ConfirmationIntent => ({
      operationKey: randomUUID(), reauth: true, approval: { kind: "dual_approval", requesterUserId },
      body: { command: "a".repeat(64), terms: "b".repeat(64) },
    });
    const intent = request(requester.actor.userId);
    const view = "c".repeat(64);
    const host = bindTicketHost({
      route, capability, surface: "fixture_ticket", qualify: async (_tx, ticket) => ticket.view === view ? intent : null,
    });
    const run = <T,>(work: (tx: Prisma.TransactionClient) => Promise<T>) => runWithWriteConflictRetry(
      () => db.$transaction(work, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }),
      { maxAttempts: 8 },
    );
    const issue = (input: ConfirmationIntent) => run(tx => host.prepareTicket(tx, actor, input, { lock: "pending_tickets" }));

    await expect(issue(request(holderId))).rejects.toMatchObject({ code: "self_approval" });
    await expect(issue(request(holderId.toUpperCase()))).rejects.toMatchObject({ code: "self_approval" });
    await expect(issue(request(requester.actor.userId.toUpperCase()))).rejects.toMatchObject({ code: "approval_requester_required" });
    await expect(issue(request(terminal.userId))).rejects.toMatchObject({ code: "approval_requester_required" });
    expect(await db.businessActionConfirmation.count({ where: { workspaceId: scope } })).toBe(0);

    const { confirmationRef: ref } = await issue(intent);
    await host.decideTicket({ authSessionId: session.id, userId: holderId, workspaceId: scope }, ref, { kind: "confirm", password }, view);
    const confirmed = await stored(ref);
    expect(confirmed.status).toBe("confirmed");
    const consume = () => run(tx => host.consumeTicket(tx, actor, ref, intent));
    const setStatus = (id: string, status: "ACTIVE" | "INACTIVE") => db.membership.update({ where: { id }, data: { status } });
    for (const [id, code] of [[requester.membershipId, "approval_requester_required"], [member.membershipId, "not_found"]]) {
      await setStatus(id, "INACTIVE");
      try {
        await expect(consume()).rejects.toMatchObject({ code });
      } finally {
        await setStatus(id, "ACTIVE");
      }
      expect(await stored(ref)).toEqual(confirmed);
    }
    await expect(consume()).resolves.toMatchObject({ confirmationRef: ref, method: "website" });
    const events = await db.auditLog.findMany({ where: { targetId: ref }, select: { payload: true } });
    expect(events).toHaveLength(3);
    for (const { payload } of events) expect(JSON.parse(payload!)).toMatchObject({ surface: "dedicated_ticket" });
  });

  it("counts dedicated and ordinary pending tickets together and releases a cancelled slot", async () => {
    const host = { surface: "fixture_ticket", route, capability };
    const run = <T,>(work: (tx: Prisma.TransactionClient) => Promise<T>) => runWithWriteConflictRetry(
      () => withTicketHost(host, () => db.$transaction(work, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })),
      { maxAttempts: 8 },
    );
    const issue = () => run(tx => prepareDedicated(tx, terminal, {
      operationKey: randomUUID(), reauth: true, approval: { kind: "presence" },
      body: { command: "a".repeat(64), terms: "b".repeat(64) },
    }, { lock: "pending_tickets" }));
    const issueOrdinary = async () => (await prepareTicket(terminal, {
      operationKey: randomUUID(), body: { reference: "synthetic-record", version: 1 }, approval: { kind: "presence" }, reauth: false,
    })).confirmationRef;
    const ordinary = await issueOrdinary();
    const refs: string[] = [];
    for (let i = 0; i < 4; i++) refs.push((await issue()).confirmationRef);
    await expect(issue()).rejects.toMatchObject({ code: "pending_limit" });
    await expect(issueOrdinary()).rejects.toMatchObject({ code: "pending_limit" });
    const cancel = (ref: string) => run(tx => cancelBusinessActionConfirmation(tx, terminal, ref));
    const executor = bindTicketHost(host);
    await expectTerminalAuditRollback(refs[0], "CANCELLED", (tx, actor) => executor.cancelTicket(tx, actor, refs[0]));
    await cancel(refs[0]);
    await expect(cancel(refs[0])).rejects.toMatchObject({ code: "confirmation_cancelled" });
    refs.push((await issue()).confirmationRef);
    for (const ref of refs.slice(1)) await cancel(ref);
    await db.$transaction(tx => cancelBusinessActionConfirmation(tx, terminal, ordinary));
    await expectIsolatedAudits([ordinary], 1);
    for (const ref of refs) {
      await expectTerminalAudit(ref, "CANCELLED");
      await expectIsolatedAudits([ref], 2);
    }
    expect(await db.auditLog.count({ where: {
      targetId: { in: [ordinary, ...refs] }, actionType: "BUSINESS_ACTION_CONFIRMATION_PREPARED",
    } })).toBe(6);
  });

  it("keeps case term renewal private and commits the password-backed host proof with the fixed intent", async () => {
    const target = CASE_TERM_RENEWAL_CONFIRMATION_TARGET;
    enableBusinessActionChannel([route, target.route]);
    const now = await databaseNow();
    const suffix = randomUUID();
    const scope = await createBusinessWorkspace(`term-renewal-${suffix}`, [target.capability]);
    const owner = await addBusinessMember(scope, `term-owner-${suffix}@example.test`, WorkspaceRole.OWNER, now);
    const approver = await addBusinessMember(scope, `term-admin-${suffix}@example.test`, WorkspaceRole.ADMIN, now);
    const subject = owner.actor.userId;
    await db.user.update({ where: { id: subject }, data: { passwordHash: hashPassword(password), passwordSetAt: now } });
    const access = await claimBusinessAccessToken(owner, approver, [target.capability], now);
    const classified = await classifyBusinessActionAccessToken(access.accessToken);
    if (!classified.ok) throw new Error("Fixture device authorization failed.");
    const identity = { ...classified, ...target };
    const auth = await db.authSession.create({ data: {
      userId: subject, activeWorkspaceId: scope, providerType: AUTH_SESSION_PROVIDER_TYPES.PASSWORD,
      sessionKeyHash: createHash("sha256").update(randomUUID()).digest("hex"),
      expiresAt: new Date(now.getTime() + 3_600_000),
    } });
    const website = { authSessionId: auth.id, userId: subject, workspaceId: scope };
    const binding = { operationKey: randomUUID(), reviewDigest: "a".repeat(64) };
    const genericIntent: ConfirmationIntent = {
      operationKey: binding.operationKey, approval: { kind: "presence" }, reauth: true, body: { reviewDigest: binding.reviewDigest },
    };
    const transaction = <T>(work: (tx: Prisma.TransactionClient) => Promise<T>) =>
      db.$transaction(work, { isolationLevel: "Serializable" });
    const host = { transaction };
    const missing = { code: "not_found" };
    const auditCount = (actionType: string) => db.auditLog.count({ where: { workspaceId: scope, actionType } });
    const append = async (tx: Prisma.TransactionClient, ref: string, actionType: string) => {
      await tx.auditLog.create({ data: {
        workspaceId: scope, userId: subject, actor: "Fixture owner", actorType: "USER", actionType,
        targetType: "BusinessActionConfirmation", targetId: ref, summary: "Test immutable review binding",
      } });
    };
    let failPrepare = true, failDecision = true, bound = binding;
    const prepare = (intent = binding) => runWithWriteConflictRetry(() => transaction(tx => prepareCaseTermRenewalConfirmation(tx, identity, intent,
      async (writer, ref) => {
        expect(writer).toBe(tx);
        await append(writer, ref, "FIXTURE_RENEWAL_BINDING");
        if (failPrepare) throw new Error("Fixture binding append failed");
      },
    )), { maxAttempts: 8 });
    const qualify: CaseTermRenewalWebsiteConfirmationHooks["qualify"] = async (tx, ticket) => {
      const record = await tx.auditLog.findFirst({ where: {
        workspaceId: scope, targetId: ticket.confirmationRef, actionType: "FIXTURE_RENEWAL_BINDING",
      }, select: { id: true } });
      return record && ticket.authSessionId === auth.id ? bound : null;
    };
    const recordVerifiedConfirmation: CaseTermRenewalWebsiteConfirmationHooks["recordVerifiedConfirmation"] = async (tx, proof) => {
      const ticket = await tx.businessActionConfirmation.findUniqueOrThrow({ where: { id: proof.confirmationRef } });
      expect(ticket).toMatchObject({ status: "confirmed", inputDigest: proof.inputDigest, confirmedSessionId: auth.id, grantId: classified.grantId });
      expect(proof).toMatchObject({ authSessionId: auth.id, userId: subject, workspaceId: scope, passwordVerifiedAt: expect.any(Date) });
      await append(tx, proof.confirmationRef, "FIXTURE_RENEWAL_PROOF");
      if (failDecision) throw new Error("Fixture proof append failed");
    };
    const prior = process.env.HELM_CASE_TERM_RENEWAL_CONFIRMATION_ENABLED;
    vi.stubEnv("HELM_CASE_TERM_RENEWAL_CONFIRMATION_ENABLED", "false");
    try {
      await expect(prepare()).rejects.toMatchObject(missing);
      vi.stubEnv("HELM_CASE_TERM_RENEWAL_CONFIRMATION_ENABLED", "true");
      await expect(prepareTicket(identity, genericIntent)).rejects.toMatchObject(missing);
      await expect(prepareTicket({ ...identity, route }, genericIntent)).rejects.toMatchObject(missing);
      await expect(prepareTicket({ ...identity, capability }, genericIntent)).rejects.toMatchObject(missing);
      await expect(prepare()).rejects.toThrow("Fixture binding append failed");
      expect(await auditCount("FIXTURE_RENEWAL_BINDING")).toBe(0);
      expect(await db.businessActionConfirmation.count({ where: { workspaceId: scope } })).toBe(0);
      failPrepare = false;
      const pending = await prepare();
      const ref = pending.confirmationRef;
      expect(await prepare()).toEqual(pending);
      expect(await auditCount("FIXTURE_RENEWAL_BINDING")).toBe(1);
      await expect(prepare({ ...binding, reviewDigest: "b".repeat(64) })).rejects.toMatchObject({ code: "idempotency_conflict" });
      await expect(readBusinessActionConfirmation(identity, ref)).rejects.toMatchObject(missing);
      await expect(readBusinessActionConfirmationForWebsite(website, ref)).rejects.toMatchObject(missing);
      await expect(decideBusinessActionConfirmation(website, ref, { kind: "confirm", password })).rejects.toMatchObject(missing);
      await expect(transaction(tx => cancelBusinessActionConfirmation(tx, identity, ref))).rejects.toMatchObject(missing);
      await expect(transaction(tx => consumeBusinessActionConfirmation(tx, identity, ref, genericIntent))).rejects.toMatchObject(missing);
      await expect(readCaseTermRenewalConfirmationForWebsite({ ...website, workspaceId: otherWorkspaceId }, ref, qualify, host))
        .rejects.toMatchObject(missing);
      vi.stubEnv("HELM_CASE_TERM_RENEWAL_CONFIRMATION_ENABLED", "false");
      await expect(readCaseTermRenewalConfirmationForWebsite(website, ref, qualify, host)).rejects.toMatchObject(missing);
      vi.stubEnv("HELM_CASE_TERM_RENEWAL_CONFIRMATION_ENABLED", "true");
      expect(await readCaseTermRenewalConfirmationForWebsite(website, ref, qualify, host)).toMatchObject({ state: "pending", reauth: true });
      const decide = (given = password) => decideCaseTermRenewalConfirmationForWebsite(website, ref, { kind: "confirm", password: given },
        { qualify, recordVerifiedConfirmation }, host);
      await db.membership.update({ where: { id: owner.membershipId }, data: { role: WorkspaceRole.ADMIN } });
      await expect(decide()).rejects.toMatchObject(missing);
      await db.membership.update({ where: { id: owner.membershipId }, data: { role: WorkspaceRole.OWNER } });
      bound = { ...binding, reviewDigest: "c".repeat(64) };
      await expect(decide()).rejects.toMatchObject(missing);
      bound = binding;
      await expect(decide("wrong fixture password")).rejects.toMatchObject({ code: "password_invalid" });
      await expect(decide()).rejects.toThrow("Fixture proof append failed");
      expect(await auditCount("FIXTURE_RENEWAL_PROOF")).toBe(0);
      expect(await auditCount("BUSINESS_ACTION_CONFIRMATION_CONFIRMED")).toBe(0);
      expect(await db.businessActionConfirmation.findUniqueOrThrow({ where: { id: ref } })).toMatchObject({ status: "pending" });
      failDecision = false;
      expect(await decide()).toMatchObject({ state: "confirmed" });
      expect(await auditCount("FIXTURE_RENEWAL_PROOF")).toBe(1);
      expect(await auditCount("BUSINESS_ACTION_CONFIRMATION_CONFIRMED")).toBe(1);
      await expect(transaction(tx => consumeBusinessActionConfirmation(tx, identity, ref, genericIntent))).rejects.toMatchObject(missing);
      await expect(decide()).rejects.toMatchObject({ code: "confirmation_confirmed" });
      const consume = (subject = identity, candidate = binding, fail = false, proofPresent = true) =>
        runWithWriteConflictRetry(() => transaction(async tx => {
          const result = await consumeCaseTermRenewalConfirmation(tx, subject, ref, candidate, async (client, proof) => {
            expect(client).toBe(tx);
            expect(proof).toMatchObject({ confirmationRef: ref, authSessionId: auth.id, workspaceId: scope,
              userId: identity.userId, connectionId: identity.connectionId, grantId: identity.grantId, confirmedAt: expect.any(Date) });
            return proofPresent && !!await client.auditLog.findFirst({
              where: { workspaceId: scope, targetId: ref, actionType: "FIXTURE_RENEWAL_PROOF" }, select: { id: true },
            });
          });
          if (fail) throw new Error("Fixture rolled back after consuming");
          return result;
        }), { maxAttempts: 4 });
      await expect(consume({ ...identity, userId: approver.actor.userId })).rejects.toMatchObject(missing);
      await expect(consume({ ...identity, connectionId: "fixture-other-connection" })).rejects.toMatchObject(missing);
      await expect(consume(identity, { ...binding, reviewDigest: "d".repeat(64) })).rejects.toMatchObject({ code: "binding_mismatch" });
      await expect(consume(identity, binding, false, false)).rejects.toMatchObject(missing);
      const stored = await db.businessActionConfirmation.findUniqueOrThrow({ where: { id: ref } });
      await db.businessActionConfirmation.update({ where: { id: ref }, data: { expiresAt: new Date(0) } });
      await expect(consume()).rejects.toMatchObject({ code: "confirmation_expired" });
      await db.businessActionConfirmation.update({ where: { id: ref }, data: { expiresAt: stored.expiresAt } });
      const originalGrant = await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: identity.connectionId } });
      await db.aiDeviceGrant.update({ where: { id: originalGrant.id }, data: { revokedAt: await databaseNow() } });
      await expect(consume()).rejects.toMatchObject(missing);
      await db.aiDeviceGrant.update({ where: { id: originalGrant.id }, data: { revokedAt: null } });
      await expect(consume(identity, binding, true)).rejects.toThrow("Fixture rolled back after consuming");
      const read = () => transaction(tx => readCaseTermRenewalConfirmation(tx, identity, ref));
      expect(await read()).toMatchObject({ confirmationRef: ref, state: "confirmed" });
      const race = await Promise.allSettled([consume(), consume()]);
      expect(race.filter(result => result.status === "fulfilled")).toHaveLength(1);
      expect(race.find(result => result.status === "rejected")).toMatchObject({ reason: { code: "confirmation_consumed" } });
      expect(await read()).toMatchObject({ confirmationRef: ref, state: "consumed" });

      const actionType = "BUSINESS_ACTION_CONFIRMATION_RENEWAL_INVALIDATED";
      const approved = async () => {
        const candidate = { ...binding, operationKey: randomUUID() };
        const ticket = await prepare(candidate);
        bound = candidate;
        await decideCaseTermRenewalConfirmationForWebsite(website, ticket.confirmationRef, { kind: "confirm", password },
          { qualify, recordVerifiedConfirmation }, host);
        return { candidate, ref: ticket.confirmationRef };
      };
      const hasProof = async (tx: Prisma.TransactionClient, targetRef: string) => !!await tx.auditLog.findFirst({
        where: { workspaceId: scope, targetId: targetRef, actionType: "FIXTURE_RENEWAL_PROOF" }, select: { id: true },
      });
      let targetChanged = true, allowProof = true, failRead = false;
      const stale = await approved();
      const invalidate = (ticket = stale, actor = identity, fail = false) =>
        runWithWriteConflictRetry(() => transaction(async tx => {
          const result = await cancelStaleCaseTermRenewalConfirmation(tx, actor, ticket.ref, ticket.candidate, async (client, proof) => {
            expect(client).toBe(tx);
            expect(proof).toMatchObject({ confirmationRef: ticket.ref, authSessionId: auth.id, workspaceId: scope,
              userId: identity.userId, connectionId: identity.connectionId, grantId: identity.grantId, confirmedAt: expect.any(Date) });
            if (failRead) throw new Error("Host target lookup failed");
            return targetChanged && allowProof && await hasProof(client, proof.confirmationRef) ? "verified_target_drift" : null;
          });
          if (fail) throw new Error("Host rolled back the stale decision");
          return result;
        }), { maxAttempts: 4 });
      const consumeOriginal = (ticket = stale) => runWithWriteConflictRetry(() => transaction(tx =>
        consumeCaseTermRenewalConfirmation(tx, identity, ticket.ref, ticket.candidate,
          async (client, proof) => !targetChanged && await hasProof(client, proof.confirmationRef))), { maxAttempts: 4 });

      const approvedBefore = await db.businessActionConfirmation.findUniqueOrThrow({ where: { id: stale.ref } });
      const proofCount = await auditCount("FIXTURE_RENEWAL_PROOF");
      vi.stubEnv("HELM_CASE_TERM_RENEWAL_CONFIRMATION_ENABLED", "false");
      await expect(invalidate()).rejects.toMatchObject(missing);
      vi.stubEnv("HELM_CASE_TERM_RENEWAL_CONFIRMATION_ENABLED", "true");
      await expect(invalidate(stale, { ...identity, userId: approver.actor.userId })).rejects.toMatchObject(missing);
      await expect(invalidate(stale, { ...identity, workspaceId: otherWorkspaceId })).rejects.toMatchObject(missing);
      await expect(invalidate(stale, { ...identity, grantId: "wrong-grant" })).rejects.toMatchObject(missing);
      await expect(invalidate(stale, { ...identity, connectionId: "wrong-connection" })).rejects.toMatchObject(missing);
      await expect(invalidate(stale, { ...identity, route })).rejects.toMatchObject(missing);
      await expect(invalidate({ ...stale, ref: "wrong-ticket" })).rejects.toMatchObject(missing);
      await expect(invalidate({ ...stale, candidate: { ...stale.candidate, operationKey: randomUUID() } }))
        .rejects.toMatchObject({ code: "binding_mismatch" });
      await expect(invalidate({ ...stale, candidate: { ...stale.candidate, reviewDigest: "b".repeat(64) } }))
        .rejects.toMatchObject({ code: "binding_mismatch" });
      await expect(invalidate({ ref, candidate: binding })).rejects.toMatchObject({ code: "confirmation_consumed" });
      const pendingCandidate = { ...binding, operationKey: randomUUID() };
      const pendingStale = await prepare(pendingCandidate);
      await expect(invalidate({ ref: pendingStale.confirmationRef, candidate: pendingCandidate }))
        .rejects.toMatchObject({ code: "confirmation_pending" });
      await expect(transaction(tx => cancelBusinessActionConfirmation(tx, identity, stale.ref))).rejects.toMatchObject(missing);
      await db.businessActionConfirmation.update({ where: { id: stale.ref }, data: { expiresAt: new Date(0) } });
      await expect(invalidate()).rejects.toMatchObject({ code: "confirmation_expired" });
      await db.businessActionConfirmation.update({ where: { id: stale.ref }, data: { expiresAt: approvedBefore.expiresAt } });
      await db.authSession.update({ where: { id: auth.id }, data: { revokedAt: await databaseNow() } });
      await expect(invalidate()).rejects.toMatchObject({ code: "reauthentication_required" });
      await db.authSession.update({ where: { id: auth.id }, data: { revokedAt: null } });
      await db.aiDeviceGrant.update({ where: { id: originalGrant.id }, data: { revokedAt: await databaseNow() } });
      await expect(invalidate()).rejects.toMatchObject(missing);
      await db.aiDeviceGrant.update({ where: { id: originalGrant.id }, data: { revokedAt: null } });
      for (const branch of ["no-drift", "no-proof", "lookup-error"] as const) {
        targetChanged = branch !== "no-drift";
        allowProof = branch !== "no-proof";
        failRead = branch === "lookup-error";
        if (failRead) await expect(invalidate()).rejects.toThrow("Host target lookup failed");
        else await expect(invalidate()).rejects.toMatchObject(missing);
      }
      failRead = false;
      await expect(transaction(async tx => {
        const failure = vi.spyOn(tx.auditLog, "createMany").mockRejectedValueOnce(new Error("Fixture invalidation audit failed"));
        try {
          return await cancelStaleCaseTermRenewalConfirmation(tx, identity, stale.ref, stale.candidate, async (client, proof) =>
            await hasProof(client, proof.confirmationRef) ? "verified_target_drift" : null);
        } finally {
          failure.mockRestore();
        }
      })).rejects.toThrow("Fixture invalidation audit failed");
      expect(await db.businessActionConfirmation.findUniqueOrThrow({ where: { id: stale.ref } })).toEqual(approvedBefore);
      await expect(invalidate(stale, identity, true)).rejects.toThrow("Host rolled back the stale decision");
      expect(await db.businessActionConfirmation.findUniqueOrThrow({ where: { id: stale.ref } })).toEqual(approvedBefore);
      expect(await auditCount(actionType)).toBe(0);

      const concurrent = await Promise.allSettled([invalidate(), invalidate()]);
      expect(concurrent.filter(result => result.status === "fulfilled")).toHaveLength(1);
      expect(concurrent.find(result => result.status === "rejected")).toMatchObject({ reason: { code: "confirmation_cancelled" } });
      expect(await db.businessActionConfirmation.findUniqueOrThrow({ where: { id: stale.ref } }))
        .toEqual({ ...approvedBefore, status: "cancelled" });
      expect(await auditCount("FIXTURE_RENEWAL_PROOF")).toBe(proofCount);
      const audits = await db.auditLog.findMany({ where: { workspaceId: scope, actionType } });
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ targetId: stale.ref, actorType: "SYSTEM", userId: null, payload: null });

      targetChanged = false;
      await expect(consumeOriginal()).rejects.toMatchObject({ code: "confirmation_cancelled" });
      expect(await prepare(stale.candidate)).toMatchObject({ confirmationRef: stale.ref, state: "cancelled" });
      await expect(prepare({ ...stale.candidate, reviewDigest: "b".repeat(64) }))
        .rejects.toMatchObject({ code: "idempotency_conflict" });

      const contested = await approved();
      const outcomes = await Promise.allSettled([
        consumeOriginal(contested),
        invalidate(contested),
      ]);
      expect(outcomes.filter(result => result.status === "fulfilled")).toHaveLength(1);
      expect(await transaction(tx => readCaseTermRenewalConfirmation(tx, identity, contested.ref)))
        .toMatchObject({ confirmationRef: contested.ref, state: "consumed" });
      expect(await auditCount(actionType)).toBe(1);
      await db.aiDeviceGrant.update({ where: { connectionId: classified.connectionId }, data: { revokedAt: await databaseNow() } });
      await expect(readCaseTermRenewalConfirmationForWebsite(website, ref, qualify, host)).rejects.toMatchObject(missing);
    } finally {
      vi.stubEnv("HELM_CASE_TERM_RENEWAL_CONFIRMATION_ENABLED", prior);
      enableBusinessActionChannel([route]);
    }
  });

  it("binds portal blocklist preparation to the original operation and requires dedicated Password confirmation", async () => {
    const target = PORTAL_BLOCKLIST_CONFIRMATION_TARGET;
    const now = await databaseNow(), suffix = randomUUID();
    const workspaceId = await createBusinessWorkspace(`blocklist-${suffix}`, [target.capability]);
    const member = await addBusinessMember(workspaceId, `blocklist-member-${suffix}@example.test`, WorkspaceRole.ADMIN, now);
    const approver = await addBusinessMember(workspaceId, `blocklist-owner-${suffix}@example.test`, WorkspaceRole.OWNER, now);
    const userId = member.actor.userId;
    await db.user.update({ where: { id: userId }, data: { passwordHash: hashPassword(password), passwordSetAt: now } });
    const access = await claimBusinessAccessToken(member, approver, [target.capability], now);
    const identity = await classifyBusinessActionAccessToken(access.accessToken);
    if (!identity.ok) throw new Error("Fixture device authorization failed.");
    const actor = { ...identity, ...target };
    const makeSession = (providerType: string) => db.authSession.create({
      data: { userId, activeWorkspaceId: workspaceId, providerType,
        sessionKeyHash: createHash("sha256").update(randomUUID()).digest("hex"), expiresAt: new Date(now.getTime() + 3_600_000) },
    });
    const auth = await makeSession(AUTH_SESSION_PROVIDER_TYPES.PASSWORD);
    const nonPassword = await makeSession(AUTH_SESSION_PROVIDER_TYPES.EMAIL_ENTRY);
    const website = { userId, workspaceId, authSessionId: auth.id };
    const subject = { operationKey: randomUUID(), action: "add" as const };
    const remove = { operationKey: subject.operationKey, action: "remove" as const, entryRef: randomUUID() };
    const missing = { code: "not_found" };
    const enterpriseBindingDigest = createHash("sha256").update(randomUUID()).digest("hex");
    const prepare = (input: Parameters<typeof preparePortalBlocklistConfirmation>[2] = subject,
      currentActor = actor, qualify: Parameters<typeof preparePortalBlocklistConfirmation>[3] = async () => enterpriseBindingDigest) => db.$transaction(
      tx => preparePortalBlocklistConfirmation(tx, currentActor, input, qualify), { isolationLevel: "Serializable" },
    );
    const proofCount = () => db.auditLog.count({ where: { workspaceId, actionType: "FIXTURE_BLOCKLIST_PROOF" } });
    const hooks: Parameters<typeof decidePortalBlocklistConfirmationForWebsite>[3] = {
      qualify: async () => ({ intent: subject, enterpriseBindingDigest }),
      async recordVerifiedConfirmation(tx, proof) {
        expect(proof).toMatchObject({ userId, workspaceId, authSessionId: auth.id, connectionId: actor.connectionId, grantId: actor.grantId });
        await tx.auditLog.create({ data: {
          workspaceId, userId, actor: "Fixture operator", actorType: "USER", actionType: "FIXTURE_BLOCKLIST_PROOF",
          targetType: "BusinessActionConfirmation", targetId: proof.confirmationRef, summary: "Record verified blocklist proof",
          payload: JSON.stringify(proof),
        } });
      },
    };
    const initialFlag = process.env.HELM_PORTAL_BLOCKLIST_CONFIRMATION_ENABLED;
    vi.stubEnv("HELM_PORTAL_BLOCKLIST_CONFIRMATION_ENABLED", undefined);
    try {
      await expect(prepare()).rejects.toMatchObject(missing);
      vi.stubEnv("HELM_PORTAL_BLOCKLIST_CONFIRMATION_ENABLED", "true");
      const malformed = { ...subject, unexpected: "synthetic-private-value" };
      await expect(prepare(malformed)).rejects.toMatchObject(missing);
      await expect(prepare(subject, actor, async () => null)).rejects.toMatchObject(missing);
      await expect(prepare(subject, { ...actor, connectionId: randomUUID() })).rejects.toMatchObject(missing);
      await expect(prepare(subject, { ...actor, grantId: randomUUID() })).rejects.toMatchObject(missing);
      await expect(prepare(subject, { ...actor, workspaceId: randomUUID() })).rejects.toMatchObject(missing);
      await expect(prepare(subject, { ...actor, accessDigest: randomUUID() })).rejects.toMatchObject(missing);
      const ticket = await prepare();
      const ref = ticket.confirmationRef;
      expect(await prepare()).toEqual(ticket);
      await expect(prepare(remove)).rejects.toMatchObject({ code: "idempotency_conflict" });
      const intent: ConfirmationIntent = { operationKey: subject.operationKey, body: { action: subject.action },
        approval: { kind: "presence" }, reauth: true };
      await expect(prepareTicket(actor, intent, { externalMemberSurface: "fixture" }, "generic")).rejects.toMatchObject(missing);
      await expect(readBusinessActionConfirmation(actor, ref)).rejects.toMatchObject(missing);
      await expect(readBusinessActionConfirmationForWebsite(website, ref)).rejects.toMatchObject(missing);
      await expect(decideBusinessActionConfirmation(website, ref, { kind: "confirm", password })).rejects.toMatchObject(missing);
      const confirm = (session = website, decision: Parameters<typeof decidePortalBlocklistConfirmationForWebsite>[2] =
        { kind: "confirm", password }, currentHooks = hooks) =>
        decidePortalBlocklistConfirmationForWebsite(session, ref, decision, currentHooks);
      vi.stubEnv("HELM_PORTAL_BLOCKLIST_CONFIRMATION_ENABLED", "false");
      await expect(confirm()).rejects.toMatchObject(missing);
      vi.stubEnv("HELM_PORTAL_BLOCKLIST_CONFIRMATION_ENABLED", "true");
      await expect(confirm({ ...website, authSessionId: nonPassword.id })).rejects.toMatchObject({ code: "reauthentication_required" });
      await expect(confirm(website, { kind: "confirm" })).rejects.toMatchObject({ code: "reauthentication_required" });
      await expect(confirm(website, undefined, { ...hooks, qualify: async () => ({ intent: remove, enterpriseBindingDigest }) })).rejects.toMatchObject(missing);
      await expect(confirm(website, undefined, { ...hooks, qualify: async () => ({ intent: { ...subject, operationKey: randomUUID() }, enterpriseBindingDigest }) })).rejects.toMatchObject(missing);
      await expect(confirm(website, undefined, { ...hooks, qualify: async () =>
        ({ intent: subject, enterpriseBindingDigest: "b".repeat(64) }) })).rejects.toMatchObject(missing);
      await db.membership.update({ where: { id: member.membershipId }, data: { role: WorkspaceRole.OPERATOR } });
      await expect(prepare()).rejects.toMatchObject(missing);
      await expect(confirm()).rejects.toMatchObject(missing);
      await db.membership.update({ where: { id: member.membershipId }, data: { role: WorkspaceRole.OWNER } });

      const failing = { ...hooks, async recordVerifiedConfirmation() { throw new Error("Fixture blocklist rollback"); } };
      await expect(confirm(website, undefined, failing)).rejects.toThrow("Fixture blocklist rollback");
      expect(await proofCount()).toBe(0);
      expect(await prepare()).toEqual(ticket);
      await expect(confirm()).resolves.toMatchObject({ confirmationRef: ref, state: "confirmed" });
      expect(await proofCount()).toBe(1);
      await expect(db.$transaction(tx => consumeBusinessActionConfirmation(tx, actor, ref, intent))).rejects.toMatchObject(missing);

      const removal = { ...remove, operationKey: randomUUID() };
      const removalTicket = await prepare(removal);
      const decideRemoval = (ref: string, entryRef = removal.entryRef) =>
        decidePortalBlocklistConfirmationForWebsite(website, ref, { kind: "confirm", password },
          { ...hooks, qualify: async () => ({ intent: { ...removal, entryRef }, enterpriseBindingDigest }) });
      await expect(decideRemoval(removalTicket.confirmationRef, randomUUID())).rejects.toMatchObject(missing);
      await expect(decideRemoval(removalTicket.confirmationRef)).resolves.toMatchObject({ state: "confirmed" });
      const removalRef = removalTicket.confirmationRef;
      const binding = { ...removal, enterpriseBindingDigest };
      const checkProof: Parameters<typeof consumePortalBlocklistRemovalConfirmation>[4] = async (tx, proof) => {
        expect(proof.inputDigest).toMatch(/^[a-f0-9]{64}$/);
        expect(new Date(proof.executeExpiresAt) > proof.confirmedAt).toBe(true);
        const { inputDigest: _digest, executeExpiresAt: _deadline, ...storedFields } = proof;
        const saved = await tx.auditLog.findFirst({ where: { targetId: proof.confirmationRef, actionType: "FIXTURE_BLOCKLIST_PROOF" } });
        expect(saved?.payload && JSON.parse(saved.payload)).toEqual(JSON.parse(JSON.stringify(storedFields)));
        return Boolean(saved?.payload);
      };
      const consume = (ref = removalRef, current = binding, caller = actor, check = checkProof) =>
        db.$transaction(tx => consumePortalBlocklistRemovalConfirmation(tx, caller, ref, current, check), { isolationLevel: "Serializable" });
      const consumedAudit = { targetId: removalRef, actionType: "BUSINESS_ACTION_CONFIRMATION_CONSUMED" };
      vi.stubEnv("HELM_PORTAL_BLOCKLIST_CONFIRMATION_ENABLED", "false");
      await expect(consume()).rejects.toMatchObject(missing);
      vi.stubEnv("HELM_PORTAL_BLOCKLIST_CONFIRMATION_ENABLED", "true");
      await expect(consume(removalRef, binding, { ...actor, grantId: randomUUID() })).rejects.toMatchObject(missing);
      await expect(consume(removalRef, binding, { ...actor, connectionId: randomUUID() })).rejects.toMatchObject(missing);
      await expect(consume(removalRef, { ...binding, operationKey: randomUUID() })).rejects.toMatchObject({ code: "binding_mismatch" });
      await expect(consume(removalRef, { ...binding, entryRef: randomUUID() })).rejects.toMatchObject({ code: "binding_mismatch" });
      await expect(consume(removalRef, { ...binding, enterpriseBindingDigest: "c".repeat(64) })).rejects.toMatchObject({ code: "binding_mismatch" });
      await expect(consume(ref, binding)).rejects.toMatchObject({ code: "binding_mismatch" });
      await expect(consume(removalRef, binding, actor, async () => false)).rejects.toMatchObject(missing);
      await db.membership.update({ where: { id: member.membershipId }, data: { role: WorkspaceRole.OPERATOR } });
      await expect(consume()).rejects.toMatchObject(missing);
      await db.membership.update({ where: { id: member.membershipId }, data: { role: WorkspaceRole.ADMIN } });
      await expect(db.$transaction(async tx => {
        await consumePortalBlocklistRemovalConfirmation(tx, actor, removalRef, binding, checkProof);
        await tx.auditLog.create({ data: { workspaceId, userId, actor: "Fixture operator", actorType: "USER",
          actionType: "FIXTURE_BLOCKLIST_REMOVE", targetType: "BusinessActionConfirmation", targetId: removalRef, summary: "Synthetic business write" } });
        throw new Error("Fixture removal rollback");
      }, { isolationLevel: "Serializable" })).rejects.toThrow("Fixture removal rollback");
      expect(await db.auditLog.count({ where: { targetId: removalRef,
        actionType: { in: [consumedAudit.actionType, "FIXTURE_BLOCKLIST_REMOVE"] } } })).toBe(0);
      expect((await db.businessActionConfirmation.findUniqueOrThrow({ where: { id: removalRef } })).status).toBe("confirmed");
      const receipt = await consume();
      expect(receipt).toEqual({ confirmationRef: removalRef, method: "website", confirmedAt: expect.any(String) });
      const consumptionEvent = await db.auditLog.findFirstOrThrow({ where: consumedAudit });
      expect(consumptionEvent.actor).toBe("Operator terminal");
      expect(JSON.parse(consumptionEvent.payload ?? "null")).toEqual({ capability: target.capability });
      expect(await db.auditLog.findFirst({ where: { targetId: removalRef, actionType: "BUSINESS_ACTION_CONFIRMATION_CONFIRMED" } }))
        .toMatchObject({ actor: "Website member" });
      await expect(consume()).rejects.toMatchObject({ code: "confirmation_consumed" });
      expect(await db.auditLog.count({ where: consumedAudit })).toBe(1);

      const secondRemoval = { ...removal, operationKey: randomUUID() };
      const revoked = await prepare(secondRemoval);
      await decidePortalBlocklistConfirmationForWebsite(website, revoked.confirmationRef, { kind: "confirm", password },
        { ...hooks, qualify: async () => ({ intent: secondRemoval, enterpriseBindingDigest }) });
      const alreadyExpired = { ...removal, operationKey: randomUUID() };
      const expiredTicket = await prepare(alreadyExpired);
      await decidePortalBlocklistConfirmationForWebsite(website, expiredTicket.confirmationRef, { kind: "confirm", password },
        { ...hooks, qualify: async () => ({ intent: alreadyExpired, enterpriseBindingDigest }) });
      await db.businessActionConfirmation.update({ where: { id: expiredTicket.confirmationRef }, data: { expiresAt: now } });
      await expect(consume(expiredTicket.confirmationRef, { ...alreadyExpired, enterpriseBindingDigest })).rejects.toMatchObject({ code: "confirmation_expired" });
      const pending = { ...removal, operationKey: randomUUID() };
      const pendingTicket = await prepare(pending);
      await expect(consume(pendingTicket.confirmationRef, { ...pending, enterpriseBindingDigest })).rejects.toMatchObject({ code: "confirmation_pending" });
      await db.aiDeviceGrant.update({ where: { id: actor.grantId }, data: { revokedAt: now } });
      await expect(consume(revoked.confirmationRef, { ...secondRemoval, enterpriseBindingDigest })).rejects.toMatchObject(missing);
      await expect(decidePortalBlocklistConfirmationForWebsite(website, pendingTicket.confirmationRef, { kind: "confirm", password },
        { ...hooks, qualify: async () => ({ intent: pending, enterpriseBindingDigest }) })).rejects.toMatchObject(missing);
    } finally {
      vi.stubEnv("HELM_PORTAL_BLOCKLIST_CONFIRMATION_ENABLED", initialFlag);
    }
  });

  it("commits internal roster website proof and consumes the owner's ticket in the caller transaction", async () => {
    const target = SEAT_ROSTER_CONFIRMATION_TARGET;
    const now = await databaseNow(), suffix = randomUUID();
    const workspaceId = await createBusinessWorkspace(`seat-roster-${suffix}`, [target.capability]);
    const member = await addBusinessMember(workspaceId, `roster-member-${suffix}@example.test`, WorkspaceRole.OWNER, now);
    const approver = await addBusinessMember(workspaceId, `roster-approver-${suffix}@example.test`, WorkspaceRole.OWNER, now);
    const userId = member.actor.userId;
    await db.user.update({
      where: { id: userId }, data: { passwordHash: hashPassword(password), passwordSetAt: now },
    });
    const access = await claimBusinessAccessToken(member, approver, [target.capability], now);
    const actor = await classifyBusinessActionAccessToken(access.accessToken);
    if (!actor.ok) throw new Error("Fixture device authorization failed.");
    const key = randomUUID();
    const auth = await db.authSession.create({
      data: { userId, activeWorkspaceId: workspaceId, providerType: AUTH_SESSION_PROVIDER_TYPES.PASSWORD,
        sessionKeyHash: createHash("sha256").update(key).digest("hex"), expiresAt: new Date(now.getTime() + 3_600_000) },
    });
    cookie.sessionKey = key;
    cookie.workspaceId = workspaceId;
    const session = await getCurrentBusinessActionConfirmationSessionOrNull();
    if (!session) throw new Error("Fixture password session failed.");
    const subject: ConfirmationIntent = {
      operationKey: randomUUID(), body: { revision: "fixture-1" }, approval: { kind: "presence" }, reauth: true,
    };
    const prepare = (intent = subject) => db.$transaction(
      tx => prepareSeatRosterConfirmation(tx, { ...actor, ...target }, intent, "Review roster changes."),
      { isolationLevel: "Serializable" },
    );
    const missing = { code: "not_found" };
    const proofCount = () => db.auditLog.count({ where: { workspaceId, actionType: "FIXTURE_ROSTER_PROOF" } });
    const qualify = async () => subject;
    const hostClient = new PrismaClient({ datasources: { db: { url: databaseUrl! } } });
    const hostedTransactions = new WeakSet<Prisma.TransactionClient>();
    const stagedProofs = new WeakSet<Prisma.TransactionClient>();
    const abortHostDecision = new Error("Fixture host rolled back completed decision");
    const coreAudit = { workspaceId, actionType: "BUSINESS_ACTION_CONFIRMATION_CONFIRMED" };
    let hostedRuns = 0, rollbackAfterDecision = false;
    const host: SeatRosterWebsiteTransactionHost = {
      transaction: work => hostClient.$transaction(async tx => {
        hostedRuns++;
        hostedTransactions.add(tx);
        const result = await work(tx);
        if (rollbackAfterDecision && stagedProofs.has(tx)) {
          expect(await tx.auditLog.count({ where: coreAudit })).toBe(1);
          throw abortHostDecision;
        }
        return result;
      }, { isolationLevel: "Serializable" }),
    };
    let failProofWrite = true;
    const recordVerifiedConfirmation: SeatRosterWebsiteConfirmationHooks["recordVerifiedConfirmation"] = async (tx, proof) => {
      expect(hostedTransactions.has(tx)).toBe(true);
      const ticket = await tx.businessActionConfirmation.findUniqueOrThrow({ where: { id: proof.confirmationRef } });
      expect(ticket).toMatchObject({ status: "confirmed", confirmedAt: proof.confirmedAt, confirmedSessionId: auth.id });
      expect(proof).toEqual({
        confirmationRef: ticket.id, authSessionId: auth.id, userId, workspaceId,
        connectionId: actor.connectionId, grantId: actor.grantId, confirmedAt: ticket.confirmedAt,
        passwordVerifiedAt: expect.any(Date), passwordSetAt: now,
      });
      await tx.auditLog.create({ data: {
        workspaceId, userId, actor: "Fixture owner", actorType: "USER", actionType: "FIXTURE_ROSTER_PROOF",
        targetType: "BusinessActionConfirmation", targetId: proof.confirmationRef, summary: "Record verified roster proof",
      } });
      if (failProofWrite) throw new Error("Fixture proof persistence failure");
      stagedProofs.add(tx);
    };
    const hooks = { qualify, recordVerifiedConfirmation };
    const originalFlag = process.env.HELM_SEAT_ROSTER_CONFIRMATION_ENABLED;
    vi.stubEnv("HELM_SEAT_ROSTER_CONFIRMATION_ENABLED", "false");
    try {
      await expect(prepare()).rejects.toMatchObject(missing);
      vi.stubEnv("HELM_SEAT_ROSTER_CONFIRMATION_ENABLED", "true");
      const { confirmationRef: ref } = await prepare();
      const stored = () => db.businessActionConfirmation.findUniqueOrThrow({ where: { id: ref } });
      const identity = { ...actor, ...target };
      const terminalRead = (subject = identity, reference = ref) => db.$transaction(
        tx => readSeatRosterConfirmation(subject, reference, tx), { isolationLevel: "Serializable" },
      );
      const consume = (actor = identity, intent = subject) => db.$transaction(
        tx => consumeSeatRosterConfirmation(tx, actor, ref, intent), { isolationLevel: "Serializable" },
      );
      expect(await terminalRead()).toEqual({
        confirmationRef: ref, state: "pending", expiresAt: (await stored()).expiresAt.toISOString(),
      });
      await db.user.update({
        where: { id: approver.actor.userId }, data: { passwordHash: hashPassword(password), passwordSetAt: now },
      });
      const otherAccess = await claimBusinessAccessToken(approver, member, [target.capability], now);
      const otherActor = await classifyBusinessActionAccessToken(otherAccess.accessToken);
      if (!otherActor.ok) throw new Error("Fixture second owner authorization failed.");
      const otherIdentity = { ...otherActor, ...target };
      const otherTicket = await db.$transaction(
        tx => prepareSeatRosterConfirmation(tx, otherIdentity, { ...subject, operationKey: randomUUID() }, "Review roster changes."),
        { isolationLevel: "Serializable" },
      );
      expect(await terminalRead(otherIdentity, otherTicket.confirmationRef)).toEqual(otherTicket);
      await expect(terminalRead(otherIdentity)).rejects.toMatchObject(missing);
      await expect(readBusinessActionConfirmation(identity, ref)).rejects.toMatchObject(missing);
      await expect(terminalRead({ ...identity, connectionId: "fixture-other-connection" })).rejects.toMatchObject(missing);
      await expect(terminalRead({ ...identity, grantId: "fixture-other-grant" })).rejects.toMatchObject(missing);
      await expect(terminalRead({ ...identity, workspaceId: "fixture-other-workspace" })).rejects.toMatchObject(missing);
      vi.stubEnv("HELM_SEAT_ROSTER_CONFIRMATION_ENABLED", "false");
      await expect(terminalRead()).rejects.toMatchObject(missing);
      vi.stubEnv("HELM_SEAT_ROSTER_CONFIRMATION_ENABLED", "true");
      await expect(readBusinessActionConfirmationForWebsite(session, ref)).rejects.toMatchObject(missing);
      await expect(readSeatRosterConfirmationForWebsite(session, ref, async () => null)).rejects.toMatchObject(missing);
      await expect(decideSeatRosterConfirmationForWebsite(session, ref, { kind: "confirm", password }, hooks, host))
        .rejects.toThrow("Fixture proof persistence failure");
      expect(await stored()).toMatchObject({ status: "pending", confirmedSessionId: null });
      expect(await proofCount()).toBe(0);

      failProofWrite = false;
      rollbackAfterDecision = true;
      await expect(decideSeatRosterConfirmationForWebsite(session, ref, { kind: "confirm", password }, hooks, host))
        .rejects.toBe(abortHostDecision);
      expect(await stored()).toMatchObject({ status: "pending", confirmedSessionId: null });
      expect(await proofCount()).toBe(0);
      expect(await db.auditLog.count({ where: coreAudit })).toBe(0);
      rollbackAfterDecision = false;
      const writerLocked = Promise.withResolvers<void>();
      const qualificationStarted = Promise.withResolvers<void>();
      let qualificationRuns = 0;
      const writer = db.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM Workspace WHERE id=${workspaceId} FOR UPDATE`;
        writerLocked.resolve();
        await qualificationStarted.promise;
        await tx.$queryRaw`SELECT id FROM BusinessActionConfirmation WHERE id=${ref} FOR UPDATE`;
      }, { isolationLevel: "Serializable" });
      await Promise.race([writerLocked.promise, writer]);
      await Promise.all([
        writer,
        decideSeatRosterConfirmationForWebsite(session, ref, { kind: "confirm", password }, {
          ...hooks,
          qualify: async tx => {
            qualificationRuns++;
            qualificationStarted.resolve();
            await tx.$queryRaw`SELECT id FROM Workspace WHERE id=${workspaceId} FOR SHARE`;
            return subject;
          },
        }, host),
      ]);
      expect(qualificationRuns).toBe(2);
      expect(await stored()).toMatchObject({ status: "confirmed", confirmedSessionId: auth.id });
      await readSeatRosterConfirmationForWebsite(session, ref, qualify);
      expect(await proofCount()).toBe(1);

      expect(hostedRuns).toBe(9);
      const removal: ConfirmationIntent = {
        ...subject, operationKey: subject.operationKey + ":full-removal",
        body: { ...subject.body, stage: "full-removal" },
      };
      const { confirmationRef: removalRef } = await prepare(removal);
      await expect(decideSeatRosterConfirmationForWebsite(session, removalRef, { kind: "confirm", password }, hooks, host))
        .rejects.toMatchObject(missing);
      expect((await terminalRead(identity, removalRef)).state).toBe("pending");
      await expect(decideSeatRosterConfirmationForWebsite(session, otherTicket.confirmationRef,
        { kind: "confirm", password }, hooks, host)).rejects.toMatchObject(missing);
      await db.$executeRaw`UPDATE BusinessActionConfirmation SET expiresAt=UTC_TIMESTAMP(3)-INTERVAL 1 SECOND WHERE id=${removalRef}`;
      await expect(decideSeatRosterConfirmationForWebsite(session, removalRef, { kind: "confirm", password },
        { ...hooks, qualify: async () => removal }, host)).rejects.toMatchObject({ code: "confirmation_expired" });
      expect(await proofCount()).toBe(1);

      const second = { ...subject, operationKey: randomUUID() };
      const { confirmationRef: rejectedRef } = await prepare(second);
      await decideSeatRosterConfirmationForWebsite(session, rejectedRef, { kind: "reject" }, { ...hooks, qualify: async () => second });
      expect(await db.businessActionConfirmation.findUniqueOrThrow({ where: { id: rejectedRef } })).toMatchObject({ status: "rejected" });
      expect(await proofCount()).toBe(1);
      expect(await terminalRead()).toEqual({
        confirmationRef: ref, state: "confirmed", expiresAt: (await stored()).expiresAt.toISOString(),
      });
      expect((await terminalRead(identity, rejectedRef)).state).toBe("rejected");
      await expect(db.$transaction(
        tx => consumeBusinessActionConfirmation(tx, identity, ref, subject), { isolationLevel: "Serializable" },
      )).rejects.toMatchObject(missing);
      vi.stubEnv("HELM_SEAT_ROSTER_CONFIRMATION_ENABLED", "false");
      await expect(consume()).rejects.toMatchObject(missing);
      vi.stubEnv("HELM_SEAT_ROSTER_CONFIRMATION_ENABLED", "true");
      await expect(consume(otherIdentity)).rejects.toMatchObject(missing);
      await expect(consume({ ...identity, grantId: "fixture-other-grant" })).rejects.toMatchObject(missing);
      await expect(consume(identity, { ...subject, body: { revision: "fixture-2" } }))
        .rejects.toMatchObject({ code: "binding_mismatch" });
      await db.membership.update({ where: { id: member.membershipId }, data: { role: WorkspaceRole.ADMIN } });
      await expect(terminalRead()).rejects.toMatchObject(missing);
      await expect(consume()).rejects.toMatchObject(missing);
      await db.membership.update({ where: { id: member.membershipId }, data: { role: WorkspaceRole.OWNER } });

      const confirmed = await terminalRead();
      const consumed = { confirmationRef: ref, confirmedAt: (await stored()).confirmedAt?.toISOString(), method: "website" };
      const rollback = new Error("Fixture business write rolled back");
      await expect(db.$transaction(async tx => {
        expect(await consumeSeatRosterConfirmation(tx, identity, ref, subject)).toEqual(consumed);
        expect((await readSeatRosterConfirmation(identity, ref, tx)).state).toBe("consumed");
        throw rollback;
      }, { isolationLevel: "Serializable" })).rejects.toBe(rollback);
      expect(await terminalRead()).toEqual(confirmed);
      expect(await consume()).toEqual(consumed);
      expect((await terminalRead()).state).toBe("consumed");
    } finally {
      await hostClient.$disconnect();
      vi.stubEnv("HELM_SEAT_ROSTER_CONFIRMATION_ENABLED", originalFlag);
    }
  }, 30_000);

  it("keeps protected internal confirmations out of generic endpoints and rechecks the dedicated website decision", async () => {
    const scope = "ops.call-qc.draw", actionRoute = "call-qc.draw";
    const now = await databaseNow(), suffix = randomUUID();
    const scopedWorkspace = await createBusinessWorkspace(`quality-confirmation-${suffix}`, [scope]);
    const member = await addBusinessMember(scopedWorkspace, `quality-member-${suffix}@example.test`, WorkspaceRole.ADMIN, now);
    const owner = await addBusinessMember(scopedWorkspace, `quality-owner-${suffix}@example.test`, WorkspaceRole.OWNER, now);
    const scopedUser = member.actor.userId;
    await db.user.update({ where: { id: scopedUser }, data: { passwordHash: hashPassword(password), passwordSetAt: now } });
    const access = await claimBusinessAccessToken(member, owner, [scope], now);
    const caller = await classifyBusinessActionAccessToken(access.accessToken);
    if (!caller.ok) throw new Error("Fixture device authorization failed.");
    const identity = { ...caller, route: actionRoute, capability: scope };
    const key = randomUUID();
    const auth = await db.authSession.create({
      data: { userId: scopedUser, activeWorkspaceId: scopedWorkspace, providerType: AUTH_SESSION_PROVIDER_TYPES.PASSWORD,
        sessionKeyHash: createHash("sha256").update(key).digest("hex"), expiresAt: new Date(now.getTime() + 3_600_000) },
    });
    const session = { authSessionId: auth.id, userId: scopedUser, workspaceId: scopedWorkspace };
    const intent = (): ConfirmationIntent => ({ operationKey: randomUUID(), body: { revision: "fixture-1" }, approval: { kind: "presence" }, reauth: true });
    const transaction = <T>(work: (tx: Prisma.TransactionClient) => Promise<T>) =>
      db.$transaction(work, { isolationLevel: "Serializable" });
    const prepare = (input: ConfirmationIntent, actor: ConfirmationActor = identity) =>
      transaction(tx => prepareQcDrawConfirmation(tx, actor, input, "Review the selected call quality scope."));
    const notFound = { code: "not_found" };
    vi.stubEnv("HELM_QC_DRAW_CONFIRMATION_ENABLED", "");
    await expect(prepare(intent())).rejects.toMatchObject(notFound);
    await expect(async () => listQcDrawConfirmationsForWebsite(session, async () => true)).rejects.toMatchObject(notFound);
    expect(await db.businessActionConfirmation.count({ where: { workspaceId: scopedWorkspace } })).toBe(0);
    vi.stubEnv("HELM_QC_DRAW_CONFIRMATION_ENABLED", "true");
    try {
      await expect(prepareTicket(identity, intent())).rejects.toMatchObject(notFound);
      await expect(prepareTicket({ ...identity, route }, intent())).rejects.toMatchObject(notFound);
      await expect(prepareTicket({ ...identity, capability }, intent())).rejects.toMatchObject(notFound);
      await expect(prepare(intent(), { ...identity, externalScope: "foreign" })).rejects.toMatchObject(notFound);
      await expect(prepare(intent(), { ...identity, accessDigest: "noncurrent" })).rejects.toMatchObject(notFound);
      await expect(prepare({ ...intent(), reauth: false })).rejects.toMatchObject(notFound);
      const subject = intent();
      const { confirmationRef: ref } = await prepare(subject);
      vi.stubEnv("HELM_SEAT_ROSTER_CONFIRMATION_ENABLED", "true");
      try {
        await expect(decideSeatRosterConfirmationForWebsite(session, ref, { kind: "confirm", password }, {
          qualify: async () => subject,
          recordVerifiedConfirmation: async () => { throw new Error("Wrong family reached host proof"); },
        }, { transaction })).rejects.toMatchObject(notFound);
      } finally {
        vi.stubEnv("HELM_SEAT_ROSTER_CONFIRMATION_ENABLED", undefined);
      }
      cookie.sessionKey = key;
      cookie.workspaceId = scopedWorkspace;
      await expect(Page(routeContext(ref))).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
      expect((await decide(ref, { kind: "confirm", password })).status).toBe(404);
      expect((await decide(ref, { kind: "reject" })).status).toBe(404);
      await expect(readBusinessActionConfirmationForWebsite(session, ref)).rejects.toMatchObject(notFound);
      await expect(decideBusinessActionConfirmation(session, ref, { kind: "confirm", password })).rejects.toMatchObject(notFound);
      await expect(readBusinessActionConfirmation(identity, ref)).rejects.toMatchObject(notFound);
      await expect(transaction(tx => cancelBusinessActionConfirmation(tx, identity, ref))).rejects.toMatchObject(notFound);
      await expect(transaction(tx => consumeBusinessActionConfirmation(tx, identity, ref, subject))).rejects.toMatchObject(notFound);

      const qualifyList = vi.fn<Parameters<typeof listQcDrawConfirmationsForWebsite>[1]>(async (_tx, subject) => subject.workspaceId === scopedWorkspace);
      const listingPage = (cursor?: Parameters<typeof listQcDrawConfirmationsForWebsite>[2]) =>
        listQcDrawConfirmationsForWebsite(session, qualifyList, cursor);
      const list = async () => (await listingPage()).items;
      const validSummary = "Robot quality draw, week 2026-12-14, 3 of 12 eligible calls.";
      expect(await list()).toEqual([]);
      await db.businessActionConfirmation.update({ where: { id: ref }, data: { summary: validSummary } });
      expect(await list()).toEqual([{ confirmationRef: ref, weekStart: "2026-12-14", sampleN: 3, populationN: 12,
        operationSuffix: null, expiresAt: (await stored(ref)).expiresAt.toISOString() }]);
      await db.businessActionConfirmation.update({ where: { id: ref }, data: { summary: validSummary + " Operation ending 1a2b3c4d." } });
      expect(await list()).toMatchObject([{ confirmationRef: ref, operationSuffix: "1a2b3c4d" }]);
      await expect(listQcDrawConfirmationsForWebsite(session, async () => false)).rejects.toMatchObject(notFound);
      const otherSupervisorSession = await db.authSession.create({ data: {
        userId: owner.actor.userId, activeWorkspaceId: scopedWorkspace, providerType: AUTH_SESSION_PROVIDER_TYPES.PASSWORD,
        sessionKeyHash: createHash("sha256").update(randomUUID()).digest("hex"), expiresAt: auth.expiresAt,
      } });
      expect((await listQcDrawConfirmationsForWebsite({ ...session, userId: owner.actor.userId,
        authSessionId: otherSupervisorSession.id }, qualifyList)).items).toEqual([]);
      await expect(listQcDrawConfirmationsForWebsite({ ...session, workspaceId: otherWorkspaceId }, qualifyList))
        .rejects.toMatchObject({ code: "reauthentication_required" });
      await db.membership.update({ where: { id: member.membershipId }, data: { role: WorkspaceRole.OPERATOR } });
      await expect(list()).rejects.toMatchObject(notFound);
      await db.membership.update({ where: { id: member.membershipId }, data: { role: WorkspaceRole.ADMIN } });
      await db.authSession.update({ where: { id: auth.id }, data: { providerType: AUTH_SESSION_PROVIDER_TYPES.PHONE_CODE } });
      await expect(list()).rejects.toMatchObject({ code: "reauthentication_required" });
      await db.authSession.update({ where: { id: auth.id }, data: { providerType: AUTH_SESSION_PROVIDER_TYPES.PASSWORD } });
      const liveGrant = await db.aiDeviceGrant.findUniqueOrThrow({ where: { id: identity.grantId } });
      await db.aiDeviceGrant.update({ where: { id: liveGrant.id }, data: { expiresAt: now } });
      expect(await list()).toEqual([]);
      await db.aiDeviceGrant.update({ where: { id: liveGrant.id }, data: { expiresAt: liveGrant.expiresAt, revokedAt: now } });
      expect(await list()).toEqual([]);
      await db.aiDeviceGrant.update({ where: { id: liveGrant.id }, data: { revokedAt: null } });
      const connection = await db.memberAgentConnection.findUniqueOrThrow({ where: { id: identity.connectionId } });
      await db.memberAgentConnection.update({ where: { id: connection.id }, data: { claimDeadlineAt: now } });
      expect(await list()).toEqual([]);
      await db.memberAgentConnection.update({ where: { id: connection.id }, data: { claimDeadlineAt: connection.claimDeadlineAt } });
      await db.businessActionConfirmation.update({ where: { id: ref }, data: { summary: validSummary.replace("3 of 12", "13 of 12") } });
      expect(await list()).toEqual([]);
      const timely = await stored(ref);
      await db.businessActionConfirmation.update({ where: { id: ref }, data: { summary: validSummary, expiresAt: now } });
      expect(await list()).toEqual([]);
      await db.businessActionConfirmation.update({ where: { id: ref }, data: { expiresAt: timely.expiresAt } });
      await db.businessActionConfirmation.update({ where: { id: ref }, data: { route } });
      expect(await list()).toEqual([]);
      await db.businessActionConfirmation.update({ where: { id: ref }, data: { route: actionRoute.toUpperCase() } });
      expect(await list()).toEqual([]);
      await db.businessActionConfirmation.update({ where: { id: ref }, data: { route: actionRoute } });
      const extras = Array.from({ length: 24 }, () => createHash("sha256").update(randomUUID()).digest("hex"));
      const addRows = (digests: string[], rowSummary: string, createdAt: Date) =>
        db.businessActionConfirmation.createMany({ data: digests.map(operationKeyDigest => ({
          userId: scopedUser, workspaceId: scopedWorkspace, connectionId: identity.connectionId, grantId: identity.grantId,
          capability: scope, route: actionRoute, operationKeyDigest, inputDigest: timely.inputDigest,
          summary: rowSummary, reauth: true, status: "pending", createdAt, expiresAt: timely.expiresAt,
        })) });
      try {
        await addRows(extras.slice(0, 6), validSummary, timely.createdAt);
        const firstPage = await listingPage();
        expect(firstPage.items).toHaveLength(6);
        expect(firstPage.nextCursor).toBeTruthy();
        const followingPage = await listingPage(firstPage.nextCursor!);
        expect(followingPage.items).toHaveLength(1);
        expect(followingPage.nextCursor).toBeNull();
        expect(new Set([...firstPage.items, ...followingPage.items].map(item => item.confirmationRef)).size).toBe(7);

        const newer = await databaseNow();
        await db.businessActionConfirmation.updateMany({ where: { workspaceId: scopedWorkspace, operationKeyDigest: { in: extras.slice(0, 6) } },
          data: { summary: "Unrecognized synthetic summary", createdAt: newer } });
        expect((await listingPage()).items).toMatchObject([{ confirmationRef: ref }]);
        await addRows(extras.slice(6), "Unrecognized synthetic summary", newer);
        const emptyPage = await listingPage();
        expect(emptyPage.items).toEqual([]);
        expect(emptyPage.nextCursor).toBeTruthy();
        const olderPage = await listingPage(emptyPage.nextCursor!);
        expect(olderPage.items).toMatchObject([{ confirmationRef: ref }]);
        expect(olderPage.nextCursor).toBeNull();
      } finally {
        await db.businessActionConfirmation.deleteMany({ where: { workspaceId: scopedWorkspace, operationKeyDigest: { in: extras } } });
      }
      await expect(async () => listingPage({ createdAt: "invalid", operationKeyDigest: "0".repeat(64) })).rejects.toMatchObject(notFound);
      const historicalConnection = "synthetic-other-connection";
      await db.businessActionConfirmation.createMany({ data: Array.from({ length: 768 }, () => ({
        userId: scopedUser, workspaceId: scopedWorkspace, connectionId: historicalConnection, grantId: identity.grantId,
        capability: scope, route: actionRoute, operationKeyDigest: createHash("sha256").update(randomUUID()).digest("hex"),
        inputDigest: timely.inputDigest, summary: validSummary, reauth: true, status: "pending",
        createdAt: timely.createdAt, expiresAt: timely.expiresAt,
      })) });
      try {
        const select = Prisma.sql`
          SELECT id,userId,workspaceId,connectionId,grantId,capability,route,createdAt,expiresAt,operationKeyDigest,summary
          FROM BusinessActionConfirmation
          WHERE connectionId IN (${identity.connectionId}) AND workspaceId = ${scopedWorkspace} AND userId = ${scopedUser}
            AND status = 'pending' AND expiresAt > UTC_TIMESTAMP(3)
            AND createdAt BETWEEN DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 10 MINUTE) AND UTC_TIMESTAMP(3)
            AND capability = ${scope} AND route = ${actionRoute} AND reauth = 1
          ORDER BY createdAt DESC, operationKeyDigest DESC LIMIT 25`;
        const [explanation] = await db.$queryRaw<Array<Record<string, string>>>`EXPLAIN FORMAT=JSON ${select}`;
        const block = JSON.parse(Object.values(explanation)[0]).query_block;
        const plan = block.ordering_operation?.table ?? block.table;
        expect(plan.possible_keys).toContain("BusinessActionConfirmation_pending_idx");
        expect(plan.key).toBe("BusinessActionConfirmation_pending_idx");
        expect(plan.rows_examined_per_scan).toBeLessThanOrEqual(25);
        const [analysis] = await db.$queryRaw<Array<Record<string, string>>>`EXPLAIN ANALYZE ${select}`;
        expect(Object.values(analysis)[0]).toMatch(/using BusinessActionConfirmation_pending_idx[^\n]+actual time=[^\n]+rows=1 loops=1/u);
        process.stdout.write(`protected QC list index: ${plan.key}, estimated rows ${plan.rows_examined_per_scan}, actual rows 1\n`);
        expect(await list()).toMatchObject([{ confirmationRef: ref }]);
      } finally {
        await db.businessActionConfirmation.deleteMany({ where: { workspaceId: scopedWorkspace, connectionId: historicalConnection } });
      }

      const post = (
        body: object, qualify: Parameters<typeof readQcDrawConfirmationForWebsite>[2], ticket = ref,
        urlOrigin = issuer, headers: Record<string, string> = { origin: issuer, "sec-fetch-site": "same-origin" },
      ) =>
        handleQcDrawConfirmationWebsiteRequest(new Request(
          `${urlOrigin}/api/settings/operator-device/confirmations/call-quality-draw/${ticket}`, {
            method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body),
          },
        ), ticket, getCurrentBusinessActionConfirmationSessionOrNull, qualify);
      const qualify = vi.fn(async () => subject);
      vi.stubEnv("HELM_QC_DRAW_CONFIRMATION_ENABLED", "false");
      expect((await post({ kind: "confirm", password }, qualify)).status).toBe(404);
      expect(qualify).not.toHaveBeenCalled();
      vi.stubEnv("HELM_QC_DRAW_CONFIRMATION_ENABLED", "true");
      const browserHeaders = { origin: issuer, "sec-fetch-site": "same-origin" };
      const proxyHeaders = { ...browserHeaders, "x-forwarded-host": "issuer.example.test", "x-forwarded-proto": "https" };
      for (const requestOrigin of ["https://wrong.example.test", "http://issuer.example.test"]) {
        expect((await post({ kind: "confirm", password }, qualify, ref, requestOrigin, proxyHeaders)).status).toBe(403);
      }
      const rejectedRequests: Record<string, string>[] = [
        { origin: issuer }, { "sec-fetch-site": "same-origin" }, { ...browserHeaders, authorization: "Bearer fixture" },
      ];
      for (const rejectedHeaders of rejectedRequests) {
        expect((await post({ kind: "confirm", password }, qualify, ref, issuer, rejectedHeaders)).status).toBe(403);
      }
      expect(qualify).not.toHaveBeenCalled();
      expect((await stored(ref)).status).toBe("pending");
      expect(await readQcDrawConfirmationForWebsite(session, ref, qualify)).toMatchObject({ state: "pending", capability: scope });
      expect((await post({ kind: "confirm", password, workspaceId: scopedWorkspace }, qualify)).status).toBe(400);
      cookie.sessionKey = otherUserKey;
      expect((await post({ kind: "confirm", password }, qualify)).status).toBe(404);
      cookie.sessionKey = key;
      expect((await post({ kind: "confirm", password: randomUUID() }, qualify)).status).toBe(400);
      const changed = vi.fn()
        .mockResolvedValueOnce(subject)
        .mockResolvedValueOnce({ ...subject, body: { revision: "fixture-2" } });
      expect((await post({ kind: "confirm", password }, changed)).status).toBe(404);
      expect(changed).toHaveBeenCalledTimes(2);
      expect((await stored(ref)).status).toBe("pending");

      await db.membership.update({ where: { id: member.membershipId }, data: { role: WorkspaceRole.MEMBER } });
      try {
        expect((await post({ kind: "confirm", password }, qualify)).status).toBe(404);
        await expect(prepare(intent())).rejects.toMatchObject(notFound);
      } finally {
        await db.membership.update({ where: { id: member.membershipId }, data: { role: WorkspaceRole.ADMIN } });
      }
      expect((await post({ kind: "confirm", password }, qualify, ref, issuer, proxyHeaders)).status).toBe(200);
      expect(await stored(ref)).toMatchObject({ status: "confirmed", method: "website", confirmedSessionId: auth.id, connectionId: access.connectionId,
        grantId: caller.grantId });
      expect(await list()).toEqual([]);
      await expect(transaction(tx => consumeBusinessActionConfirmation(tx, identity, ref, subject))).rejects.toMatchObject(notFound);

      const effects = (input: ConfirmationIntent = subject) => ({
        async lockAndReadIntent(tx: Prisma.TransactionClient) {
          await tx.$queryRaw`SELECT id FROM Workspace WHERE id = ${scopedWorkspace} FOR UPDATE`;
          return input;
        },
        async executeAndRecord(tx: Prisma.TransactionClient) {
          await tx.workspace.update({ where: { id: scopedWorkspace }, data: { name: "Fixture draw applied" } });
          const receipt = await tx.auditLog.create({ data: {
            workspaceId: scopedWorkspace, userId: scopedUser, actor: "Fixture terminal", actorType: "USER",
            actionType: "FIXTURE_QC_DRAW_RECEIPT", targetType: "FixtureOperation", targetId: input.operationKey,
            summary: "Recorded synthetic draw result",
          } });
          return { operationKey: input.operationKey, receiptId: receipt.id };
        },
      });
      const originalWorkspace = await db.workspace.findUniqueOrThrow({ where: { id: scopedWorkspace }, select: { name: true } });
      const receipts = () => db.auditLog.count({ where: { workspaceId: scopedWorkspace, actionType: "FIXTURE_QC_DRAW_RECEIPT" } });
      await expect(executeConfirmedQcDraw({ ...identity, userId: owner.actor.userId }, ref, effects())).rejects.toMatchObject(notFound);
      await expect(executeConfirmedQcDraw({ ...identity, connectionId: "different-connection" }, ref, effects())).rejects.toMatchObject(notFound);
      await expect(executeConfirmedQcDraw(identity, ref, effects({ ...subject, body: { revision: "changed" } })))
        .rejects.toMatchObject({ code: "binding_mismatch" });

      const recorded = effects();
      await expect(executeConfirmedQcDraw(identity, ref, { ...recorded, async executeAndRecord(tx) {
        await recorded.executeAndRecord(tx);
        throw new Error("fixture receipt failure");
      } })).rejects.toThrow("fixture receipt failure");
      expect((await stored(ref)).status).toBe("confirmed");
      expect(await receipts()).toBe(0);
      expect(await db.workspace.findUniqueOrThrow({ where: { id: scopedWorkspace }, select: { name: true } })).toEqual(originalWorkspace);
      await expect(executeConfirmedQcDraw(identity, ref, { ...recorded, async executeAndRecord(tx) {
        const receipt = await recorded.executeAndRecord(tx);
        return { ...receipt, operationKey: randomUUID() };
      } })).rejects.toMatchObject({ code: "binding_mismatch" });
      expect(await receipts()).toBe(0);

      await expect(executeConfirmedQcDraw(identity, ref, { ...recorded, async executeAndRecord(tx) {
        const receipt = await recorded.executeAndRecord(tx);
        await tx.authSession.update({ where: { id: auth.id }, data: { revokedAt: new Date(0) } });
        return receipt;
      } })).rejects.toMatchObject({ code: "reauthentication_required" });
      expect(await receipts()).toBe(0);
      expect((await db.authSession.findUniqueOrThrow({ where: { id: auth.id } })).revokedAt).toBeNull();

      const pendingIntent = intent(), pending = await prepare(pendingIntent);
      await expect(executeConfirmedQcDraw(identity, pending.confirmationRef, effects(pendingIntent)))
        .rejects.toMatchObject({ code: "confirmation_pending" });
      const expiredIntent = intent(), expired = await prepare(expiredIntent);
      expect((await post({ kind: "confirm", password }, async () => expiredIntent, expired.confirmationRef)).status).toBe(200);
      await db.businessActionConfirmation.update({ where: { id: expired.confirmationRef }, data: { expiresAt: new Date(0) } });
      await expect(executeConfirmedQcDraw(identity, expired.confirmationRef, effects(expiredIntent)))
        .rejects.toMatchObject({ code: "confirmation_expired" });
      const withoutProof = (await stored(ref)).passwordVerifiedAt;
      await db.businessActionConfirmation.update({ where: { id: ref }, data: { passwordVerifiedAt: null } });
      await expect(executeConfirmedQcDraw(identity, ref, effects())).rejects.toMatchObject({ code: "reauthentication_required" });
      await db.businessActionConfirmation.update({ where: { id: ref }, data: { passwordVerifiedAt: withoutProof } });
      expect(await receipts()).toBe(0);

      const grantBeforeWait = await db.aiDeviceGrant.findUniqueOrThrow({ where: { id: caller.grantId } });
      let waitedAfterWrite = false;
      await db.$executeRaw`UPDATE AiDeviceGrant SET accessExpiresAt = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 3 SECOND) WHERE id = ${caller.grantId}`;
      try {
        await expect(executeConfirmedQcDraw(identity, ref, { ...recorded, async executeAndRecord(tx) {
          const receipt = await recorded.executeAndRecord(tx);
          await tx.$executeRaw`DO SLEEP(3.1)`;
          waitedAfterWrite = true;
          return receipt;
        } })).rejects.toMatchObject(notFound);
        expect(waitedAfterWrite).toBe(true);
        expect(await receipts()).toBe(0);
        expect((await stored(ref)).status).toBe("confirmed");
      } finally {
        await db.aiDeviceGrant.update({ where: { id: caller.grantId }, data: { accessExpiresAt: grantBeforeWait.accessExpiresAt } });
      }

      const attempts = await Promise.allSettled([executeConfirmedQcDraw(identity, ref, effects()), executeConfirmedQcDraw(identity, ref, effects())]);
      const successes = attempts.filter(result => result.status === "fulfilled");
      const refusals = attempts.filter(result => result.status === "rejected");
      expect(successes).toHaveLength(1);
      expect(successes[0]).toMatchObject({ value: { confirmation: { confirmationRef: ref, method: "website" }, receipt: { operationKey: subject.operationKey } } });
      expect(refusals).toHaveLength(1);
      expect(refusals[0]).toMatchObject({ reason: { code: "confirmation_consumed" } });
      expect((await stored(ref)).status).toBe("consumed");
      expect(await receipts()).toBe(1);
      expect(await db.workspace.findUniqueOrThrow({ where: { id: scopedWorkspace }, select: { name: true } })).toEqual({ name: "Fixture draw applied" });

      const rejectedIntent = intent(), rejected = await prepare(rejectedIntent);
      expect((await post({ kind: "reject" }, async () => rejectedIntent, rejected.confirmationRef)).status).toBe(200);
      expect((await stored(rejected.confirmationRef)).status).toBe("rejected");
      await expect(executeConfirmedQcDraw(identity, rejected.confirmationRef, effects(rejectedIntent)))
        .rejects.toMatchObject({ code: "confirmation_rejected" });
      const revokedIntent = intent(), revoked = await prepare(revokedIntent);
      await endBusinessActionSession({ workspaceId: scopedWorkspace, connectionId: access.connectionId, actor: member.actor });
      expect((await post({ kind: "confirm", password }, async () => revokedIntent, revoked.confirmationRef)).status).toBe(404);
      expect((await stored(revoked.confirmationRef)).status).toBe("pending");
      expect(await db.auditLog.count({ where: { workspaceId: scopedWorkspace, actionType: "BUSINESS_ACTION_CONFIRMATION_CONFIRMED" } })).toBe(2);
    } finally {
      vi.stubEnv("HELM_QC_DRAW_CONFIRMATION_ENABLED", "false");
      cookie.sessionKey = ownerKey;
      cookie.workspaceId = workspaceId;
    }
  });

  function stored(ref: string) {
    return db.businessActionConfirmation.findUniqueOrThrow({ where: { id: ref } });
  }

  function auditRows(action: "PREPARED" | "CONFIRMED" | "REJECTED") {
    return db.auditLog.findMany({
      where: { workspaceId, actionType: `BUSINESS_ACTION_CONFIRMATION_${action}` },
      orderBy: { id: "asc" },
      select: { id: true, targetId: true },
    });
  }

  async function failAuditInsert(
    action: "PREPARED" | "CONFIRMED" | "REJECTED" | "CANCELLED" | "CONSUMED",
    verifyFailure: (constraint: string) => Promise<void>,
    faultConnectionId = connectionId,
  ) {
    // MySQL supports CHECK DDL through Prisma's prepared statement protocol.
    // Scope the fault to the unique connection ID serialized in the fixture audit payload.
    const constraint = `fixture_confirmation_${randomUUID().replaceAll("-", "")}`;
    const connectionMarker = Buffer.from(faultConnectionId).toString("hex");
    await db.$executeRawUnsafe(`ALTER TABLE AuditLog ADD CONSTRAINT ${constraint}
      CHECK (actionType <> 'BUSINESS_ACTION_CONFIRMATION_${action}' OR LOCATE(X'${connectionMarker}', payload) = 0)`);
    try {
      await verifyFailure(constraint);
    } finally {
      await db.$executeRawUnsafe(`ALTER TABLE AuditLog DROP CHECK ${constraint}`);
    }
  }

  it("rolls back ticket preparation when MySQL rejects its audit insert", async () => {
    const actor = { userId, workspaceId, connectionId, capability, route };
    const intent: ConfirmationIntent = {
      operationKey: randomUUID(), body: { reference: "synthetic-record", version: 1 },
      approval: { kind: "presence" }, reauth: false,
    };
    const where = { workspaceId, userId, operationKeyDigest: createHash("sha256").update(intent.operationKey).digest("hex") };
    const before = await auditRows("PREPARED");
    await failAuditInsert("PREPARED", async constraint => {
      await expect(prepareTicket(actor, intent)).rejects.toThrow(constraint);
      expect(await db.businessActionConfirmation.findMany({ where })).toEqual([]);
      expect(await auditRows("PREPARED")).toEqual(before);
    });
    const retry = await prepareTicket(actor, intent);
    expect(retry.state).toBe("pending");
    expect(await prepareTicket(actor, intent)).toEqual(retry);
    expect(await db.businessActionConfirmation.findMany({ where })).toEqual([await stored(retry.confirmationRef)]);
    expect((await auditRows("PREPARED")).filter(row => row.targetId === retry.confirmationRef)).toHaveLength(1);
    expect(await auditRows("PREPARED")).toHaveLength(before.length + 1);
    await db.$transaction(tx => cancelBusinessActionConfirmation(tx, actor, retry.confirmationRef));
  });

  it.each([
    { kind: "confirm", state: "confirmed", action: "CONFIRMED" },
    { kind: "reject", state: "rejected", action: "REJECTED" },
  ] as const)("rolls back a website $kind when MySQL rejects its audit insert", async ({ kind, state, action }) => {
    const ref = await ticket(true);
    const pending = await stored(ref);
    expect(pending.status).toBe("pending");
    const before = await auditRows(action);
    const decision = kind === "confirm" ? { kind, password } : { kind };
    await failAuditInsert(action, async () => {
      const failure = await decide(ref, decision);
      expect(failure.status).toBe(503);
      expect(failure.headers.get("Retry-After")).toBe("1");
      expect(await failure.json()).toEqual({ error: { code: "unavailable" } });
      expect(await stored(ref)).toEqual(pending);
      expect(await auditRows(action)).toEqual(before);
    });
    const retry = await decide(ref, decision);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ state });
    expect((await stored(ref)).status).toBe(state);
    expect((await decide(ref, decision)).status).toBe(409);
    expect((await auditRows(action)).filter(row => row.targetId === ref)).toHaveLength(1);
    expect(await auditRows(action)).toHaveLength(before.length + 1);
  });

  it("closes both website entries while the channel is disabled", async () => {
    const ref = await ticket();
    vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "false");
    try {
      await expect(Page(routeContext(ref))).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
      const answer = await decide(ref, { kind: "confirm" });
      expect(answer.status).toBe(404);
      expect(await answer.text()).toBe("");
      expect(answer.headers.get("cache-control")).toBe("no-store");
      expect((await stored(ref)).status).toBe("pending");
    } finally {
      vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "true");
    }
  });

  it("checks same origin, browser site and JSON shape before deciding", async () => {
    const ref = await ticket();
    const bad = [
      await decide(ref, { kind: "confirm" }, { origin: "https://other.example.test" }),
      await decide(ref, { kind: "confirm" }, { site: "same-site" }),
      await decide(ref, { kind: "confirm" }, { contentType: "text/plain" }),
      await decide(ref, { kind: "confirm", workspaceId }),
      await decide(ref, { kind: "reject", password }),
    ];
    expect(bad.map(answer => answer.status)).toEqual([403, 403, 400, 400, 400]);
    expect(bad.map(answer => answer.headers.get("cache-control"))).toEqual(Array(5).fill("no-store"));
    expect((await stored(ref)).status).toBe("pending");
  });

  it("conceals the ticket from a different person or active workspace and refuses other providers", async () => {
    const ref = await ticket();
    const missing = await decide(randomUUID(), { kind: "confirm" });
    expect(missing.status).toBe(404);
    for (const key of [otherUserKey, wrongWorkspaceKey, nonPasswordKey, unseatedKey, ""]) {
      cookie.sessionKey = key;
      await expect(Page(routeContext(ref))).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
      const answer = await decide(ref, { kind: "confirm" });
      if (key === otherUserKey || key === wrongWorkspaceKey) {
        expect([answer.status, await answer.text()]).toEqual([missing.status, ""]);
      } else {
        expect(answer.status).toBe(401);
      }
    }
    expect((await db.authSession.findUniqueOrThrow({ where: { id: unseatedSessionId } })).activeWorkspaceId).toBeNull();
    expect((await stored(ref)).status).toBe("pending");
  });

  it("refuses an external membership on both entries", async () => {
    const ref = await ticket();
    const where = { id: membershipId };
    await db.membership.update({ where, data: { accessScope: "fixture-external" } });
    try {
      await expect(Page(routeContext(ref))).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
      const answer = await decide(ref, { kind: "confirm" });
      expect([answer.status, await answer.text()]).toEqual([404, ""]);
      expect((await stored(ref)).status).toBe("pending");
    } finally {
      await db.membership.update({ where, data: { accessScope: null } });
    }
  });

  it("renders the original summary as text and stores a password-backed confirmation without executing", async () => {
    const ref = await ticket(true);
    const before = await db.workspace.findUniqueOrThrow({ where: { id: workspaceId } });
    const html = renderToStaticMarkup(await Page(routeContext(ref)));
    expect(html).toContain("Approve fixture · record");
    expect(html).toContain("Approve record ••• 1 &lt;sample&gt;");
    expect(html).toContain("Fixture terminal");
    expect(html).toContain("<time dateTime=");
    expect(html).toContain('type="password"');
    expect(html).not.toContain(password);
    expect((await decide(ref, { kind: "confirm" })).status).toBe(401);
    expect((await decide(ref, { kind: "confirm", password: "incorrect" })).status).toBe(400);
    expect((await stored(ref)).status).toBe("pending");

    const answer = await decide(ref, { kind: "confirm", password });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ state: "confirmed" });
    expect(await stored(ref)).toMatchObject({ status: "confirmed", method: "website", passwordVerifiedAt: expect.any(Date) });
    const after = renderToStaticMarkup(await Page(routeContext(ref)));
    expect(after).toContain("Action confirmed.");
    expect(after).not.toContain('type="password"');
    expect((await db.workspace.findUniqueOrThrow({ where: { id: workspaceId } })).name).toBe(before.name);
  });

  it("renders a full 36-entry summary at the character limit and rejects larger summaries", async () => {
    const entries = Array.from({ length: 36 }, (_, index) => `Entry ${index + 1}: 12 units`).join("\n");
    const suffix = "\n<sample>";
    const padding = "📋".repeat(BUSINESS_ACTION_CONFIRMATION_SUMMARY_MAX_CHARS - entries.length - suffix.length);
    const longSummary = entries + padding + suffix;
    const ref = await ticket(false, longSummary);
    expect((await stored(ref)).summary).toBe(longSummary);
    const html = renderToStaticMarkup(await Page(routeContext(ref)));
    expect(html).toContain(entries + padding + "\n&lt;sample&gt;");
    expect(html).not.toContain("<sample>");

    expect((await decide(ref, { kind: "reject" })).status).toBe(200);
    const before = await db.businessActionConfirmation.count({ where: { connectionId } });
    await expect(ticket(false, longSummary + "📋")).rejects.toMatchObject({ code: "summary_too_long" });
    expect(await db.businessActionConfirmation.count({ where: { connectionId } })).toBe(before);
  });

  it("does not ask for a password on a session-only action", async () => {
    const ref = await ticket();
    const html = renderToStaticMarkup(await Page(routeContext(ref)));
    expect(html).toContain("Confirm action");
    expect(html).not.toContain('type="password"');
    const answer = await decide(ref, { kind: "confirm" });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ state: "confirmed" });
    expect((await stored(ref)).passwordVerifiedAt).toBeNull();
  });

  it("allows refusal without the password even when confirmation requires it", async () => {
    const ref = await ticket(true);
    const answer = await decide(ref, { kind: "reject" });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ state: "rejected" });
    expect((await stored(ref)).status).toBe("rejected");
  });

  it("refuses a registered external approval on the public website while its named surface can classify it", async () => {
    const ref = await ticket(true);
    const scope = "fixture-review";
    const where = { id: connectionId };
    const original = await db.memberAgentConnection.findUniqueOrThrow({ where });
    registerPackContributions("fixture-review-pack", { externalMemberSurfaces: [{
      scope, landingPath: "/fixture/review", pathPrefixes: ["/fixture/review"], businessActionCapabilities: [capability],
    }] });
    try {
      // The fixture stands for a later authorized approval and a ticket from its surface.
      await endBusinessActionSession({ workspaceId, connectionId, actor: operatorActor });
      await db.memberAgentConnection.update({ where, data: { version: { increment: 1 }, scopesJson: JSON.stringify({
        schema: BUSINESS_ACTION_EXTERNAL_APPROVAL_SCHEMA, externalScope: scope, capabilities: [capability],
      }) } });
      await db.membership.update({ where: { id: membershipId }, data: { accessScope: scope } });
      const pair = await requestBusinessActionPairing({ deviceLabel: "Fixture external laptop", source: "198.18.195.9" });
      const input = { authSessionId: ownerSessionId, userId, workspaceId, connectionId, userCode: pair.userCode, source: null };
      const preview = await lookupBusinessActionPairing(input);
      await bindBusinessActionPairing({ ...input, pairingId: preview.pairingId, password });
      const session = await claimBusinessActionDevice(pair.pollSecret);
      if (session.status !== "claimed") throw new Error("Expected an external fixture credential.");
      const named = await classifyBusinessActionAccessToken(session.accessToken, { externalScope: scope });
      if (!named.ok) throw new Error("Expected the named surface to classify the fixture credential.");
      expect(named).toMatchObject({ externalScope: scope, scopes: [capability], connectionId });
      await db.businessActionConfirmation.update({ where: { id: ref }, data: { grantId: named.grantId } });
      const before = await stored(ref);
      const auditWhere = { workspaceId, targetType: "BusinessActionConfirmation", targetId: ref };
      const auditCount = await db.auditLog.count({ where: auditWhere });
      const missing = await decide(randomUUID(), { kind: "confirm", password });
      expect(missing.status).toBe(404);
      await expect(Page(routeContext(ref))).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
      for (const decision of [{ kind: "confirm", password }, { kind: "reject" }]) {
        const answer = await decide(ref, decision);
        expect([answer.status, await answer.text(), answer.headers.get("cache-control")]).toEqual([
          missing.status, "", "no-store",
        ]);
      }
      expect(await stored(ref)).toEqual(before);
      expect(await db.auditLog.count({ where: auditWhere })).toBe(auditCount);
      expect(await classifyBusinessActionAccessToken(session.accessToken)).toEqual({ ok: false, code: "standing_lost" });
    } finally {
      __resetPackRegistryForTest();
      await db.membership.update({ where: { id: membershipId }, data: { accessScope: null } });
      await db.memberAgentConnection.update({ where, data: { scopesJson: original.scopesJson, version: { increment: 1 } } });
    }
  });
  it("uses only the named surface, paired grant and website session throughout an external confirmation", async () => {
    const first = { externalMemberSurface: "fixture-review-one" };
    const second = { externalMemberSurface: "fixture-review-two" };
    const now = await databaseNow();
    const { email } = await db.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true } });
    const register = (surface: typeof first, capabilities: readonly string[] = [capability]) => {
      const { externalMemberSurface: scope } = surface;
      registerPackContributions(scope, { externalMemberSurfaces: [{
        scope, landingPath: `/fixture/${scope}`, pathPrefixes: [`/fixture/${scope}`],
        guardedBusinessActionCredential: { capabilities, check: async () => true },
      }] });
    };
    const open = async (surface: typeof first, source: string) => {
      register(surface);
      const workspaceId = await createBusinessWorkspace(randomUUID(), [capability]);
      const member = await addBusinessMember(workspaceId, email, WorkspaceRole.OPERATOR, now);
      const admin = await addBusinessMember(workspaceId, `approver-${randomUUID()}@example.test`, WorkspaceRole.ADMIN, now);
      await db.membership.update({ where: { id: member.membershipId }, data: { accessScope: surface.externalMemberSurface } });
      const key = randomUUID();
      const website = { ...await db.authSession.create({ data: {
        userId, activeWorkspaceId: workspaceId, providerType: AUTH_SESSION_PROVIDER_TYPES.PASSWORD,
        sessionKeyHash: createHash("sha256").update(key).digest("hex"), expiresAt: new Date(now.getTime() + 3_600_000),
      } }), workspaceId };
      const { id: connectionId } = await requestMemberAgentConnection({
        ...surface, workspaceId, membershipId: member.membershipId, actor: member.actor, clientType: "operator_cli",
        deviceLabel: "Fixture terminal", resourceType: "business_action", scopeIds: [capability], now,
      });
      await decideMemberAgentConnection({ workspaceId, connectionId, actor: admin.actor, decision: "approve", now });
      const pair = await requestBusinessActionPairing({ deviceLabel: "Fixture terminal", source });
      const binding = { authSessionId: website.id, userId, workspaceId, connectionId, userCode: pair.userCode, source };
      const { pairingId } = await lookupBusinessActionPairing(binding);
      await bindBusinessActionPairing({ ...binding, pairingId, password });
      const grant = await claimBusinessActionDevice(pair.pollSecret);
      if (grant.status !== "claimed") throw new Error("Expected a paired confirmation fixture.");
      const actor = await classifyBusinessActionAccessToken(grant.accessToken, { externalScope: surface.externalMemberSurface });
      if (!actor.ok || !actor.scopes.includes(capability)) throw new Error("Expected a classified confirmation fixture.");
      return { key, sessionId: website.id, adminUserId: admin.actor.userId, actor: { ...actor, route, capability } };
    };
    const transact = <T,>(work: (tx: Prisma.TransactionClient) => Promise<T>) =>
      db.$transaction(work, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    const intent = (reauth = true) => ({
      operationKey: randomUUID(), body: { reference: "synthetic-record", version: 1 }, approval: { kind: "presence" as const }, reauth,
    });
    const post = (surface: typeof first, ref: string, body: object, headers: Record<string, string> = {}, path?: string) =>
      handleBusinessActionConfirmationWebsiteRequest(new Request(issuer + (path ?? `/fixture/${surface.externalMemberSurface}/confirm`), {
        method: "POST",
        headers: { origin: issuer, "sec-fetch-site": "same-origin", "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      }), ref, getCurrentBusinessActionConfirmationSessionOrNull, surface);
    const notFound = { code: "not_found" };
    try {
      const a = await open(first, "192.0.2.11"), b = await open(second, "198.51.100.11");
      const action = intent();
      const prepared = await prepareTicket(a.actor, action, first);
      const ref = prepared.confirmationRef;
      expect(prepared.state).toBe("pending");
      expect(await prepareTicket(a.actor, action, first)).toEqual(prepared);
      const anotherAction = intent();
      const another = await prepareTicket(a.actor, anotherAction, first);
      const foreignIntent = intent();
      const foreign = await prepareTicket(b.actor, foreignIntent, second);
      const firstTicket = await stored(ref);
      await db.businessActionConfirmation.update({ where: { id: another.confirmationRef }, data: { createdAt: firstTicket.createdAt } });

      const session = { authSessionId: a.sessionId, userId, workspaceId: a.actor.workspaceId };
      const qualification = vi.fn<Parameters<typeof listExternalBusinessActionConfirmationsForWebsite>[1]["websiteQualification"]>(
        async (_tx, candidate) => candidate.authSessionId === a.sessionId &&
          [action, anotherAction].some(value => candidate.matchesIntent(value)),
      );
      const listSurface = { ...first, route, capability, websiteQualification: qualification };
      const auditCount = await db.auditLog.count({ where: { targetId: ref } });
      const find = (operationKey: string) => findExternalBusinessActionConfirmationForWebsite(session, listSurface, operationKey);
      const [explanation] = await db.$queryRaw<Array<Record<string, string>>>`EXPLAIN FORMAT=JSON SELECT id
        FROM BusinessActionConfirmation WHERE workspaceId = ${session.workspaceId} AND userId = ${session.userId}
          AND operationKeyDigest = ${firstTicket.operationKeyDigest}`;
      const pointPlan = JSON.parse(Object.values(explanation)[0]).query_block.table;
      expect(pointPlan.key).toBe("BusinessActionConfirmation_operation_key");
      expect(pointPlan.access_type).toBe("const");
      expect(pointPlan.rows_examined_per_scan).toBe(1);
      process.stdout.write("Protected operation lookup uses BusinessActionConfirmation_operation_key, estimated rows 1\n");
      expect(await find(action.operationKey)).toEqual({ confirmationRef: ref });
      expect(await find(anotherAction.operationKey)).toEqual({ confirmationRef: another.confirmationRef });
      await expect(find("wrong-operation")).rejects.toMatchObject(notFound);
      await expect(find(foreignIntent.operationKey)).rejects.toMatchObject(notFound);
      await expect(findExternalBusinessActionConfirmationForWebsite({ ...session, authSessionId: b.sessionId }, listSurface, action.operationKey))
        .rejects.toMatchObject(notFound);
      const otherPerson = await db.authSession.create({ data: {
        userId: a.adminUserId, activeWorkspaceId: a.actor.workspaceId, providerType: AUTH_SESSION_PROVIDER_TYPES.PASSWORD,
        sessionKeyHash: createHash("sha256").update(randomUUID()).digest("hex"), expiresAt: new Date(now.getTime() + 3_600_000),
      } });
      await expect(findExternalBusinessActionConfirmationForWebsite({ ...session, authSessionId: otherPerson.id, userId: a.adminUserId },
        listSurface, action.operationKey)).rejects.toMatchObject(notFound);
      await expect(findExternalBusinessActionConfirmationForWebsite(session, { ...listSurface, route: "fixture/other:POST" }, action.operationKey))
        .rejects.toMatchObject(notFound);
      await expect(findExternalBusinessActionConfirmationForWebsite(session, { ...listSurface, websiteQualification: undefined! },
        action.operationKey)).rejects.toMatchObject(notFound);
      await expect(findExternalBusinessActionConfirmationForWebsite(session, { ...listSurface, websiteQualification: async () => false },
        action.operationKey)).rejects.toMatchObject(notFound);
      await expect(findExternalBusinessActionConfirmationForWebsite(session, { ...listSurface, websiteQualification: async () => {
        throw new Error("fixture database failure");
      } }, action.operationKey)).rejects.toThrow("fixture database failure");
      await db.businessActionConfirmation.update({ where: { id: ref }, data: { expiresAt: now } });
      try {
        await expect(find(action.operationKey)).rejects.toMatchObject(notFound);
      } finally {
        await db.businessActionConfirmation.update({ where: { id: ref }, data: { expiresAt: firstTicket.expiresAt } });
      }
      const page = await listExternalBusinessActionConfirmationsForWebsite(session, listSurface);
      expect(await stored(ref)).toEqual(firstTicket);
      expect(await db.auditLog.count({ where: { targetId: ref } })).toBe(auditCount);
      expect(page.nextCursor).toBeNull();
      expect(page.items).toHaveLength(2);
      expect(page.items.map(item => item.confirmationRef)).toEqual(expect.arrayContaining([ref, another.confirmationRef]));
      for (const item of page.items) {
        expect(item).toEqual({ confirmationRef: expect.any(String), deviceLabel: "Fixture terminal", expiresAt: expect.any(String) });
      }
      const newest = await stored(page.items[0].confirmationRef);
      const next = await listExternalBusinessActionConfirmationsForWebsite(session, listSurface, {
        createdAt: newest.createdAt.toISOString(), operationKeyDigest: newest.operationKeyDigest,
      });
      expect(next.items).toEqual(page.items.slice(1));
      expect(qualification.mock.calls.some(([, candidate]) => candidate.confirmationRef === foreign.confirmationRef)).toBe(false);
      await expect(listExternalBusinessActionConfirmationsForWebsite({ ...session, workspaceId: b.actor.workspaceId }, listSurface))
        .rejects.toMatchObject({ code: "reauthentication_required" });
      await expect(listExternalBusinessActionConfirmationsForWebsite(session, { ...listSurface, websiteQualification: undefined! }))
        .rejects.toMatchObject(notFound);
      await expect(listExternalBusinessActionConfirmationsForWebsite(session, { ...listSurface, externalMemberSurface: "unregistered" }))
        .rejects.toMatchObject(notFound);
      await expect(listExternalBusinessActionConfirmationsForWebsite(session, { ...listSurface, websiteQualification: async () => {
        throw new Error("fixture database failure");
      } })).rejects.toThrow("fixture database failure");
      expect(await listExternalBusinessActionConfirmationsForWebsite(session, { ...listSurface, websiteQualification: async () => false }))
        .toEqual({ items: [], nextCursor: null });
      await db.businessActionConfirmation.update({ where: { id: another.confirmationRef }, data: { grantId: b.actor.grantId } });
      await expect(find(anotherAction.operationKey)).rejects.toMatchObject(notFound);
      await db.businessActionConfirmation.update({ where: { id: another.confirmationRef }, data: { grantId: "" } });
      await expect(find(anotherAction.operationKey)).rejects.toMatchObject(notFound);
      expect((await listExternalBusinessActionConfirmationsForWebsite(session, listSurface)).items.map(item => item.confirmationRef))
        .toEqual([ref]);
      await transact(tx => cancelBusinessActionConfirmation(tx, b.actor, foreign.confirmationRef, second));

      await expect(prepareTicket(a.actor, intent())).rejects.toMatchObject(notFound);
      await expect(prepareTicket(a.actor, intent(), second)).rejects.toMatchObject(notFound);
      await expect(prepareTicket(a.actor, {
        ...intent(), approval: { kind: "dual_approval", requesterUserId: userId },
      }, first)).rejects.toMatchObject({ code: "self_approval" });
      await expect(readBusinessActionConfirmation(b.actor, ref, second)).rejects.toMatchObject(notFound);
      await expect(readBusinessActionConfirmation({ ...a.actor, accessDigest: "noncurrent" }, ref, first)).rejects.toMatchObject(notFound);
      await expect(transact(tx => cancelBusinessActionConfirmation(tx, b.actor, ref, second))).rejects.toMatchObject(notFound);
      await expect(transact(tx => consumeBusinessActionConfirmation(tx, a.actor, ref, action, first))).rejects.toMatchObject({ code: "confirmation_pending" });
      cookie.sessionKey = b.key;
      expect((await post(second, ref, { kind: "confirm", password })).status).toBe(404);
      expect((await post(first, ref, { kind: "confirm", password })).status).toBe(404);
      cookie.sessionKey = a.key;
      expect((await post(first, ref, { kind: "confirm", password }, {}, "/fixture/other/confirm")).status).toBe(404);
      expect((await post(first, ref, { kind: "confirm", password }, { authorization: "Bearer synthetic" })).status).toBe(403);
      expect((await post(first, ref, { kind: "confirm", password, ...first })).status).toBe(400);
      expect((await decide(ref, { kind: "confirm", password })).status).toBe(404);
      const website = await getCurrentBusinessActionConfirmationSessionOrNull();
      if (!website) throw new Error("Expected the fixture website session.");
      expect(await readBusinessActionConfirmationForWebsite(website, ref, first)).toMatchObject({ state: "pending", capability, summary });
      await expect(readBusinessActionConfirmationForWebsite(website, ref, second)).rejects.toMatchObject(notFound);
      const wrongSurface = await post(second, ref, { kind: "confirm", password });
      expect([wrongSurface.status, await wrongSurface.text()]).toEqual([404, ""]);
      expect((await stored(ref)).status).toBe("pending");
      __resetPackRegistryForTest();
      expect((await post(first, ref, { kind: "confirm", password })).status).toBe(404);
      await expect(readBusinessActionConfirmation(a.actor, ref, first)).rejects.toMatchObject(notFound);
      register(first, ["fixture.record.other"]);
      await expect(readBusinessActionConfirmationForWebsite(website, ref, first)).rejects.toMatchObject(notFound);
      __resetPackRegistryForTest();
      register(first);
      expect(await (await post(first, ref, { kind: "confirm", password })).json()).toEqual({ state: "confirmed" });
      await expect(find(action.operationKey)).rejects.toMatchObject(notFound);
      expect((await post(first, ref, { kind: "confirm", password })).status).toBe(409);
      const grantWhere = { id: a.actor.grantId };
      const expiration = await db.aiDeviceGrant.findUniqueOrThrow({ where: grantWhere, select: { accessExpiresAt: true, expiresAt: true } });
      for (const field of ["accessExpiresAt", "expiresAt"] as const) {
        await db.aiDeviceGrant.update({ where: grantWhere, data: { [field]: await databaseNow() } });
        try {
          await expect(readBusinessActionConfirmation(a.actor, ref, first)).rejects.toMatchObject(notFound);
          await expect(transact(tx => consumeBusinessActionConfirmation(tx, a.actor, ref, action, first))).rejects.toMatchObject(notFound);
          expect((await stored(ref)).status).toBe("confirmed");
        } finally {
          await db.aiDeviceGrant.update({ where: grantWhere, data: { [field]: expiration[field] } });
        }
      }
      expect(await transact(tx => consumeBusinessActionConfirmation(tx, a.actor, ref, action, first))).toMatchObject({ confirmationRef: ref, method: "website" });
      await expect(transact(tx => consumeBusinessActionConfirmation(tx, a.actor, ref, action, first))).rejects.toMatchObject({ code: "confirmation_consumed" });
      const pending = await prepareTicket(a.actor, intent(), first);
      expect(await transact(tx => cancelBusinessActionConfirmation(tx, a.actor, pending.confirmationRef, first))).toMatchObject({ state: "cancelled" });
      const abandoned = intent();
      const rejected = await prepareTicket(a.actor, abandoned, first);
      expect(await (await post(first, rejected.confirmationRef, { kind: "reject" })).json()).toEqual({ state: "rejected" });
      await expect(transact(tx => consumeBusinessActionConfirmation(tx, a.actor, rejected.confirmationRef, abandoned, first)))
        .rejects.toMatchObject({ code: "confirmation_rejected" });
      expect((await stored(rejected.confirmationRef)).status).toBe("rejected");
      const noPassword = intent(false);
      const signed = await prepareTicket(a.actor, noPassword, first);
      expect((await post(first, signed.confirmationRef, { kind: "confirm" })).status).toBe(200);

      await db.$executeRaw`CREATE TABLE FixtureConfirmationTarget (confirmationRef VARCHAR(191) PRIMARY KEY, version INT NOT NULL)`;
      try {
        const boundAction = intent();
        const onCreated = vi.fn(async (tx: Prisma.TransactionClient, confirmationRef: string) => {
          await tx.$executeRaw`INSERT INTO FixtureConfirmationTarget VALUES (${confirmationRef}, 1)`;
        });
        const makeBound = () => transact(tx => prepareBusinessActionConfirmation(tx, a.actor, boundAction, summary, first, {
          lock: "pending_tickets", onCreated,
        }));
        const bound = await makeBound();
        expect(await makeBound()).toEqual(bound);
        expect(onCreated).toHaveBeenCalledTimes(1);

        const qualify: NonNullable<ConfirmationSurface["websiteQualification"]> = async (tx, candidate) => {
          expect(candidate.authSessionId).toBe(a.sessionId);
          expect(candidate.workspaceId).toBe(a.actor.workspaceId);
          expect(candidate.userId).toBe(a.actor.userId);
          expect(candidate.route).toBe(route);
          expect(candidate.matchesIntent({ ...boundAction, body: { ...boundAction.body, version: 2 } })).toBe(false);
          const [target] = await tx.$queryRaw<{ version: number }[]>`SELECT version FROM FixtureConfirmationTarget
            WHERE confirmationRef = ${candidate.confirmationRef} FOR SHARE`;
          return target?.version === 1 && candidate.matchesIntent(boundAction);
        };
        const guarded = { ...first, websiteQualification: qualify };
        const unbound = await prepareTicket(a.actor, intent(), first);
        await expect(readBusinessActionConfirmationForWebsite(website, unbound.confirmationRef, guarded)).rejects.toMatchObject(notFound);
        expect(await readBusinessActionConfirmationForWebsite(website, bound.confirmationRef, guarded))
          .toMatchObject({ state: "pending", summary });
        const listBound = async () => (await listExternalBusinessActionConfirmationsForWebsite(website, { ...guarded, route, capability }))
          .items.map(item => item.confirmationRef);
        expect(await listBound()).toEqual([bound.confirmationRef]);
        const auditBefore = await db.auditLog.count({ where: { targetId: bound.confirmationRef } });
        let checks = 0;
        const changeBeforeDecision: ConfirmationSurface = { ...first, websiteQualification: async (tx, candidate) => {
          if (++checks === 2) {
            await db.$executeRaw`UPDATE FixtureConfirmationTarget SET version = 2 WHERE confirmationRef = ${candidate.confirmationRef}`;
          }
          return qualify(tx, candidate);
        } };
        const stale = await post(changeBeforeDecision, bound.confirmationRef, { kind: "confirm", password });
        expect([stale.status, await stale.text(), checks]).toEqual([404, "", 2]);
        expect((await stored(bound.confirmationRef)).status).toBe("pending");
        expect(await db.auditLog.count({ where: { targetId: bound.confirmationRef } })).toBe(auditBefore);
        await expect(readBusinessActionConfirmationForWebsite(website, bound.confirmationRef, guarded)).rejects.toMatchObject(notFound);
        expect(await listBound()).toEqual([]);

        await db.$executeRaw`UPDATE FixtureConfirmationTarget SET version = 1 WHERE confirmationRef = ${bound.confirmationRef}`;
        expect(await (await post(guarded, bound.confirmationRef, { kind: "confirm", password })).json()).toEqual({ state: "confirmed" });
        const refuseConsumption = vi.fn(async () => { throw new Error("binding_not_current"); });
        await expect(transact(tx => consumeBusinessActionConfirmation(tx, a.actor, bound.confirmationRef,
          { ...boundAction, body: { ...boundAction.body, version: 2 } }, first, { beforeConsume: refuseConsumption })))
          .rejects.toMatchObject({ code: "binding_mismatch" });
        expect(refuseConsumption).not.toHaveBeenCalled();
        await expect(transact(tx => consumeBusinessActionConfirmation(tx, a.actor, bound.confirmationRef,
          boundAction, first, { beforeConsume: refuseConsumption }))).rejects.toThrow("binding_not_current");
        expect(refuseConsumption).toHaveBeenCalledWith(expect.anything(), bound.confirmationRef);
        expect((await stored(bound.confirmationRef)).status).toBe("confirmed");

        let failedRef: string | undefined;
        await expect(transact(tx => prepareBusinessActionConfirmation(tx, a.actor, intent(), summary, first, {
          lock: "pending_tickets",
          async onCreated(client, confirmationRef) {
            failedRef = confirmationRef;
            await client.$executeRaw`INSERT INTO FixtureConfirmationTarget VALUES (${confirmationRef}, 1)`;
            throw new Error("binding_fixture_failed");
          },
        }))).rejects.toThrow("binding_fixture_failed");
        expect(failedRef).toBeTruthy();
        expect(await db.businessActionConfirmation.findUnique({ where: { id: failedRef! } })).toBeNull();
        expect(await db.$queryRaw`SELECT version FROM FixtureConfirmationTarget WHERE confirmationRef = ${failedRef}`).toEqual([]);
      } finally {
        await db.$executeRaw`DROP TABLE FixtureConfirmationTarget`;
      }

      await db.authSession.update({ where: { id: a.sessionId }, data: { revokedAt: await databaseNow() } });
      await expect(transact(tx => consumeBusinessActionConfirmation(tx, a.actor, signed.confirmationRef, noPassword, first))).rejects.toMatchObject({ code: "reauthentication_required" });
      expect((await stored(signed.confirmationRef)).status).toBe("confirmed");
    } finally {
      __resetPackRegistryForTest();
    }
  });

});
