import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { MembershipStatus, Prisma, WorkspaceRole } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { hashPassword } from "@/lib/auth/formal-auth";
import { AUTH_SESSION_PROVIDER_TYPES } from "@/lib/auth/provider-seam";
import { db } from "@/lib/db";
import { runWithWriteConflictRetry } from "@/lib/db/conflict-aware-write";
import { verifyDeviceConfirmationPassword } from "@/lib/seat-device/store-authorize";
import {
  cancelBusinessActionConfirmation, consumeBusinessActionConfirmation, decideBusinessActionConfirmation,
  prepareBusinessActionConfirmation, prepareContactBlockReviewConfirmation,
  readBusinessActionConfirmation, readBusinessActionConfirmationForWebsite, readOriginalBatchTermConfirmation,
  type ConfirmationActor, type ConfirmationIntent,
  type ContactBlockReviewWebsiteHooks, type ContactBlockReviewWebsiteQualification,
  readContactBlockReviewConfirmationForWebsite, decideContactBlockReviewConfirmationForWebsite,
  consumeContactBlockReviewConfirmation, type ContactBlockReviewConsumptionProof,
} from "./business-action-confirmation";
import { classifyBusinessActionAccessToken } from "./business-action-device";
import {
  addBusinessMember, claimBusinessAccessToken, createBusinessWorkspace, databaseNow, enableBusinessActionChannel,
} from "./business-action.mysql-test-fixtures";

const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
if (process.env.HELM_CONFIRMATION_MYSQL_TEST === "1" && !databaseUrl) {
  throw new Error("Confirmation tests require an isolated MySQL URL.");
}
const mysql = databaseUrl ? describe.sequential : describe.skip;
const capability = "fixture.record.approve";
const route = "fixture/records:POST";
const password = `Fixture-${randomUUID()}`;
const operation = () => ({
  operationKey: randomUUID(), body: { record: "synthetic-reference", version: 1 },
  approval: { kind: "presence" } as const, reauth: false,
});
const run = <T>(work: (tx: Prisma.TransactionClient) => Promise<T>) => runWithWriteConflictRetry(
  () => db.$transaction(work, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15_000 }),
  { maxAttempts: 8 },
);

mysql("business action confirmations against MySQL", () => {
  let actor: ConfirmationActor, otherActor: ConfirmationActor;
  let website: { authSessionId: string; userId: string; workspaceId: string };
  let otherWebsite: typeof website, wrongWorkspace: typeof website, wrongProvider: typeof website;
  let passwordSetAt: Date;
  let membershipId: string, alternateWorkspaceId: string;

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== databaseUrl) throw new Error("Use the isolated fixture database.");
    enableBusinessActionChannel([route]);
    const now = await databaseNow();
    const suffix = randomUUID();
    const workspaceId = await createBusinessWorkspace(`confirmation-${suffix}`, [capability]);
    alternateWorkspaceId = await createBusinessWorkspace(`confirmation-other-${suffix}`, [capability]);
    const operator = await addBusinessMember(workspaceId, `operator-${suffix}@example.test`, WorkspaceRole.OPERATOR, now);
    const admin = await addBusinessMember(workspaceId, `admin-${suffix}@example.test`, WorkspaceRole.ADMIN, now);
    const peer = await addBusinessMember(workspaceId, `peer-${suffix}@example.test`, WorkspaceRole.OPERATOR, now);
    membershipId = operator.membershipId;
    passwordSetAt = new Date(now.getTime() - 1000);
    await db.user.update({ where: { id: operator.actor.userId }, data: { passwordHash: hashPassword(password), passwordSetAt } });
    async function classify(member: typeof operator) {
      const { accessToken } = await claimBusinessAccessToken(member, admin, [capability], now);
      const standing = await classifyBusinessActionAccessToken(accessToken);
      if (!standing.ok) throw new Error("Fixture token did not classify.");
      const { userId, workspaceId, connectionId } = standing;
      return { userId, workspaceId, connectionId, capability, route };
    }
    actor = await classify(operator);
    otherActor = await classify(peer);
    async function session(userId: string, activeWorkspaceId: string, providerType: string) {
      const row = await db.authSession.create({ data: {
        userId, activeWorkspaceId, providerType, sessionKeyHash: randomUUID(),
        expiresAt: new Date(now.getTime() + 3_600_000),
      } });
      return { authSessionId: row.id, userId, workspaceId };
    }
    website = await session(actor.userId, workspaceId, AUTH_SESSION_PROVIDER_TYPES.PASSWORD);
    otherWebsite = await session(otherActor.userId, workspaceId, AUTH_SESSION_PROVIDER_TYPES.PASSWORD);
    wrongWorkspace = await session(actor.userId, alternateWorkspaceId, AUTH_SESSION_PROVIDER_TYPES.PASSWORD);
    wrongProvider = await session(actor.userId, workspaceId, AUTH_SESSION_PROVIDER_TYPES.EMAIL_ENTRY);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.$disconnect();
  });

  const prepare = (intent = operation() as ConfirmationIntent) =>
    run(tx => prepareBusinessActionConfirmation(tx, actor, intent, "Approve record ••• 1"));
  const cancel = (ref: string) => run(tx => cancelBusinessActionConfirmation(tx, actor, ref));
  const consume = (ref: string, intent: ConfirmationIntent) =>
    run(tx => consumeBusinessActionConfirmation(tx, actor, ref, intent));
  const confirm = (ref: string, password?: string) =>
    decideBusinessActionConfirmation(website, ref, { kind: "confirm", password });

  it("isolates dedicated contact review preparation and commits its binding with the same ticket", async () => {
    const scope = "protection.contact-block.review-submit";
    const now = await databaseNow();
    const suffix = randomUUID();
    const workspaceId = await createBusinessWorkspace(`contact-review-${suffix}`, [scope]);
    const applicant = await addBusinessMember(workspaceId, `contact-${suffix}@example.test`, WorkspaceRole.OPERATOR, now);
    const approvingAdmin = await addBusinessMember(workspaceId, `admin-${suffix}@example.test`, WorkspaceRole.ADMIN, now);
    await db.user.update({
      where: { id: applicant.actor.userId }, data: { passwordHash: hashPassword(password), passwordSetAt: new Date(now.getTime() - 1000) },
    });
    const { accessToken } = await claimBusinessAccessToken(applicant, approvingAdmin, [scope], now);
    const standing = await classifyBusinessActionAccessToken(accessToken);
    if (!standing.ok) throw new Error("Expected fixture standing.");
    const owner: ConfirmationActor = { ...standing, route: "contact.review_submit", capability: scope };
    const session = await db.authSession.create({ data: {
      userId: owner.userId, activeWorkspaceId: workspaceId, providerType: AUTH_SESSION_PROVIDER_TYPES.PASSWORD,
      sessionKeyHash: randomUUID(), expiresAt: new Date(now.getTime() + 3_600_000),
    } });
    const web = { authSessionId: session.id, userId: owner.userId, workspaceId };
    const bindingTable = "fixture_contact_review_binding";
    await db.$executeRawUnsafe(`CREATE TABLE ${bindingTable} (ticket CHAR(25) PRIMARY KEY, binding JSON NOT NULL)`);
    type BindingHost = Parameters<typeof prepareContactBlockReviewConfirmation>[4];
    const host: BindingHost = {
      async createBinding(tx, value) {
        await tx.$executeRawUnsafe(`INSERT INTO ${bindingTable} (ticket,binding) VALUES (?,?)`, value.confirmationRef, JSON.stringify(value));
      },
      async hasBinding(tx, value) {
        const [row] = await tx.$queryRawUnsafe<{ digest: string }[]>(`SELECT JSON_UNQUOTE(JSON_EXTRACT(binding,'$.inputDigest')) AS digest FROM ${bindingTable} WHERE ticket=?`, value.confirmationRef);
        return row?.digest === value.inputDigest;
      },
    };
    const operationKey = randomUUID();
    const digest = "a".repeat(64);
    const enabled = "HELM_CONTACT_BLOCK_REVIEW_DEDICATED_CONFIRMATION_ENABLED";
    const request = (key = operationKey, bindingHost = host) =>
      run(tx => prepareContactBlockReviewConfirmation(tx, owner, key, digest, bindingHost));
    try {
      vi.stubEnv(enabled, "");
      await expect(request()).rejects.toMatchObject({ code: "not_found" });
      vi.stubEnv(enabled, "true");
      const old = await run(tx => prepareBusinessActionConfirmation(tx, owner, { ...operation(), reauth: true }, "Review a synthetic request."));
      expect(await readBusinessActionConfirmationForWebsite(web, old.confirmationRef)).toMatchObject({ state: "pending" });
      await expect(decideBusinessActionConfirmation(web, old.confirmationRef, { kind: "confirm", password }))
        .resolves.toMatchObject({ state: "confirmed" });

      const [first, replay] = await Promise.all([request(), request()]);
      expect(first).toEqual(replay);
      expect(first.state).toBe("pending");
      expect(await db.$queryRawUnsafe(`SELECT ticket FROM ${bindingTable}`)).toEqual([{ ticket: first.confirmationRef }]);
      await expect(readBusinessActionConfirmationForWebsite(web, first.confirmationRef)).rejects.toMatchObject({ code: "not_found" });
      await expect(decideBusinessActionConfirmation(web, first.confirmationRef, { kind: "confirm", password }))
        .rejects.toMatchObject({ code: "not_found" });
      await expect(request(operationKey, { ...host, hasBinding: async () => false })).rejects.toMatchObject({ code: "not_found" });
      const count = () => db.businessActionConfirmation.count({ where: { workspaceId } });
      const beforeFailure = await count();
      await expect(request(randomUUID(), { ...host, async createBinding(tx, value) {
        await host.createBinding(tx, value);
        throw new Error("fixture-binding-write-failure");
      } })).rejects.toThrow("fixture-binding-write-failure");
      expect(await count()).toBe(beforeFailure);
      expect(await db.$queryRawUnsafe(`SELECT ticket FROM ${bindingTable}`)).toEqual([{ ticket: first.confirmationRef }]);
      expect(await db.auditLog.count({ where: { targetId: first.confirmationRef, actionType: "BUSINESS_ACTION_CONFIRMATION_PREPARED" } })).toBe(1);
    } finally {
      vi.stubEnv(enabled, "");
      await db.$executeRawUnsafe(`DROP TABLE ${bindingTable}`);
    }
  });

  it("decides and consumes private contact review only with the same current website binding and distinct deadlines", async () => {
    const capability = "protection.contact-block.review-submit";
    const flag = "HELM_CONTACT_BLOCK_REVIEW_DEDICATED_CONFIRMATION_ENABLED";
    const suffix = randomUUID(), now = await databaseNow();
    const workspaceId = await createBusinessWorkspace(`contact-decision-${suffix}`, [capability]);
    const applicant = await addBusinessMember(workspaceId, `decision-${suffix}@example.test`, WorkspaceRole.OPERATOR, now);
    const admin = await addBusinessMember(workspaceId, `admin-${suffix}@example.test`, WorkspaceRole.ADMIN, now);
    await db.user.update({ where: { id: applicant.actor.userId }, data: { passwordHash: hashPassword(password), passwordSetAt: new Date(now.getTime() - 1000) } });
    const { accessToken } = await claimBusinessAccessToken(applicant, admin, [capability], now);
    const standing = await classifyBusinessActionAccessToken(accessToken);
    if (!standing.ok) throw new Error("Expected fixture standing.");
    const session = await db.authSession.create({ data: {
      userId: standing.userId, activeWorkspaceId: workspaceId, providerType: AUTH_SESSION_PROVIDER_TYPES.PASSWORD,
      sessionKeyHash: randomUUID(), expiresAt: new Date(now.getTime() + 120_000),
    } });
    const website = { authSessionId: session.id, userId: standing.userId, workspaceId };
    const operationKey = randomUUID(), reviewDigest = "a".repeat(64);
    await db.$executeRaw`CREATE TABLE fixture_contact_decision (ref VARCHAR(191) PRIMARY KEY, binding JSON NOT NULL, recorded JSON NULL)`;
    try {
      vi.stubEnv(flag, "true");
      const preparePrivate = (key: string) => run(tx => prepareContactBlockReviewConfirmation(tx,
        { ...standing, route: "contact.review_submit", capability }, key, reviewDigest, {
          async createBinding(tx, binding) {
            await tx.$executeRaw`INSERT INTO fixture_contact_decision (ref,binding) VALUES (${binding.confirmationRef},${JSON.stringify(binding)})`;
          },
          async hasBinding(tx, binding) {
            const [row] = await tx.$queryRaw<Array<{ ref: string }>>`SELECT ref FROM fixture_contact_decision WHERE ref=${binding.confirmationRef}`;
            return row?.ref === binding.confirmationRef;
          },
        }));
      const prepared = await preparePrivate(operationKey);
      const ref = prepared.confirmationRef;
      let allowed = true;
      const qualify: ContactBlockReviewWebsiteQualification = async (tx, ticket) => {
        if (!allowed || ticket.confirmationRef !== ref || ticket.authSessionId !== session.id ||
            ticket.userId !== standing.userId || ticket.workspaceId !== workspaceId || ticket.connectionId !== standing.connectionId) return null;
        const [binding] = await tx.$queryRaw<Array<{ until: string }>>`SELECT JSON_UNQUOTE(JSON_EXTRACT(binding,'$.expiresAt')) AS until
          FROM fixture_contact_decision WHERE ref=${ref} FOR SHARE`;
        return binding && (ticket.prepareExpiresAt === null || ticket.prepareExpiresAt === binding.until) ? { operationKey, reviewDigest } : null;
      };
      const host = { transaction: run };
      const read = () => readContactBlockReviewConfirmationForWebsite(website, ref, qualify, host);
      const hooks: ContactBlockReviewWebsiteHooks = { qualify, async recordVerifiedConfirmation(tx, proof) {
        expect(proof.authSessionId).toBe(session.id);
        expect(proof.prepareExpiresAt).toBe(prepared.expiresAt);
        expect(proof.executeExpiresAt).toBe(session.expiresAt.toISOString());
        await tx.$executeRaw`UPDATE fixture_contact_decision SET recorded=${JSON.stringify(proof)} WHERE ref=${ref}`;
      } };
      const confirm = (currentHooks = hooks) => decideContactBlockReviewConfirmationForWebsite(website, ref, { kind: "confirm", password }, currentHooks, host);
      vi.stubEnv(flag, "");
      await expect(read()).rejects.toMatchObject({ code: "not_found" });
      vi.stubEnv(flag, "true");
      await expect(read()).resolves.toEqual({ confirmationRef: ref, state: "pending", prepareExpiresAt: prepared.expiresAt, executeExpiresAt: null });
      allowed = false;
      await expect(confirm()).rejects.toMatchObject({ code: "not_found" });
      allowed = true;
      let qualifyCalls = 0;
      await expect(confirm({ ...hooks, qualify: async (...args) => ++qualifyCalls === 1 ? qualify(...args) : null }))
        .rejects.toMatchObject({ code: "not_found" });
      expect(qualifyCalls).toBe(2);
      await expect(confirm({ ...hooks, async recordVerifiedConfirmation(tx, proof) {
        await hooks.recordVerifiedConfirmation(tx, proof);
        throw Error("fixture-proof-write");
      } })).rejects.toThrow("fixture-proof-write");
      expect(await db.$queryRaw`SELECT recorded FROM fixture_contact_decision WHERE ref=${ref}`).toEqual([{ recorded: null }]);
      expect(await db.auditLog.count({ where: { targetId: ref, actionType: "BUSINESS_ACTION_CONFIRMATION_CONFIRMED" } })).toBe(0);
      const confirmed = { confirmationRef: ref, state: "confirmed", prepareExpiresAt: null, executeExpiresAt: session.expiresAt.toISOString() };
      await expect(confirm()).resolves.toEqual(confirmed);
      await expect(read()).resolves.toEqual(confirmed);
      expect(await db.auditLog.findMany({
        where: { targetId: ref, actionType: "BUSINESS_ACTION_CONFIRMATION_CONFIRMED" },
        select: { actor: true, actorType: true, userId: true },
      })).toEqual([{ actor: "Website member", actorType: "USER", userId: standing.userId }]);
      const rejectKey = randomUUID();
      const reject = await preparePrivate(rejectKey);
      await expect(decideContactBlockReviewConfirmationForWebsite(website, reject.confirmationRef, { kind: "reject" }, {
        async qualify(tx, ticket) {
          const [row] = await tx.$queryRaw<Array<{ ref: string }>>`SELECT ref FROM fixture_contact_decision WHERE ref=${ticket.confirmationRef} FOR SHARE`;
          return row?.ref === reject.confirmationRef ? { operationKey: rejectKey, reviewDigest } : null;
        },
        async recordVerifiedConfirmation() { throw Error("Rejection must not write a confirmation proof."); },
      }, host)).resolves.toEqual({ confirmationRef: reject.confirmationRef, state: "rejected", prepareExpiresAt: reject.expiresAt, executeExpiresAt: null });
      expect(await db.auditLog.findMany({
        where: { targetId: reject.confirmationRef, actionType: "BUSINESS_ACTION_CONFIRMATION_REJECTED" },
        select: { actor: true, actorType: true, userId: true },
      })).toEqual([{ actor: "Website member", actorType: "USER", userId: standing.userId }]);

      const verify = async (tx: Prisma.TransactionClient, proof: ContactBlockReviewConsumptionProof) => {
        const [row] = await tx.$queryRaw<Array<{ recorded: string }>>`SELECT CAST(recorded AS CHAR) recorded
          FROM fixture_contact_decision WHERE ref=${proof.confirmationRef} FOR SHARE`;
        const stored = row && JSON.parse(row.recorded);
        return Boolean(stored) && Object.entries(JSON.parse(JSON.stringify(proof))).every(([key, value]) => stored[key] === value);
      };
      const subject = { ...standing, route: "contact.review_submit", capability };
      const bound = { operationKey, reviewDigest };
      const consume = (proof = verify) => run(tx => consumeContactBlockReviewConfirmation(tx, subject, ref, bound, proof));
      vi.stubEnv(flag, "");
      await expect(consume()).rejects.toMatchObject({ code: "not_found" });
      vi.stubEnv(flag, "true");
      await expect(run(tx => consumeContactBlockReviewConfirmation(tx, subject, ref, { ...bound, operationKey: randomUUID() }, verify)))
        .rejects.toMatchObject({ code: "binding_mismatch" });
      await expect(consume(async () => false)).rejects.toMatchObject({ code: "not_found" });
      await expect(run(async tx => {
        await consumeContactBlockReviewConfirmation(tx, subject, ref, bound, verify);
        await tx.$executeRaw`UPDATE fixture_contact_decision SET recorded=NULL WHERE ref=${ref}`;
        throw Error("fixture-business-write");
      })).rejects.toThrow("fixture-business-write");
      const consumedAudits = () => db.auditLog.findMany({
        where: { targetId: ref, actionType: "BUSINESS_ACTION_CONFIRMATION_CONSUMED" },
        select: { actor: true, actorType: true, userId: true },
      });
      expect(await consumedAudits()).toEqual([]);
      expect(await db.businessActionConfirmation.findUnique({ where: { id: ref } })).toMatchObject({ status: "confirmed" });
      await expect(consume()).resolves.toMatchObject({ confirmationRef: ref, method: "website" });
      await expect(consume()).rejects.toMatchObject({ code: "confirmation_consumed" });
      expect(await consumedAudits()).toEqual([{ actor: "Operator terminal", actorType: "USER", userId: standing.userId }]);
    } finally {
      vi.stubEnv(flag, "");
      await db.$executeRaw`DROP TABLE fixture_contact_decision`;
    }
  });

  it("reuses a pending ticket for canonical same input and refuses a conflicting key", async () => {
    const intent = operation();
    const [first, replay] = await Promise.all([
      prepare(intent), prepare({ ...intent, body: { version: 1, record: "synthetic-reference" } }),
    ]);
    expect(first).toEqual(replay);
    expect(first.state).toBe("pending");
    await expect(prepare({ ...intent, body: { ...intent.body, version: 2 } })).rejects.toMatchObject({ code: "idempotency_conflict" });
    expect(await db.auditLog.count({ where: { targetId: first.confirmationRef, actionType: "BUSINESS_ACTION_CONFIRMATION_PREPARED" } })).toBe(1);
    await cancel(first.confirmationRef);
    expect(await prepare(intent)).toMatchObject({ state: "cancelled", confirmationRef: first.confirmationRef });
  });

  it("reads only an authorized historical batch ticket with a live result-only grant", async () => {
    const resultScope = "cases.term.result", executeScope = "cases.term.manage";
    const now = await databaseNow();
    const workspaceId = await createBusinessWorkspace(`batch-result-${randomUUID()}`, [resultScope, executeScope]);
    const owner = await addBusinessMember(workspaceId, `owner-${randomUUID()}@example.test`, WorkspaceRole.OWNER, now);
    const admin = await addBusinessMember(workspaceId, `admin-${randomUUID()}@example.test`, WorkspaceRole.ADMIN, now);
    const passwordSetAt = new Date(now.getTime() - 1_000);
    await db.user.update({ where: { id: owner.actor.userId }, data: { passwordHash: hashPassword(password), passwordSetAt } });
    const device = await claimBusinessAccessToken(owner, admin, [resultScope, executeScope], now);
    const other = await claimBusinessAccessToken(admin, owner, [resultScope], now);
    const operationKey = randomUUID(), planDigest = "a".repeat(64);
    const writer = {
      workspaceId, userId: owner.actor.userId, connectionId: device.connectionId,
      capability: executeScope, route: "case_term_plan.execute",
    };
    const intent: ConfirmationIntent = { operationKey, body: { action: "case_term_plan", planDigest }, approval: { kind: "presence" }, reauth: true };
    const pending = await run(tx => prepareBusinessActionConfirmation(tx, writer, intent, "Synthetic pending case term plan"));
    const binding = { confirmationRef: pending.confirmationRef, planDigest };
    await db.workspace.update({ where: { id: workspaceId }, data: {
      featureFlagsJson: JSON.stringify({ memberMcp: true, businessActionAccess: true, businessActionCapabilities: [resultScope] }),
    } });
    expect(await classifyBusinessActionAccessToken(device.accessToken)).toMatchObject({ ok: true, scopes: [resultScope] });
    const qualify = vi.fn(async () => binding);
    const read = (options = {}, load = qualify) => run(tx => readOriginalBatchTermConfirmation(tx, {
      enabled: true, accessToken: device.accessToken, operationKey, ...options,
    }, load));
    await expect(read({ enabled: false })).resolves.toBeNull();
    expect(qualify).not.toHaveBeenCalled();
    await expect(read()).resolves.toEqual({ state: "pending", expiresAt: pending.expiresAt });
    expect(qualify.mock.calls).toHaveLength(1);
    await expect(read({ accessToken: other.accessToken })).resolves.toBeNull();
    await expect(read({ operationKey: randomUUID() })).resolves.toBeNull();
    await expect(read({}, vi.fn(async () => ({ ...binding, planDigest: "b".repeat(64) })))).resolves.toBeNull();
    await db.workspace.update({ where: { id: workspaceId }, data: {
      featureFlagsJson: JSON.stringify({ memberMcp: true, businessActionAccess: true, businessActionCapabilities: [resultScope, executeScope] }),
    } });
    const session = await db.authSession.create({ data: {
      userId: writer.userId, activeWorkspaceId: workspaceId, providerType: AUTH_SESSION_PROVIDER_TYPES.PASSWORD,
      sessionKeyHash: randomUUID(), expiresAt: new Date(now.getTime() + 60_000),
    } });
    const proofCheckedAt = await databaseNow();
    const expiresAt = new Date(proofCheckedAt.getTime() + 2_500);
    await decideBusinessActionConfirmation({ userId: writer.userId, workspaceId, authSessionId: session.id },
      pending.confirmationRef, { kind: "confirm", password });
    await db.businessActionConfirmation.update({ where: { id: pending.confirmationRef }, data: { expiresAt } });
    const consumedAt = await run(async tx => {
      await consumeBusinessActionConfirmation(tx, writer, pending.confirmationRef, intent);
      const [sample] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT UTC_TIMESTAMP(3) AS now`;
      return sample.now;
    });
    await db.workspace.update({ where: { id: workspaceId }, data: {
      featureFlagsJson: JSON.stringify({ memberMcp: true, businessActionAccess: true, businessActionCapabilities: [resultScope] }),
    } });
    const proof = { confirmedSessionId: session.id, proofCheckedAt, proofPasswordSetAt: passwordSetAt as Date | null, consumedAt };
    const consumed = { state: "consumed", expiresAt: expiresAt.toISOString() };
    await expect(read()).resolves.toEqual(consumed);
    const withProof = (historicalBrowserProof: typeof proof) => vi.fn(async () => ({ ...binding, historicalBrowserProof }));
    for (const wrong of [
      { ...proof, confirmedSessionId: randomUUID() },
      { ...proof, proofCheckedAt: new Date(consumedAt.getTime() + 1) },
      { ...proof, proofPasswordSetAt: null },
      { ...proof, consumedAt: expiresAt },
    ]) await expect(read({}, withProof(wrong))).resolves.toEqual(consumed);
    const valid = withProof(proof);
    await expect(read({}, valid)).resolves.toEqual({ ...consumed, settledBrowserProof: true });
    await delay(Math.max(0, expiresAt.getTime() - (await databaseNow()).getTime() + 10));
    expect((await databaseNow()).getTime()).toBeGreaterThanOrEqual(expiresAt.getTime());
    await expect(read({}, valid)).resolves.toEqual({ ...consumed, settledBrowserProof: true });
    await db.aiDeviceGrant.update({ where: { connectionId: device.connectionId }, data: { revokedAt: now } });
    qualify.mockClear();
    await expect(read()).resolves.toBeNull();
    expect(qualify).not.toHaveBeenCalled();
    expect(await db.businessActionConfirmation.findUnique({ where: { id: pending.confirmationRef } })).toMatchObject({ status: "consumed" });
  }, 15_000);

  it("admits only five pending tickets even when creates race", async () => {
    const batch = await Promise.allSettled(Array.from({ length: 8 }, () => prepare()));
    const successes = batch.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
    expect(successes).toHaveLength(5);
    for (const result of batch) {
      if (result.status === "rejected") expect(result.reason).toMatchObject({ code: "pending_limit" });
    }
    for (const result of successes) await cancel(result.confirmationRef);
  });

  it("has one absence code for missing or mismatched subjects, connections and workspaces", async () => {
    const intent = operation();
    const { confirmationRef: ref } = await prepare(intent);
    const misses = [
      readBusinessActionConfirmation(actor, randomUUID()),
      readBusinessActionConfirmation(otherActor, ref),
      readBusinessActionConfirmation({ ...actor, connectionId: otherActor.connectionId }, ref),
      readBusinessActionConfirmation({ ...actor, workspaceId: randomUUID() }, ref),
      readBusinessActionConfirmationForWebsite(otherWebsite, ref),
      readBusinessActionConfirmationForWebsite(website, randomUUID()),
      decideBusinessActionConfirmation(otherWebsite, ref, { kind: "confirm" }),
      decideBusinessActionConfirmation(website, randomUUID(), { kind: "confirm" }),
      run(tx => consumeBusinessActionConfirmation(tx, otherActor, ref, intent)),
    ];
    const denied = await Promise.allSettled(misses);
    expect(denied.map(result => result.status === "rejected" ? JSON.stringify(result.reason) : result.status))
      .toEqual(Array(misses.length).fill(JSON.stringify({ code: "not_found" })));
    await expect(confirmWithWrongSession(wrongWorkspace, ref)).rejects.toMatchObject({ code: "reauthentication_required" });
    await expect(confirmWithWrongSession(wrongProvider, ref)).rejects.toMatchObject({ code: "reauthentication_required" });
    const revokedAt = await databaseNow();
    await db.authSession.update({ where: { id: website.authSessionId }, data: { revokedAt } });
    try {
      await expect(confirm(ref)).rejects.toMatchObject({ code: "reauthentication_required" });
    } finally {
      await db.authSession.update({ where: { id: website.authSessionId }, data: { revokedAt: null } });
    }
    await db.membership.update({ where: { id: membershipId }, data: { status: MembershipStatus.INACTIVE } });
    try {
      await expect(confirm(ref)).rejects.toMatchObject({ code: "not_found" });
    } finally {
      await db.membership.update({ where: { id: membershipId }, data: { status: MembershipStatus.ACTIVE } });
    }
    expect(await readBusinessActionConfirmationForWebsite(website, ref)).toMatchObject({
      state: "pending", summary: "Approve record ••• 1", capability,
    });
    await cancel(ref);
  });

  function confirmWithWrongSession(session: typeof website, ref: string) {
    return decideBusinessActionConfirmation(session, ref, { kind: "confirm" });
  }

  it("does not prepare or consume an approval by the original applicant", async () => {
    const own: ConfirmationIntent = { ...operation(), approval: { kind: "dual_approval", requesterUserId: actor.userId } };
    await expect(prepare(own)).rejects.toMatchObject({ code: "self_approval" });
    const intent: ConfirmationIntent = { ...own, approval: { kind: "dual_approval", requesterUserId: otherActor.userId } };
    const { confirmationRef: ref } = await prepare(intent);
    await confirm(ref);
    await expect(consume(ref, own)).rejects.toMatchObject({ code: "self_approval" });
    expect(await consume(ref, intent)).toMatchObject({ confirmationRef: ref, method: "website" });
  });

  it("requires a canonical applicant ID for dual approval", async () => {
    const intent: ConfirmationIntent = { ...operation(), approval: { kind: "dual_approval", requesterUserId: otherActor.userId } };
    const { confirmationRef: ref } = await prepare(intent);
    await confirm(ref);
    for (const requesterUserId of ["", " ", ` ${actor.userId}`]) {
      const missing = { ...intent, approval: { kind: "dual_approval" as const, requesterUserId } };
      await expect(prepare({ ...missing, operationKey: randomUUID() })).rejects.toMatchObject({ code: "approval_requester_required" });
      await expect(consume(ref, missing)).rejects.toMatchObject({ code: "approval_requester_required" });
    }
    await consume(ref, intent);
  });

  it("binds one consumption to the business write and keeps confirmed state on rollback", async () => {
    const intent = operation();
    const { confirmationRef: ref } = await prepare(intent);
    await expect(consume(ref, intent)).rejects.toMatchObject({ code: "confirmation_pending" });
    await confirm(ref);
    await expect(consume(ref, { ...intent, body: { ...intent.body, version: 2 } })).rejects.toMatchObject({ code: "binding_mismatch" });
    await expect(run(tx => consumeBusinessActionConfirmation(tx, { ...actor, route: "fixture/other:POST" }, ref, intent)))
      .rejects.toMatchObject({ code: "binding_mismatch" });
    const write = async (tx: Prisma.TransactionClient) => {
      await consumeBusinessActionConfirmation(tx, actor, ref, intent);
      return tx.workspace.update({ where: { id: actor.workspaceId }, data: { name: "Synthetic business effect" } });
    };
    await expect(run(async tx => {
      await write(tx);
      throw new Error("synthetic failure");
    })).rejects.toThrow("synthetic failure");
    expect(await readBusinessActionConfirmation(actor, ref)).toMatchObject({ state: "confirmed" });
    expect((await db.workspace.findUniqueOrThrow({ where: { id: actor.workspaceId } })).name).not.toBe("Synthetic business effect");
    const attempts = await Promise.allSettled([run(write), run(write)]);
    expect(attempts.filter(attempt => attempt.status === "fulfilled")).toHaveLength(1);
    expect(attempts.filter(attempt => attempt.status === "rejected")).toMatchObject([{ reason: { code: "confirmation_consumed" } }]);
    await expect(consume(ref, intent)).rejects.toMatchObject({ code: "confirmation_consumed" });
  });

  it("requires the same live device grant and workspace capability at execution", async () => {
    const intent = operation();
    const { confirmationRef: ref } = await prepare(intent);
    await confirm(ref);
    const where = { connectionId: actor.connectionId };
    const revokedAt = await databaseNow();
    await db.aiDeviceGrant.update({ where, data: { revokedAt } });
    try {
      await expect(consume(ref, intent)).rejects.toMatchObject({ code: "not_found" });
    } finally {
      await db.aiDeviceGrant.update({ where, data: { revokedAt: null } });
    }
    // A session unused past its idle limit has ended, though its written expiry is still ahead.
    const times = await db.aiDeviceGrant.findUniqueOrThrow({ where, select: { issuedAt: true, lastRefreshAt: true } });
    const idleSince = new Date(revokedAt.getTime() - 86_460_000);
    await db.aiDeviceGrant.update({ where, data: { issuedAt: idleSince, lastRefreshAt: idleSince } });
    try {
      await expect(consume(ref, intent)).rejects.toMatchObject({ code: "not_found" });
    } finally {
      await db.aiDeviceGrant.update({ where, data: times });
    }
    const workspace = await db.workspace.findUniqueOrThrow({ where: { id: actor.workspaceId } });
    await db.workspace.update({ where: { id: workspace.id }, data: { featureFlagsJson: "{}" } });
    try {
      await expect(consume(ref, intent)).rejects.toMatchObject({ code: "not_found" });
    } finally {
      await db.workspace.update({ where: { id: workspace.id }, data: { featureFlagsJson: workspace.featureFlagsJson } });
    }
    await consume(ref, intent);
  });

  it("closes rejected and cancelled tickets and expires pending and confirmed tickets", async () => {
    const intent = operation();
    const { confirmationRef: rejected } = await prepare(intent);
    await decideBusinessActionConfirmation(website, rejected, { kind: "reject" });
    await expect(consume(rejected, intent)).rejects.toMatchObject({ code: "confirmation_rejected" });
    const { confirmationRef: cancelled } = await prepare();
    await cancel(cancelled);
    await expect(confirm(cancelled)).rejects.toMatchObject({ code: "confirmation_cancelled" });
    for (const accepted of [false, true]) {
      const expiring = operation();
      const { confirmationRef: ref } = await prepare(expiring);
      if (accepted) await confirm(ref);
      await db.$executeRaw`UPDATE BusinessActionConfirmation SET expiresAt = UTC_TIMESTAMP(3) WHERE id = ${ref}`;
      expect(await readBusinessActionConfirmation(actor, ref)).toMatchObject({ state: "expired" });
      await expect(consume(ref, expiring)).rejects.toMatchObject({ code: "confirmation_expired" });
      await expect(confirm(ref)).rejects.toMatchObject({ code: "confirmation_expired" });
    }
  });

  it("checks ticket expiry at the update after a transaction waits", async () => {
    const intent = operation();
    const { confirmationRef: ref } = await prepare(intent);
    await confirm(ref);
    await db.$executeRaw`UPDATE BusinessActionConfirmation
      SET expiresAt = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 1500000 MICROSECOND) WHERE id = ${ref}`;
    const locked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const blocker = db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM User WHERE id = ${actor.userId} FOR UPDATE`;
      locked.resolve();
      await release.promise;
    });
    await locked.promise;
    const attempt = expect(consume(ref, intent)).rejects.toMatchObject({ code: "confirmation_expired" });
    try {
      await new Promise(resolve => setTimeout(resolve, 1650));
    } finally {
      release.resolve();
      await blocker;
    }
    await attempt;
    expect((await db.businessActionConfirmation.findUniqueOrThrow({ where: { id: ref } })).status).toBe("confirmed");
  });

  it.each([
    ["grant", "prepare"], ["connection", "prepare"],
    ["grant", "confirm"], ["connection", "confirm"],
    ["grant", "reject"], ["connection", "reject"],
    ["grant", "consume"], ["connection", "consume"],
  ] as const)("refuses %s expiry while %s waits on its authorization read", async (expiry, action) => {
    const intent = operation();
    const ref = action === "prepare" ? null : (await prepare(intent)).confirmationRef;
    if (ref && action === "consume") await confirm(ref);
    const tickets = { where: { connectionId: actor.connectionId }, orderBy: { id: "asc" as const } };
    const before = await db.businessActionConfirmation.findMany(tickets);
    const audits = await db.auditLog.count({ where: { targetType: "BusinessActionConfirmation", userId: actor.userId } });
    const workspace = await db.workspace.findUniqueOrThrow({ where: { id: actor.workspaceId } });
    const grant = await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: actor.connectionId } });
    const connection = await db.memberAgentConnection.findUniqueOrThrow({ where: { id: actor.connectionId } });
    const locked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const blocker = db.$transaction(async tx => {
      if (expiry === "grant") {
        await tx.$queryRaw`SELECT id FROM AiDeviceGrant WHERE id = ${grant.id} FOR UPDATE`;
      } else {
        await tx.$queryRaw`SELECT id FROM MemberAgentConnection WHERE id = ${connection.id} FOR UPDATE`;
      }
      locked.resolve();
      await release.promise;
      if (expiry === "grant") {
        await tx.$executeRaw`UPDATE AiDeviceGrant SET expiresAt = UTC_TIMESTAMP(3) WHERE id = ${grant.id}`;
      } else {
        await tx.$executeRaw`UPDATE MemberAgentConnection SET claimDeadlineAt = UTC_TIMESTAMP(3) WHERE id = ${connection.id}`;
      }
    }, { timeout: 10_000 });
    await locked.promise;

    const apply = async () => {
      if (ref === null) return prepare(intent);
      if (action === "confirm" || action === "reject") return decideBusinessActionConfirmation(website, ref, { kind: action });
      return run(async tx => {
        await consumeBusinessActionConfirmation(tx, actor, ref, intent);
        await tx.workspace.update({ where: { id: actor.workspaceId }, data: { name: "Expired authorization effect" } });
      });
    };
    const attempt = Promise.allSettled([apply()]);
    const observed = await Promise.race([
      attempt.then(() => "settled"),
      new Promise(resolve => setTimeout(() => resolve("waiting"), 250)),
    ]);
    release.resolve();
    const [write, authorization] = await Promise.allSettled([attempt, blocker]);
    if (expiry === "grant") {
      await db.aiDeviceGrant.update({ where: { id: grant.id }, data: { expiresAt: grant.expiresAt } });
    } else {
      await db.memberAgentConnection.update({ where: { id: connection.id }, data: { claimDeadlineAt: connection.claimDeadlineAt } });
    }
    expect(observed).toBe("waiting");
    expect(authorization.status).toBe("fulfilled");
    if (write.status === "rejected") throw write.reason;
    const [outcome] = write.value;
    expect(outcome).toMatchObject({
      status: "rejected", reason: { code: ref === null ? "not_found" : "confirmation_expired" },
    });
    expect(await db.businessActionConfirmation.findMany(tickets)).toEqual(before);
    expect(await db.auditLog.count({ where: { targetType: "BusinessActionConfirmation", userId: actor.userId } })).toBe(audits);
    expect((await db.workspace.findUniqueOrThrow({ where: { id: actor.workspaceId } })).name).toBe(workspace.name);
    if (ref && action !== "consume") await cancel(ref);
  }, 15_000);

  it("requires real password re-verification and persists only proof timestamps", async () => {
    const intent = { ...operation(), reauth: true };
    const { confirmationRef: ref } = await prepare(intent);
    await expect(confirm(ref)).rejects.toMatchObject({ code: "reauthentication_required" });
    await confirm(ref, password);
    const evidence = await db.businessActionConfirmation.findUniqueOrThrow({ where: { id: ref } });
    expect(evidence).toMatchObject({
      confirmedSessionId: website.authSessionId, passwordSetAt, passwordVerifiedAt: expect.any(Date), method: "website",
    });
    const decision = await db.auditLog.findFirstOrThrow({ where: { targetId: ref, actionType: "BUSINESS_ACTION_CONFIRMATION_CONFIRMED" } });
    expect(decision.payload).not.toContain(website.authSessionId);
    expect(decision.payload).not.toContain(password);
    await db.user.update({ where: { id: actor.userId }, data: { passwordSetAt: await databaseNow() } });
    try {
      await expect(consume(ref, intent)).rejects.toMatchObject({ code: "reauthentication_required" });
    } finally {
      await db.user.update({ where: { id: actor.userId }, data: { passwordSetAt } });
    }
    await consume(ref, intent);
  });

  it("requires the original step-up session to remain live in its workspace until execution", async () => {
    const intent = { ...operation(), reauth: true };
    const { confirmationRef: ref } = await prepare(intent);
    await confirm(ref, password);
    const where = { id: website.authSessionId };
    const { expiresAt, activeWorkspaceId } = await db.authSession.findUniqueOrThrow({ where });
    const original = { revokedAt: null, expiresAt, activeWorkspaceId };
    const workspace = await db.workspace.findUniqueOrThrow({ where: { id: actor.workspaceId } });
    for (const invalid of [
      { revokedAt: await databaseNow() },
      { expiresAt: await databaseNow() },
      { activeWorkspaceId: alternateWorkspaceId },
    ]) {
      await db.authSession.update({ where, data: invalid });
      try {
        await expect(run(async tx => {
          await consumeBusinessActionConfirmation(tx, actor, ref, intent);
          await tx.workspace.update({ where: { id: actor.workspaceId }, data: { name: "Unconfirmed synthetic effect" } });
        })).rejects.toMatchObject({ code: "reauthentication_required" });
        expect(await readBusinessActionConfirmation(actor, ref)).toMatchObject({ state: "confirmed" });
        expect((await db.workspace.findUniqueOrThrow({ where: { id: actor.workspaceId } })).name).toBe(workspace.name);
      } finally {
        await db.authSession.update({ where, data: original });
      }
    }
    await consume(ref, intent);
  });

  it("shares the device approval password attempt budget", async () => {
    const { confirmationRef: ref } = await prepare({ ...operation(), reauth: true });
    for (let attempt = 0; attempt < 8; attempt++) {
      await expect(confirm(ref, "wrong")).rejects.toMatchObject({ code: "password_invalid" });
    }
    await expect(verifyDeviceConfirmationPassword({ userId: actor.userId, authSessionId: website.authSessionId, password, stampSession: true })).rejects.toMatchObject({ code: "rate_limited" });
    await expect(confirm(ref, password)).rejects.toMatchObject({ code: "rate_limited" });
    expect(await readBusinessActionConfirmation(actor, ref)).toMatchObject({ state: "pending" });
  });
});
