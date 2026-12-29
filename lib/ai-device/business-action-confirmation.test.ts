import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { insertAuditLog } from "@/lib/audit";
import { hashPassword } from "@/lib/auth/formal-auth";
import { db } from "@/lib/db";
import { SeatDeviceAuthError, verifyDeviceConfirmationPassword } from "@/lib/seat-device/store-authorize";
import { isCapabilityId } from "./business-action-contract";
import {
  bindTicketHost, cancelBusinessActionConfirmation, consumeBusinessActionConfirmation, decideBusinessActionConfirmation, decideTicket,
  prepareBusinessActionConfirmation, prepareTicket, readBusinessActionConfirmationForWebsite, withTicketHost,
  type ConfirmationIntent,
} from "./business-action-confirmation";

vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/audit", () => ({ insertAuditLog: vi.fn() }));
vi.mock(import("@/lib/seat-device/store-authorize"), async original => {
  const actual = await original();
  return { ...actual, verifyDeviceConfirmationPassword: vi.fn(actual.verifyDeviceConfirmationPassword) };
});
vi.mock("./business-action-device", () => ({
  businessActionStandingColumns: {},
  readBusinessActionStanding: async () => live.standing,
}));

const now = new Date();
const expiresAt = new Date(now.getTime() + 3_600_000);
const generations = { passwordSetAt: now, membershipJoinedAt: now };
const live: { standing: object | null; grant: object } = { standing: null, grant: {} };
const target = { route: "fixture.reserve", capability: "fixture.record.approve" };
const actor = { ...target, userId: "member", workspaceId: "workspace", connectionId: "connection",
  externalScope: null, grantId: "grant", accessDigest: "a".repeat(64) };
const website = { userId: actor.userId, workspaceId: actor.workspaceId, authSessionId: "session" };
const intent: ConfirmationIntent = { operationKey: randomUUID(), approval: { kind: "presence" },
  reauth: true, body: { command: "b".repeat(64), terms: "c".repeat(64) } };
const view = "d".repeat(64);
const host = { ...target, surface: "fixture_ticket", qualify: vi.fn(async () => intent) };
const options = { lock: "pending_tickets" } as const;
const missing = { code: "not_found" };
const ref = "c" + "x".repeat(24);
// Same fixtures as the root client, without its $transaction.
const tx = {} as Prisma.TransactionClient;
const members = [{ userId: actor.userId, status: "ACTIVE" }, { userId: "requester", status: "ACTIVE" }, { userId: "former", status: "INACTIVE" }];
const dual = (requesterUserId: string): ConfirmationIntent => ({ ...intent, approval: { kind: "dual_approval", requesterUserId } });
const prepare = (input = intent) => withTicketHost(host, () => prepareTicket(tx, actor, input, options));
const reject = () => decideTicket(website, ref, { kind: "reject" }, view);

async function pendingTicket(input = intent) {
  await prepare(input);
  const row = await vi.mocked(tx.businessActionConfirmation.create).mock.results[0].value;
  vi.mocked(tx.businessActionConfirmation.findFirst).mockResolvedValue(row);
  return row;
}

async function confirmedTicket(input = intent) {
  const row = await pendingTicket(input);
  return Object.assign(row, { status: "confirmed", method: "website", confirmedAt: now,
    confirmedSessionId: website.authSessionId, passwordSetAt: now, passwordVerifiedAt: now });
}

function usePassword() {
  const password = randomUUID();
  const passwordHash = hashPassword(password);
  const stamp = vi.fn(async () => ({ count: 1 }));
  for (const client of [db, tx]) {
    Object.assign(client, {
      user: { findUnique: async () => ({ email: "fixture", passwordHash, passwordSetAt: now }) },
      failedLoginAttempt: { findUnique: async () => null, findMany: async () => [] },
    });
  }
  Object.assign(db.authSession, { updateMany: stamp });
  return { password, stamp };
}

const lastAudit = () => vi.mocked(insertAuditLog).mock.calls.at(-1)![0];

describe("dedicated confirmation tickets", () => {
  afterEach(() => vi.unstubAllEnvs());

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(insertAuditLog).mockReset();
    vi.stubEnv("HELM_MEMBER_MCP_ENABLED", "true");
    vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "true");
    vi.stubEnv("HELM_BUSINESS_ACTION_RESOURCE", "https://site.example.test/business-actions");
    vi.stubEnv("APP_URL", "https://issuer.example.test");
    live.standing = { identity: { scopes: [actor.capability] }, generations, notAfter: expiresAt.getTime() };
    live.grant = generations;
    Object.assign(tx, {
      $queryRaw: vi.fn(async () => [{ now }]), $executeRaw: vi.fn(async () => 1),
      authSession: { findFirst: vi.fn(async () => ({ expiresAt })) },
      // Like the database collation, lookups ignore case and return the stored ID.
      membership: { findUnique: vi.fn(async ({ where: { workspaceId_userId: key } }) => key.workspaceId === actor.workspaceId
        ? members.find(member => member.userId === key.userId.toLowerCase()) ?? null : null) },
      memberAgentConnection: { findFirst: async () => ({ version: 1 }) },
      aiDeviceGrant: { findUnique: async () => ({ ...live.grant, id: actor.grantId, connectionVersion: 1,
        issuedAt: now, expiresAt, accessExpiresAt: expiresAt, accessDigest: actor.accessDigest,
        audience: "https://site.example.test/business-actions" }) },
      businessActionConfirmation: {
        findFirst: vi.fn(), findUnique: vi.fn(), count: vi.fn(async () => 0),
        create: vi.fn(async ({ data }) => ({ ...data, id: ref })),
        findUniqueOrThrow: vi.fn(async () => ({ id: ref, status: "rejected", expiresAt })),
      },
    });
    Object.assign(db, tx, { $transaction: (work: (client: Prisma.TransactionClient) => unknown) => work(tx) });
  });

  it("hides a stored dedicated ticket before generic qualification, password checks or writes", async () => {
    const row = { ...actor, id: ref, capability: "ticket:fixture_ticket:fixture.record.approve",
      status: "pending", reauth: true, expiresAt };
    vi.mocked(tx.businessActionConfirmation.findFirst).mockResolvedValue(row as never);
    await expect(readBusinessActionConfirmationForWebsite(website, ref)).rejects.toMatchObject(missing);
    await expect(decideBusinessActionConfirmation(website, ref, { kind: "confirm", password: randomUUID() })).rejects.toMatchObject(missing);
    await expect(decideBusinessActionConfirmation(website, ref, { kind: "reject" })).rejects.toMatchObject(missing);
    const websiteQualification = vi.fn(async () => true);
    await expect(readBusinessActionConfirmationForWebsite(website, ref, { externalMemberSurface: "fixture", websiteQualification }))
      .rejects.toMatchObject(missing);
    expect(websiteQualification).not.toHaveBeenCalled();
    expect(verifyDeviceConfirmationPassword).not.toHaveBeenCalled();
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(insertAuditLog).not.toHaveBeenCalled();
  });

  it("requires trusted composition, the exact target, reauthentication and the pending lock", async () => {
    await expect(prepareTicket(tx, actor, intent, options)).rejects.toMatchObject(missing);
    await expect(reject()).rejects.toMatchObject(missing);
    await expect(prepare({ ...intent, reauth: false })).rejects.toMatchObject(missing);
    await expect(prepare({ ...intent, body: { ...intent.body, extra: true } })).rejects.toMatchObject(missing);
    await expect(prepare({ ...intent, approval: { kind: "dual_approval", requesterUserId: actor.userId } }))
      .rejects.toMatchObject({ code: "self_approval" });
    await withTicketHost(host, async () => {
      await expect(prepareTicket(tx, { ...actor, route: "other.action" }, intent, options)).rejects.toMatchObject(missing);
      await expect(prepareTicket(tx, actor, intent, undefined!)).rejects.toMatchObject(missing);
      await expect(decideTicket(website, ref, { kind: "reject", extra: true } as never, view)).rejects.toMatchObject(missing);
    });
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    expect(tx.businessActionConfirmation.create).not.toHaveBeenCalled();
  });

  it("binds detached executor and website functions independently without ambient setup", async () => {
    const config = { ...target, surface: host.surface };
    const executor = bindTicketHost(config);
    const { prepareTicket: issue, cancelTicket: cancel } = executor;
    const { decideTicket: decide } = bindTicketHost(host);
    config.surface = "changed";
    const receipt = await issue(tx, actor, intent, options);
    expect(receipt).toMatchObject({ confirmationRef: ref, surface: host.surface, state: "pending" });
    const row = await vi.mocked(tx.businessActionConfirmation.create).mock.results[0].value;
    vi.mocked(tx.businessActionConfirmation.findFirst).mockResolvedValue(row);
    await expect(executor.decideTicket(website, ref, { kind: "reject" }, view)).rejects.toMatchObject(missing);
    await expect(issue(tx, { ...actor, route: "other.action" }, intent, options)).rejects.toMatchObject(missing);
    await expect(reject()).rejects.toMatchObject(missing);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    await expect(decide(website, ref, { kind: "reject" }, view)).resolves.toMatchObject({ state: "rejected" });
    expect(host.qualify).toHaveBeenCalledTimes(2);
    const next = { ...row, id: "c" + "y".repeat(24) };
    vi.mocked(tx.businessActionConfirmation.findFirst).mockResolvedValueOnce(next);
    await expect(cancel(tx, actor, next.id)).resolves.toMatchObject({ state: "cancelled" });
  });

  it("checks the full stored target on issue, replay and consumed row readback", async () => {
    const { prepareTicket: issue, matchesTicketTarget, consumeTicket: consume } = bindTicketHost(host);
    const first = await issue(tx, actor, intent, options);
    const row = await vi.mocked(tx.businessActionConfirmation.create).mock.results[0].value;
    expect(row.capability).not.toBe(target.capability);
    expect(matchesTicketTarget(row)).toBe(true);
    vi.mocked(tx.businessActionConfirmation.findUnique).mockResolvedValue(row);
    expect(await issue(tx, actor, intent, options)).toEqual(first);
    expect(matchesTicketTarget(await tx.businessActionConfirmation.findUnique({ where: { id: ref } }))).toBe(true);
    vi.mocked(tx.businessActionConfirmation.findFirst).mockResolvedValue({
      ...row, status: "confirmed", method: "website", confirmedAt: now, confirmedSessionId: website.authSessionId,
      passwordSetAt: now, passwordVerifiedAt: now,
    });
    await expect(consume(tx, actor, ref, intent)).resolves.toMatchObject({ confirmationRef: ref, method: "website" });
    const consumed = { ...row, status: "consumed" };
    expect(matchesTicketTarget(consumed)).toBe(true);
    for (const invalid of [null, { ...row, route: "other.action" }, { ...row, capability: target.capability },
      { ...row, capability: "ticket:other:fixture.record.approve" }, { ...consumed, capability: row.capability + ".other" }]) {
      expect(matchesTicketTarget(invalid)).toBe(false);
    }
  });

  it("requires the independently qualified operation to match the original and locked key digest", async () => {
    const row = await pendingTicket();
    const other = { ...row, operationKeyDigest: "e".repeat(64) };
    const read = vi.mocked(tx.businessActionConfirmation.findFirst);
    read.mockResolvedValue(other);
    await expect(withTicketHost(host, reject)).rejects.toMatchObject(missing);
    read.mockResolvedValueOnce(row).mockResolvedValueOnce(row).mockResolvedValueOnce(other);
    await expect(withTicketHost(host, reject)).rejects.toMatchObject(missing);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(insertAuditLog).toHaveBeenCalledTimes(1);
  });

  it("shares the lock, limit and expiry, preserving original receipts only for matching replays", async () => {
    const receipt = await prepare();
    expect(receipt).toEqual({ confirmationRef: ref, state: "pending", surface: host.surface,
      expiresAt: new Date(now.getTime() + 600_000).toISOString() });
    expect(vi.mocked(tx.$queryRaw).mock.calls[0][0].toString()).toContain("FROM BusinessActionConfirmation");
    const row = await vi.mocked(tx.businessActionConfirmation.create).mock.results[0].value;
    expect(row.capability).toBe("ticket:fixture_ticket:fixture.record.approve");
    expect(isCapabilityId(row.capability)).toBe(false);
    vi.mocked(tx.businessActionConfirmation.findUnique).mockResolvedValue(row);
    expect(await prepare()).toEqual(receipt);
    await expect(prepare({ ...intent, body: { ...intent.body, terms: "e".repeat(64) } }))
      .rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(prepareBusinessActionConfirmation(tx, actor, intent, "Ordinary")).rejects.toMatchObject({ code: "idempotency_conflict" });
    expect(insertAuditLog).toHaveBeenCalledTimes(1);
    vi.mocked(tx.businessActionConfirmation.findUnique).mockResolvedValue(null);
    vi.mocked(tx.businessActionConfirmation.count).mockResolvedValue(5);
    await expect(prepare()).rejects.toMatchObject({ code: "pending_limit" });
    expect(tx.businessActionConfirmation.create).toHaveBeenCalledTimes(1);
  });

  it("keeps ordinary receipts unchanged and refuses to relabel or decide an ordinary ticket", async () => {
    const ordinary = await prepareBusinessActionConfirmation(tx, actor, intent, "Ordinary");
    expect(ordinary).toEqual({ confirmationRef: ref, state: "pending", expiresAt: new Date(now.getTime() + 600_000).toISOString() });
    const row = await vi.mocked(tx.businessActionConfirmation.create).mock.results[0].value;
    vi.mocked(tx.businessActionConfirmation.findUnique).mockResolvedValue(row);
    vi.mocked(tx.businessActionConfirmation.findFirst).mockResolvedValue(row);
    await expect(prepare()).rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(withTicketHost(host, reject)).rejects.toMatchObject(missing);
    expect(host.qualify).not.toHaveBeenCalled();
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  it("requires the full managed marker on replay and dedicated readback", async () => {
    const row = await pendingTicket();
    for (const capability of [target.capability, "ticket:other:fixture.record.approve", "ticket:fixture_ticket:fixture.record.read"]) {
      const mismatch = { ...row, capability };
      vi.mocked(tx.businessActionConfirmation.findUnique).mockResolvedValueOnce(mismatch);
      await expect(prepare()).rejects.toMatchObject({ code: "idempotency_conflict" });
      vi.mocked(tx.businessActionConfirmation.findFirst).mockResolvedValueOnce(mismatch);
      await expect(withTicketHost(host, reject)).rejects.toMatchObject(missing);
    }
    expect(host.qualify).not.toHaveBeenCalled();
    expect(tx.businessActionConfirmation.create).toHaveBeenCalledTimes(1);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(insertAuditLog).toHaveBeenCalledTimes(1);
  });

  it("checks the reviewed intent before and during a dedicated decision", async () => {
    await pendingTicket();
    await expect(withTicketHost({ ...host, surface: "other" }, reject)).rejects.toMatchObject(missing);
    await expect(withTicketHost({ ...target, surface: host.surface }, reject)).rejects.toMatchObject(missing);
    host.qualify.mockResolvedValueOnce(intent).mockResolvedValueOnce({ ...intent, operationKey: randomUUID() });
    await expect(withTicketHost(host, reject)).rejects.toMatchObject(missing);
    expect(host.qualify).toHaveBeenCalledWith(tx, expect.objectContaining({ ...website, view, confirmationRef: ref }));
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    await expect(withTicketHost(host, reject)).resolves.toMatchObject({ state: "rejected", confirmationRef: ref });
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(insertAuditLog).toHaveBeenCalledTimes(2);
  });

  it("leaves the ticket pending when terms change after successful password verification", async () => {
    const row = await pendingTicket();
    const { password, stamp } = usePassword();
    const changed = { ...intent, body: { ...intent.body, terms: "e".repeat(64) } };
    const qualify = vi.fn(async () => stamp.mock.calls.length ? changed : intent);
    const confirm = () => decideTicket(website, ref, { kind: "confirm", password }, view);
    await expect(withTicketHost({ ...host, qualify }, confirm)).rejects.toMatchObject(missing);
    expect(verifyDeviceConfirmationPassword).toHaveBeenCalledTimes(1);
    expect(stamp).toHaveBeenCalledTimes(1);
    expect(qualify).toHaveBeenCalledTimes(2);
    expect(row.status).toBe("pending");
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(insertAuditLog).toHaveBeenCalledTimes(1);
  });

  it.each(["password_invalid", "rate_limited"] as const)("propagates %s from the shared verifier without deciding", async code => {
    await pendingTicket();
    vi.mocked(verifyDeviceConfirmationPassword).mockRejectedValueOnce(new SeatDeviceAuthError(code));
    const confirm = () => decideTicket(website, ref, { kind: "confirm", password: randomUUID() }, view);
    await expect(withTicketHost(host, confirm)).rejects.toMatchObject({ code });
    expect(verifyDeviceConfirmationPassword).toHaveBeenCalledTimes(1);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(insertAuditLog).toHaveBeenCalledTimes(1);
  });

  it("refuses incomplete identity, unsupported targets and a changed ticket at the final lock", async () => {
    expect(() => withTicketHost({ ...host, route: "seat-roster.change" }, reject)).toThrow("not_found");
    await withTicketHost(host, async () => {
      await expect(prepareTicket(tx, { ...actor, workspaceId: "" }, intent, options)).rejects.toMatchObject(missing);
      await expect(decideTicket({ ...website, authSessionId: "" }, ref, { kind: "reject" }, view)).rejects.toMatchObject(missing);
      await expect(decideTicket(website, ref, { kind: "reject" }, "")).rejects.toMatchObject(missing);
    });
    const row = await pendingTicket();
    vi.mocked(tx.businessActionConfirmation.findFirst).mockResolvedValueOnce(row).mockResolvedValueOnce(row)
      .mockResolvedValueOnce({ ...row, capability: actor.capability });
    await expect(withTicketHost(host, reject)).rejects.toMatchObject(missing);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  it("rejects a different grant or extra consumption fields before the business write", async () => {
    await pendingTicket();
    await withTicketHost(host, async () => {
      await expect(cancelBusinessActionConfirmation(tx, { ...actor, grantId: "other" }, ref)).rejects.toMatchObject(missing);
      await expect(consumeBusinessActionConfirmation(tx, actor, ref, {
        ...intent, body: { ...intent.body, confirmationRef: ref },
      })).rejects.toMatchObject({ code: "binding_mismatch" });
    });
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(insertAuditLog).toHaveBeenCalledTimes(1);
  });

  describe.each(["cancelled", "consumed"] as const)("terminal audit for %s", state => {
    const executor = bindTicketHost(host);
    const transition = (transaction: Prisma.TransactionClient) => state === "cancelled"
      ? executor.cancelTicket(transaction, actor, ref)
      : executor.consumeTicket(transaction, actor, ref, intent);

    async function readyTicket() {
      return state === "consumed" ? confirmedTicket() : pendingTicket();
    }

    it("records the logical capability and connection once on the caller's transaction", async () => {
      const row = await readyTicket();
      const transaction = { ...tx };
      await transition(transaction);
      expect(insertAuditLog).toHaveBeenCalledTimes(2);
      const [event, options] = vi.mocked(insertAuditLog).mock.calls[1];
      expect(options.client).toBe(transaction);
      expect(event).toMatchObject({
        workspaceId: actor.workspaceId, userId: actor.userId, actor: "Operator terminal", actorType: "USER",
        actionType: `BUSINESS_ACTION_CONFIRMATION_${state.toUpperCase()}`, targetType: "BusinessActionConfirmation", targetId: ref,
      });
      expect(event.payload).toEqual({ capability: actor.capability, connectionId: actor.connectionId, surface: "dedicated_ticket" });
      vi.mocked(tx.businessActionConfirmation.findFirst).mockResolvedValue({ ...row, status: state });
      await expect(transition(transaction)).rejects.toMatchObject({ code: `confirmation_${state}` });
      expect(insertAuditLog).toHaveBeenCalledTimes(2);
      expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    });

    it("propagates an audit failure to the transaction owner", async () => {
      await readyTicket();
      const failure = new Error("audit_insert_count_invalid");
      vi.mocked(insertAuditLog).mockRejectedValueOnce(failure);
      await expect(transition(tx)).rejects.toBe(failure);
      expect(tx.$executeRaw).not.toHaveBeenCalled();
    });

    it("leaves ordinary terminal auditing unchanged", async () => {
      await prepareBusinessActionConfirmation(tx, actor, intent, "Ordinary");
      const row = await vi.mocked(tx.businessActionConfirmation.create).mock.results[0].value;
      const read = vi.mocked(tx.businessActionConfirmation.findFirst);
      if (state === "cancelled") {
        read.mockResolvedValue(row);
        await expect(cancelBusinessActionConfirmation(tx, actor, ref)).resolves.toMatchObject({ state });
      } else {
        read.mockResolvedValue({ ...row, status: "confirmed", method: "website", confirmedAt: now,
          confirmedSessionId: website.authSessionId, passwordSetAt: now, passwordVerifiedAt: now });
        await expect(consumeBusinessActionConfirmation(tx, actor, ref, intent)).resolves.toMatchObject({ confirmationRef: ref });
      }
      expect(insertAuditLog).toHaveBeenCalledTimes(1);
      expect(lastAudit().payload).toEqual({ capability: actor.capability, connectionId: actor.connectionId, inputDigest: row.inputDigest });
    });
  });

  it("marks issue and website decisions as dedicated in the audit payload", async () => {
    const row = await pendingTicket();
    const payload = { capability: actor.capability, connectionId: actor.connectionId, surface: "dedicated_ticket" };
    expect(lastAudit()).toMatchObject({ actionType: "BUSINESS_ACTION_CONFIRMATION_PREPARED" });
    expect(lastAudit().payload).toEqual({ ...payload, inputDigest: row.inputDigest });
    await withTicketHost(host, reject);
    expect(lastAudit()).toMatchObject({ actionType: "BUSINESS_ACTION_CONFIRMATION_REJECTED" });
    expect(lastAudit().payload).toEqual(payload);
    const { password } = usePassword();
    vi.mocked(tx.businessActionConfirmation.findUniqueOrThrow).mockResolvedValueOnce({ id: ref, status: "confirmed", expiresAt } as never);
    await expect(withTicketHost(host, () => decideTicket(website, ref, { kind: "confirm", password }, view)))
      .resolves.toMatchObject({ state: "confirmed" });
    expect(lastAudit()).toMatchObject({ actionType: "BUSINESS_ACTION_CONFIRMATION_CONFIRMED" });
    expect(lastAudit().payload).toEqual(payload);
  });

  it("refuses the root client for every dedicated terminal step and leaves ordinary steps unchanged", async () => {
    const executor = bindTicketHost(host);
    for (const step of [
      () => executor.prepareTicket(db, actor, intent, options),
      () => executor.consumeTicket(db, actor, ref, intent),
      () => executor.cancelTicket(db, actor, ref),
      () => withTicketHost(host, () => prepareTicket(db, actor, intent, options)),
      () => withTicketHost(host, () => consumeBusinessActionConfirmation(db, actor, ref, intent)),
      () => withTicketHost(host, () => cancelBusinessActionConfirmation(db, actor, ref)),
    ]) {
      await expect(step()).rejects.toThrow("Transaction required");
    }
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    await prepareBusinessActionConfirmation(db, actor, intent, "Ordinary");
    vi.mocked(tx.businessActionConfirmation.findFirst)
      .mockResolvedValue(await vi.mocked(tx.businessActionConfirmation.create).mock.results[0].value);
    await expect(cancelBusinessActionConfirmation(db, actor, ref)).resolves.toMatchObject({ state: "cancelled" });
  });

  it("returns a rejected promise instead of throwing for a refused terminal step", async () => {
    const wrong = { ...actor, route: "other.action" };
    const executor = bindTicketHost(host);
    for (const step of [
      () => withTicketHost(host, () => consumeBusinessActionConfirmation(tx, wrong, ref, intent)),
      () => withTicketHost(host, () => prepareBusinessActionConfirmation(tx, actor, intent, "Ordinary")),
      () => executor.prepareTicket(tx, wrong, intent, options),
      () => executor.consumeTicket(tx, wrong, ref, intent),
      () => executor.cancelTicket(tx, wrong, ref),
    ]) {
      const result = step();
      expect(result).toBeInstanceOf(Promise);
      await expect(result).rejects.toMatchObject(missing);
    }
  });

  it("refuses the generic issue for the bound target only", async () => {
    await withTicketHost(host, async () => {
      await expect(prepareBusinessActionConfirmation(tx, actor, intent, "Ordinary")).rejects.toMatchObject(missing);
      await expect(prepareBusinessActionConfirmation(tx, actor, intent, "Ordinary", { externalMemberSurface: "fixture" }))
        .rejects.toMatchObject(missing);
      expect(tx.businessActionConfirmation.create).not.toHaveBeenCalled();
      await expect(prepareBusinessActionConfirmation(tx, { ...actor, route: "other.action" }, intent, "Ordinary"))
        .resolves.toMatchObject({ state: "pending" });
    });
    expect(vi.mocked(tx.businessActionConfirmation.create).mock.calls[0][0].data).toMatchObject({ capability: actor.capability });
  });

  it("resolves the dual approval requester from stored membership when issuing", async () => {
    for (const self of [actor.userId, actor.userId.toUpperCase()]) {
      await expect(prepare(dual(self))).rejects.toMatchObject({ code: "self_approval" });
    }
    for (const other of ["former", "absent", "REQUESTER"]) {
      await expect(prepare(dual(other))).rejects.toMatchObject({ code: "approval_requester_required" });
    }
    expect(tx.businessActionConfirmation.create).not.toHaveBeenCalled();
    await expect(prepare(dual("requester"))).resolves.toMatchObject({ state: "pending" });
    expect(tx.membership.findUnique).toHaveBeenCalledWith({
      where: { workspaceId_userId: { workspaceId: actor.workspaceId, userId: "requester" } }, select: { userId: true, status: true },
    });
  });

  it.each(["decision", "consumption"] as const)("requires the requester to remain active at %s", async step => {
    const input = dual("requester");
    await (step === "decision" ? pendingTicket(input) : confirmedTicket(input));
    const run = () => step === "decision"
      ? withTicketHost({ ...host, qualify: async () => input }, reject)
      : bindTicketHost(host).consumeTicket(tx, actor, ref, input);
    const requester = members.find(member => member.userId === "requester")!;
    requester.status = "INACTIVE";
    try {
      await expect(run()).rejects.toMatchObject({ code: "approval_requester_required" });
    } finally {
      requester.status = "ACTIVE";
    }
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(insertAuditLog).toHaveBeenCalledTimes(1);
    await expect(run()).resolves.toMatchObject({ confirmationRef: ref });
  });

  const later = new Date(now.getTime() + 1_000);
  const renewed = { ...generations, passwordSetAt: later };
  const standing = { identity: { scopes: [actor.capability] }, generations, notAfter: expiresAt.getTime() };
  it.each([
    ["the password changed", "reauthentication_required", () => { live.standing = { ...standing, generations: renewed }; }],
    ["the password changed and the device signed in again", "reauthentication_required",
      () => { live.standing = { ...standing, generations: renewed }; live.grant = renewed; }],
    ["the confirming session ended", "reauthentication_required",
      () => { vi.mocked(tx.authSession.findFirst).mockResolvedValueOnce(null); }],
    ["the capability was withdrawn", "not_found", () => { live.standing = { ...standing, identity: { scopes: [] } }; }],
    ["the member lost standing", "not_found", () => { live.standing = null; }],
    ["the ticket expired", "confirmation_expired", (row: { expiresAt: Date }) => { row.expiresAt = now; }],
  ] as const)("refuses consumption after confirmation when %s", async (_case, code, change) => {
    const row = await confirmedTicket();
    const original = row.expiresAt;
    const consume = () => bindTicketHost(host).consumeTicket(tx, actor, ref, intent);
    change(row);
    await expect(consume()).rejects.toMatchObject({ code });
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(insertAuditLog).toHaveBeenCalledTimes(1);
    live.standing = standing;
    live.grant = generations;
    row.expiresAt = original;
    await expect(consume()).resolves.toMatchObject({ confirmationRef: ref });
    expect(tx.authSession.findFirst).toHaveBeenLastCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: website.authSessionId, revokedAt: null }),
    }));
  });

  it("isolates concurrent host bindings and keeps the generic decision closed inside either context", async () => {
    await pendingTicket();
    const alternate = { ...host, surface: "other" };
    await Promise.all([
      withTicketHost(alternate, async () => {
        await Promise.resolve();
        await expect(reject()).rejects.toMatchObject(missing);
      }),
      withTicketHost(host, async () => {
        await expect(decideBusinessActionConfirmation(website, ref, { kind: "reject" })).rejects.toMatchObject(missing);
        await expect(reject()).resolves.toMatchObject({ state: "rejected" });
      }),
    ]);
    await expect(reject()).rejects.toMatchObject(missing);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it("requires the issuing host again when consuming a confirmed ticket", async () => {
    const row = await pendingTicket();
    vi.mocked(tx.businessActionConfirmation.findFirst).mockResolvedValue({
      ...row, status: "confirmed", method: "website", confirmedAt: now, confirmedSessionId: website.authSessionId,
      passwordSetAt: now, passwordVerifiedAt: now,
    });
    const consume = () => consumeBusinessActionConfirmation(tx, actor, ref, intent);
    await expect(consume()).rejects.toMatchObject(missing);
    await expect(withTicketHost({ ...host, surface: "other" }, consume)).rejects.toMatchObject(missing);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    await expect(withTicketHost(host, consume)).resolves.toEqual({
      confirmationRef: ref, method: "website", confirmedAt: now.toISOString(),
    });
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it("allows cancellation through the existing terminal path only in the matching scope", async () => {
    await pendingTicket();
    const cancel = () => cancelBusinessActionConfirmation(tx, actor, ref);
    await expect(cancel()).rejects.toMatchObject(missing);
    await expect(withTicketHost({ ...host, surface: "other" }, cancel)).rejects.toMatchObject(missing);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    await expect(withTicketHost(host, cancel)).resolves.toMatchObject({ state: "cancelled" });
  });
});
