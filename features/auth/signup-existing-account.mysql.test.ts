import { createHash, randomInt, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const jar = vi.hoisted(() => new Map<string, string>());
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({
    get: (name: string) => jar.has(name) ? { name, value: jar.get(name)! } : undefined,
    set: (name: string, value: string) => { jar.set(name, value); },
    delete: (name: string) => { jar.delete(name); },
  }),
}));

// The real workspace creation, except that one test can make it stop early.
const creation = vi.hoisted(() => ({ before: null as null | ((userId: string) => Promise<void>) }));
vi.mock("@/lib/auth/trial-onboarding", async (load) => {
  const real = await load<typeof import("@/lib/auth/trial-onboarding")>();
  return {
    ...real,
    createSelfServeTrialOrganization: async (input: Parameters<typeof real.createSelfServeTrialOrganization>[0]) => {
      await creation.before?.(input.user.id);
      return real.createSelfServeTrialOrganization(input);
    },
  };
});

// The real system mail (not configured here), unless a test decides delivery.
const mail = vi.hoisted(() => ({ send: null as null | ((input: { to: string; text: string }) => Promise<unknown>) }));
vi.mock("@/lib/notifications/system-mail", async (load) => {
  const real = await load<typeof import("@/lib/notifications/system-mail")>();
  return {
    ...real,
    sendSystemMailIfConfigured: (input: Parameters<typeof real.sendSystemMailIfConfigured>[0]) =>
      mail.send ? mail.send(input) : real.sendSystemMailIfConfigured(input),
  };
});

import {
  completeFirstLoginIdentityCompletionAction,
  completeTrialSignupVerificationAction,
  passwordLoginAction,
  startTrialSignupAction,
} from "@/features/auth/actions";
import { hashPassword, verifyPassword } from "@/lib/auth/formal-auth";
import { writePublicOauthSignupPrefillCookie } from "@/lib/auth/public-oauth";
import { createSession } from "@/lib/auth/session";
import { db } from "@/lib/db";

/**
 * Signup against accounts that already exist, through the real start and
 * completion actions on a real MySQL server, and first-login completion of the
 * same accounts. Shares the isolated database and the environment names of
 * auth-verification-code-cas.mysql.test.ts; CI runs it as its own named step.
 */
const databaseUrl = process.env.CAIO_ACCESS_GATEWAY_DATABASE_URL;
if (databaseUrl) {
  const name = decodeURIComponent(new URL(databaseUrl).pathname.slice(1));
  if (process.env.DATABASE_URL !== databaseUrl || !name.startsWith("helm_caio_gw_") ||
      name !== process.env.CAIO_ACCESS_GATEWAY_TEST_DATABASE_NAME) {
    throw new Error("Signup account tests require the confirmed isolated MySQL database");
  }
}
const mysql = databaseUrl ? describe.sequential : describe.skip;

const chosen = "ChosenPassword123";
const original = "OriginalPassword456";
const tag = randomUUID().slice(0, 8);

mysql("signup and existing accounts on MySQL", () => {
  beforeEach(() => {
    jar.clear();
    creation.before = null;
    mail.send = null;
    vi.unstubAllEnvs();
    vi.stubEnv("HELM_ORGANIZATION_CREATION_MODE", "self-service");
    vi.stubEnv("HELM_DEPLOYMENT_SELF_SERVE_SIGNUP", "true");
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    const users = (await db.user.findMany({ where: { email: { endsWith: `${tag}@example.test` } }, select: { id: true } })).map(u => u.id);
    const workspaces = (await db.workspace.findMany({
      where: { OR: [{ slug: { startsWith: `signup-${tag}` } }, { memberships: { some: { userId: { in: users } } } }] },
      select: { id: true },
    })).map(w => w.id);
    await db.memberActivationToken.deleteMany({ where: { userId: { in: users } } });
    await db.authSession.deleteMany({ where: { userId: { in: users } } });
    await db.authEnrollment.deleteMany({ where: { email: { endsWith: `${tag}@example.test` } } });
    await db.authVerificationCode.deleteMany({ where: { OR: [{ codeHash: tag }, { target: { endsWith: `${tag}@example.test` } }] } });
    await db.auditLog.deleteMany({ where: { workspaceId: { in: workspaces } } });
    await db.eventLog.deleteMany({ where: { workspaceId: { in: workspaces } } });
    await db.membership.deleteMany({ where: { userId: { in: users } } });
    await db.workspace.deleteMany({ where: { id: { in: workspaces } } });
    await db.user.deleteMany({ where: { id: { in: users } } });
    await db.$disconnect();
  });

  const contact = () => ({
    email: `${randomUUID()}.${tag}@example.test`,
    phone: `+86139${String(randomInt(0, 10 ** 8)).padStart(8, "0")}`,
  });
  const account = (id: string) => db.user.findUniqueOrThrow({ where: { id } });

  async function existingUser(input: { email: string; phone?: string | null; password?: string | null; phoneVerifiedAt?: Date | null; lastLoginAt?: Date }) {
    return db.user.create({ data: {
      email: input.email, phone: input.phone ?? null, name: "Existing member", title: "Existing title",
      phoneVerifiedAt: input.phoneVerifiedAt ?? null, lastLoginAt: input.lastLoginAt ?? null,
      ...(input.password ? { passwordHash: hashPassword(input.password), passwordSetAt: new Date("2026-01-01") } : {}),
    } });
  }

  async function invitedTo(userId: string) {
    const workspace = await db.workspace.create({ data: {
      name: "Synthetic signup workspace", slug: `signup-${tag}-${randomUUID()}`,
      featureFlagsJson: JSON.stringify({ membershipAutoActivation: true }),
    } });
    const membership = await db.membership.create({ data: { workspaceId: workspace.id, userId, role: "MEMBER", status: "INVITED" } });
    return { workspace, membership };
  }

  function providerConfirmed(input: { email?: string; phone?: string; invitedWorkspaceId?: string }) {
    writePublicOauthSignupPrefillCookie(
      { set: (name, value) => { jar.set(name, value); } },
      { provider: "dingtalk", organizationName: "Synthetic organization", ...input },
    );
  }

  const begin = (input: { email: string; phone: string }) => startTrialSignupAction({
    ...input, name: "New name", title: "New title", organizationName: `Signup ${tag}`,
    password: chosen, confirmPassword: chosen, locale: "en-US",
  });

  async function start(input: { email: string; phone: string }) {
    const result = await begin(input);
    if (!result.ok || !result.enrollmentId || !result.verificationPreview) throw new Error(result.error);
    const { emailCode, phoneCode } = result.verificationPreview;
    return { result, answer: { enrollmentId: result.enrollmentId, emailCode: emailCode ?? "", phoneCode: phoneCode ?? "" } };
  }

  async function expectUntouched(before: Awaited<ReturnType<typeof existingUser>>) {
    expect(await account(before.id)).toEqual(before);
    expect(await db.authSession.count({ where: { userId: before.id } })).toBe(0);
    expect(await db.membership.count({ where: { userId: before.id } })).toBe(0);
  }

  it("creates a new account and workspace with both codes", async () => {
    const who = contact();
    const { answer } = await start(who);
    expect(await completeTrialSignupVerificationAction(answer)).toMatchObject({ ok: true, redirectTo: "/setup?onboarding=trial" });
    const user = await db.user.findUniqueOrThrow({ where: { email: who.email }, include: { memberships: true, authSessions: true } });
    expect(verifyPassword(chosen, user.passwordHash)).toBe(true);
    expect(user).toMatchObject({ phone: who.phone, memberships: [{ role: "OWNER", status: "ACTIVE" }], authSessions: [{ providerType: "VERIFIED_SIGNUP" }] });
  });

  it("needs the email code when the provider confirmed only the phone", async () => {
    const who = contact();
    const before = await existingUser({ email: who.email, password: original });
    providerConfirmed({ phone: who.phone });
    const { result, answer } = await start(who);
    expect(result).toMatchObject({ requiresEmailCode: true, requiresPhoneCode: false });
    expect(await completeTrialSignupVerificationAction({ enrollmentId: answer.enrollmentId })).toMatchObject({ ok: false });
    const wrong = answer.emailCode === "000000" ? "000001" : "000000";
    expect(await completeTrialSignupVerificationAction({ enrollmentId: answer.enrollmentId, emailCode: wrong })).toMatchObject({ ok: false });
    await expectUntouched(before);
  });

  it.each([
    { name: "both codes", confirm: false },
    { name: "both contacts confirmed by the provider", confirm: true },
  ])("keeps an account that has a password: $name", async ({ confirm }) => {
    const who = contact();
    const before = await existingUser({ email: who.email, password: original });
    if (confirm) providerConfirmed(who);
    const { result, answer } = await start(who);
    expect(result.ok).toBe(true);
    const done = await completeTrialSignupVerificationAction(answer);
    expect(done).toMatchObject({ ok: false, error: expect.stringContaining("Please sign in") });
    await expectUntouched(before);
  });

  it.each([
    { name: "both codes", emailOnly: false },
    { name: "only the email confirmed by the provider", emailOnly: true },
  ])("keeps an account on hold that has no password: $name", async ({ emailOnly }) => {
    const who = contact();
    const before = await existingUser({ email: who.email });
    const hold = await db.accountHold.create({ data: { userId: before.id, held: true, members: "[]", revision: randomUUID() } });
    if (emailOnly) providerConfirmed({ email: who.email });
    const { answer } = await start(who);
    expect(await completeTrialSignupVerificationAction(answer)).toMatchObject({ ok: false, error: expect.stringContaining("Please sign in") });
    await expectUntouched(before);
    expect(await db.accountHold.findUniqueOrThrow({ where: { userId: before.id } })).toEqual(hold);
  });

  it("answers the start step the same way with and without an existing account", async () => {
    const [known, unknown] = [contact(), contact()];
    await existingUser({ email: known.email, password: original });
    const shape = async (who: typeof known) => {
      const { result } = await start(who);
      return { ...result, enrollmentId: null, verificationPreview: null };
    };
    expect(await shape(known)).toEqual(await shape(unknown));
  });

  it("finishes an invited account that never had a password", async () => {
    const who = contact();
    const invited = await existingUser({ email: who.email });
    const { workspace, membership } = await invitedTo(invited.id);
    const token = await db.memberActivationToken.create({ data: {
      tokenHash: createHash("sha256").update(randomUUID()).digest("hex"), userId: invited.id, membershipId: membership.id,
      workspaceId: workspace.id, issuedByUserId: invited.id, issuedBySessionId: "synthetic", issuerWorkspaceId: workspace.id,
      membershipUpdatedAt: membership.updatedAt, emailHash: "synthetic", expiresAt: new Date(Date.now() + 60_000),
    } });
    const earlier = await db.authSession.create({ data: {
      userId: invited.id, sessionKeyHash: createHash("sha256").update(randomUUID()).digest("hex"), expiresAt: new Date(Date.now() + 60_000),
    } });

    providerConfirmed({ phone: who.phone, invitedWorkspaceId: workspace.id });
    const { answer } = await start(who);
    expect(await completeTrialSignupVerificationAction({ enrollmentId: answer.enrollmentId, emailCode: answer.emailCode }))
      .toMatchObject({ ok: true, workspaceId: workspace.id });

    const user = await account(invited.id);
    expect(verifyPassword(chosen, user.passwordHash)).toBe(true);
    expect(user).toMatchObject({ phone: who.phone, name: "New name", emailVerifiedAt: expect.any(Date), phoneVerifiedAt: expect.any(Date) });
    expect((await db.membership.findUniqueOrThrow({ where: { id: membership.id } })).status).toBe("ACTIVE");
    expect((await db.memberActivationToken.findUniqueOrThrow({ where: { id: token.id } })).revokedAt).not.toBeNull();
    expect((await db.authSession.findUniqueOrThrow({ where: { id: earlier.id } })).revokedAt).not.toBeNull();
  });

  it("keeps a different phone that the account already verified", async () => {
    const who = contact();
    const before = await existingUser({ email: who.email, phone: contact().phone, phoneVerifiedAt: new Date("2026-01-01") });
    const { answer } = await start(who);
    expect(await completeTrialSignupVerificationAction(answer)).toMatchObject({ ok: false });
    await expectUntouched(before);
  });

  it.each([
    { name: "an unverified phone", phone: true },
    { name: "no phone", phone: false },
  ])("keeps the sign-in details of an account in use that has $name and no password", async ({ phone }) => {
    const who = contact();
    const before = await existingUser({ email: who.email, phone: phone ? contact().phone : null, lastLoginAt: new Date("2026-01-01") });
    const { answer } = await start(who);
    expect(await completeTrialSignupVerificationAction(answer))
      .toMatchObject({ ok: false, error: expect.stringContaining("Please sign in") });
    await expectUntouched(before);
  });

  it("lets an account in use set its first password with the phone it already has", async () => {
    const who = contact();
    const user = await existingUser({ ...who, lastLoginAt: new Date("2026-01-01") });
    const { answer } = await start(who);
    expect(await completeTrialSignupVerificationAction(answer)).toMatchObject({ ok: true });
    expect(verifyPassword(chosen, (await account(user.id)).passwordHash)).toBe(true);
  });

  it("lets an invited account that never signed in replace an unverified phone", async () => {
    const who = contact();
    const invited = await existingUser({ email: who.email, phone: contact().phone });
    const { answer } = await start(who);
    expect(await completeTrialSignupVerificationAction(answer)).toMatchObject({ ok: true });
    expect(await account(invited.id)).toMatchObject({ phone: who.phone, phoneVerifiedAt: expect.any(Date) });
  });

  it("leaves codes of other flows and their attempts alone when signup starts", async () => {
    const who = contact();
    const code = (id: string, purpose: "LOGIN_PHONE" | "SIGNUP_PHONE" | "SIGNUP_EMAIL", target: string) => ({
      id, purpose, target, channel: purpose === "SIGNUP_EMAIL" ? "EMAIL" as const : "PHONE" as const,
      codeHash: tag, attempts: 4, expiresAt: new Date(Date.now() + 600_000),
    });
    const kept = [
      code(randomUUID(), "LOGIN_PHONE", who.phone),
      // Personal enrollment shares the purpose but never the bare phone.
      code(`ps_${randomUUID()}`, "SIGNUP_PHONE", `personal-enrollment-v1:${randomUUID()}`),
    ];
    const replaced = [code(randomUUID(), "SIGNUP_PHONE", who.phone), code(randomUUID(), "SIGNUP_EMAIL", who.email)];
    await db.authVerificationCode.createMany({ data: [...kept, ...replaced] });

    const { answer } = await start(who);

    const rows = await db.authVerificationCode.findMany({ where: { codeHash: tag }, orderBy: { id: "asc" } });
    expect(rows.map(r => [r.id, r.attempts, r.consumedAt])).toEqual(kept.map(k => [k.id, 4, null]).sort());
    const issued = await db.authVerificationCode.findMany({ where: { enrollmentId: answer.enrollmentId } });
    expect(issued.map(r => [r.purpose, r.attempts]).sort()).toEqual([["SIGNUP_EMAIL", 4], ["SIGNUP_PHONE", 4]]);
  });

  it("creates one account when the same signup is completed twice at once", async () => {
    const who = contact();
    providerConfirmed(who);
    const { answer } = await start(who);
    const results = await Promise.all([1, 2, 3, 4].map(() => completeTrialSignupVerificationAction(answer)));
    expect(results.filter(r => r.ok)).toHaveLength(1);
    expect(await db.membership.count({ where: { user: { email: who.email } } })).toBe(1);
  });

  it("lets signup start again after workspace creation failed", async () => {
    const who = contact();
    const failed = await start(who);
    creation.before = async () => { throw new Error("synthetic failure"); };
    await expect(completeTrialSignupVerificationAction(failed.answer)).rejects.toThrow("synthetic failure");
    creation.before = null;
    const { answer } = await start(who);
    expect(await completeTrialSignupVerificationAction(answer)).toMatchObject({ ok: true });
    expect(await passwordLoginAction({ identifier: who.email, password: chosen })).toMatchObject({ ok: true });
  });

  // The account as it was before signup wrote it; only the write time moves.
  const stored = async (id: string) => ({ ...await account(id), updatedAt: null });

  it.each([
    { name: "a new account", existing: false },
    { name: "an invited account", existing: true },
  ])("lets $name start again with another phone after workspace creation failed", async ({ existing }) => {
    const who = contact();
    const invited = existing
      ? await existingUser({ email: who.email, phone: contact().phone })
      : null;
    const failed = await start(who);
    creation.before = async () => { throw new Error("synthetic failure"); };
    await expect(completeTrialSignupVerificationAction(failed.answer)).rejects.toThrow("synthetic failure");
    creation.before = null;

    const left = await db.user.findUniqueOrThrow({ where: { email: who.email } });
    if (invited) expect(await stored(left.id)).toEqual({ ...invited, updatedAt: null });
    else expect(left).toMatchObject({
      title: null, phone: null, emailVerifiedAt: null, phoneVerifiedAt: null,
      passwordHash: null, passwordSetAt: null, lastLoginAt: null,
    });

    const again = { email: who.email, phone: contact().phone };
    const { answer } = await start(again);
    expect(await completeTrialSignupVerificationAction(answer)).toMatchObject({ ok: true });
    expect(await account(left.id)).toMatchObject({ phone: again.phone, phoneVerifiedAt: expect.any(Date) });
    expect(await passwordLoginAction({ identifier: again.phone, password: chosen })).toMatchObject({ ok: true });
    // The released phone is free for its owner.
    expect(await db.user.count({ where: { phone: who.phone } })).toBe(0);
  });

  it("puts back the dates of an account in use after workspace creation failed", async () => {
    const who = contact();
    const user = await existingUser({ ...who, phoneVerifiedAt: new Date("2026-01-01T01:02:03.456Z"), lastLoginAt: new Date("2026-02-01T17:08:09.123Z") });
    const { answer } = await start(who);
    creation.before = async () => { throw new Error("synthetic failure"); };
    await expect(completeTrialSignupVerificationAction(answer)).rejects.toThrow("synthetic failure");
    expect(await stored(user.id)).toEqual({ ...user, updatedAt: null });
  });

  it("keeps a phone another flow set before workspace creation failed", async () => {
    const who = contact();
    const invited = await existingUser({ email: who.email });
    const changed = contact().phone;
    const { answer } = await start(who);
    creation.before = async (id) => {
      await db.user.update({ where: { id }, data: { phone: changed, phoneVerifiedAt: null } });
      throw new Error("synthetic failure");
    };
    await expect(completeTrialSignupVerificationAction(answer)).rejects.toThrow("synthetic failure");
    expect(await stored(invited.id)).toEqual({ ...invited, phone: changed, updatedAt: null });
  });

  it("lets signup start again when the earlier phone was taken before workspace creation failed", async () => {
    const who = contact();
    const invited = await existingUser({ email: who.email, phone: contact().phone });
    const failed = await start(who);
    let other!: typeof invited;
    creation.before = async () => {
      other = await existingUser({ email: contact().email, phone: invited.phone, password: original });
      throw new Error("synthetic failure");
    };
    await expect(completeTrialSignupVerificationAction(failed.answer)).rejects.toThrow("synthetic failure");
    creation.before = null;
    expect(await stored(invited.id)).toEqual({ ...invited, phone: null, phoneVerifiedAt: null, updatedAt: null });

    const { answer } = await start(who);
    expect(await completeTrialSignupVerificationAction(answer)).toMatchObject({ ok: true });
    expect(await account(invited.id)).toMatchObject({ phone: who.phone, phoneVerifiedAt: expect.any(Date) });
    expect(await passwordLoginAction({ identifier: who.email, password: chosen })).toMatchObject({ ok: true });
    expect(await account(other.id)).toEqual(other);
  });

  it("keeps a phone another flow set while the earlier phone turned out to be taken", async () => {
    const who = contact();
    const invited = await existingUser({ email: who.email, phone: contact().phone });
    const changed = contact().phone;
    const { answer } = await start(who);
    const transaction = db.$transaction.bind(db) as (...args: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(db, "$transaction");
    creation.before = async (id) => {
      await existingUser({ email: contact().email, phone: invited.phone });
      spy.mockImplementationOnce((async (...args: unknown[]) => {
        try {
          return await transaction(...args);
        } finally {
          await db.user.update({ where: { id }, data: { phone: changed } });
        }
      }) as never);
      throw new Error("synthetic failure");
    };
    try {
      await expect(completeTrialSignupVerificationAction(answer)).rejects.toThrow("synthetic failure");
    } finally {
      spy.mockRestore();
    }
    expect(await stored(invited.id)).toEqual({ ...invited, phone: changed, phoneVerifiedAt: null, updatedAt: null });
  });

  it.each([
    { name: "another unique key", code: "P2002", target: "User_email_key" },
    { name: "a write conflict", code: "P2034", target: "User_phone_key" },
  ])("reports the account and the error code when it cannot be put back because of $name", async ({ code, target }) => {
    const who = contact();
    const { answer } = await start(who);
    let saved!: Awaited<ReturnType<typeof account>>;
    const transaction = vi.spyOn(db, "$transaction");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    let attempts = 0;
    creation.before = async (id) => {
      saved = await account(id);
      transaction.mockClear();
      transaction.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError(
        `synthetic ${who.email} ${who.phone}`, { code, clientVersion: "synthetic", meta: { target } },
      ));
      throw new Error("synthetic failure");
    };
    let lines: unknown[][] = [];
    try {
      await expect(completeTrialSignupVerificationAction(answer)).rejects.toThrow("synthetic failure");
      attempts = transaction.mock.calls.length;
      lines = log.mock.calls;
    } finally {
      transaction.mockRestore();
      log.mockRestore();
    }
    expect(lines).toEqual([[expect.stringContaining("could not reopen signup"), { userId: saved.id, code }]]);
    expect(attempts).toBe(1);
    expect(await account(saved.id)).toEqual(saved);
  });

  it("changes nothing back once the account has a workspace", async () => {
    const who = contact();
    const { answer } = await start(who);
    let saved!: Awaited<ReturnType<typeof account>>;
    creation.before = async (id) => {
      saved = await account(id);
      await invitedTo(id);
      throw new Error("synthetic failure");
    };
    await expect(completeTrialSignupVerificationAction(answer)).rejects.toThrow("synthetic failure");
    expect(await account(saved.id)).toEqual(saved);
  });

  it("keeps a password another flow set before workspace creation failed", async () => {
    const who = contact();
    const passwordHash = hashPassword(original);
    const { answer } = await start(who);
    creation.before = async (id) => {
      await db.user.update({ where: { id }, data: { passwordHash } });
      throw new Error("synthetic failure");
    };
    await expect(completeTrialSignupVerificationAction(answer)).rejects.toThrow("synthetic failure");
    expect(await db.user.findUniqueOrThrow({ where: { email: who.email } }))
      .toMatchObject({ passwordHash, phone: who.phone, phoneVerifiedAt: expect.any(Date), lastLoginAt: expect.any(Date) });
  });

  // Hold the account row while another flow changes it, and let the action
  // under test run up to that lock before committing. Returns the committed row.
  async function whileAccountChanges<T>(userId: string, data: Prisma.UserUpdateInput, action: () => Promise<T>) {
    let pending!: Promise<T>;
    const committed = await db.$transaction(async tx => {
      const changed = await tx.user.update({ where: { id: userId }, data });
      pending = action();
      await vi.waitFor(async () => {
        // An account sees its own sessions without the PROCESS privilege. A
        // User statement still running for a second is waiting for this row.
        const [waits] = await tx.$queryRaw<{ n: bigint }[]>`
          SELECT COUNT(*) n FROM information_schema.PROCESSLIST
          WHERE ID <> CONNECTION_ID() AND DB = DATABASE() AND COMMAND <> 'Sleep' AND TIME >= 1
            AND (INFO LIKE '%User% FOR UPDATE' OR INFO LIKE 'UPDATE %User%')`;
        expect(Number(waits.n)).toBeGreaterThan(0);
      }, { timeout: 6000, interval: 100 });
      return changed;
    }, { timeout: 15_000 });
    return { result: await pending, committed };
  }
  const firstPassword = () => ({ passwordHash: hashPassword(original), passwordSetAt: new Date() });

  it("keeps a first password committed while signup was completing", async () => {
    const who = contact();
    const invited = await existingUser({ email: who.email });
    const { answer } = await start(who);
    const { result, committed } = await whileAccountChanges(invited.id, firstPassword(), () => completeTrialSignupVerificationAction(answer));
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("Please sign in") });
    expect(await account(invited.id)).toEqual(committed);
  });

  it("keeps the phone of an account that was first used while signup was completing", async () => {
    const who = contact();
    const invited = await existingUser({ email: who.email });
    const { answer } = await start(who);
    const { result, committed } = await whileAccountChanges(invited.id, { phone: contact().phone, lastLoginAt: new Date() },
      () => completeTrialSignupVerificationAction(answer));
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("Please sign in") });
    expect(await account(invited.id)).toEqual(committed);
  });

  // Signed in without a password, on the first-login page.
  async function openCompletion(input: Parameters<typeof existingUser>[0]) {
    const user = await existingUser(input);
    const { workspace, membership } = await invitedTo(user.id);
    await db.membership.update({ where: { id: membership.id }, data: { status: "ACTIVE" } });
    await createSession({ userId: user.id, email: user.email, workspaceId: workspace.id, providerType: "DINGTALK_OAUTH" });
    jar.set("helm-first-login-identity-setup", "1");
    return user;
  }
  const completion = (phone?: string) => completeFirstLoginIdentityCompletionAction({
    ...(phone ? { phone } : {}), password: chosen, confirmPassword: chosen, locale: "en-US",
  });

  it("writes only what first-login completion had to fill in", async () => {
    const who = contact();
    const user = await openCompletion({ email: who.email });
    expect(await completion(who.phone)).toMatchObject({ ok: true });
    expect(await account(user.id)).toEqual({
      ...user, phone: who.phone, passwordHash: expect.any(String), passwordSetAt: expect.any(Date), updatedAt: expect.any(Date),
    });
  });

  it.each([
    { name: "a password", missingPhone: true, change: () => firstPassword() },
    { name: "a password time", missingPhone: true, change: () => ({ passwordSetAt: new Date() }) },
    { name: "the missing phone", missingPhone: true, change: () => ({ phone: contact().phone }) },
    { name: "a new phone", missingPhone: false, change: () => ({ phone: contact().phone, phoneVerifiedAt: null }) },
    { name: "a new email", missingPhone: false, change: () => ({ email: contact().email, emailVerifiedAt: null }) },
  ])("keeps $name committed while identity completion was open", async ({ missingPhone, change }) => {
    const who = contact();
    const user = await openCompletion({ email: who.email, phone: missingPhone ? null : who.phone });
    const { result, committed } = await whileAccountChanges(user.id, change(), () => completion(missingPhone ? who.phone : undefined));
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("sign in again") });
    expect(await account(user.id)).toEqual(committed);
  });

  // A production deployment: verification codes never reach the page.
  function closeCodePreview() {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("CONNECTOR_TOKEN_SECRET", createHash("sha256").update(tag).digest("hex"));
    for (const name of ["HELM_ALLOW_VERIFICATION_CODE_PREVIEW", "HELM_FORCE_VERIFICATION_CODE_PREVIEW", "PLAYWRIGHT_BASE_URL"]) {
      vi.stubEnv(name, "");
    }
  }
  const enrollmentOf = (email: string) => db.authEnrollment.findUnique({ where: { email }, include: { codes: true } });
  const nextWorkspaceFails = () => { creation.before = async () => { throw new Error("synthetic failure"); }; };

  describe("when the provider confirmed only the email and codes have no preview", () => {
    beforeEach(closeCodePreview);

    it("finishes a new account without a code and without the phone", async () => {
      const who = contact();
      const logged = [vi.spyOn(console, "error"), vi.spyOn(console, "warn"), vi.spyOn(console, "log")];
      providerConfirmed({ email: who.email });
      const { result, answer } = await start(who);
      expect(result).toMatchObject({ requiresVerificationCodes: false, requiresEmailCode: false, requiresPhoneCode: false, savesPhone: false });
      const pending = await enrollmentOf(who.email);
      expect(pending).toMatchObject({ emailVerifiedAt: expect.any(Date), phoneVerifiedAt: null, codes: [] });
      expect(pending!.phone).not.toContain(who.phone.slice(1));

      const done = await completeTrialSignupVerificationAction({ enrollmentId: answer.enrollmentId });
      expect(done).toMatchObject({ ok: true, redirectTo: "/setup?onboarding=trial" });
      const user = await db.user.findUniqueOrThrow({ where: { email: who.email }, include: { memberships: true, authSessions: true } });
      expect(user).toMatchObject({ phone: null, phoneVerifiedAt: null, emailVerifiedAt: expect.any(Date), memberships: [{ role: "OWNER", status: "ACTIVE" }] });

      // Neither the typed phone nor the stand-in stored for it goes any further.
      const workspaceId = user.memberships[0].workspaceId;
      const kept = JSON.stringify([
        done, result.verificationPreview?.phoneCode, user, [...jar.values()], logged.flatMap(spy => spy.mock.calls),
        await db.workspace.findUnique({ where: { id: workspaceId } }),
        await db.auditLog.findMany({ where: { workspaceId } }), await db.eventLog.findMany({ where: { workspaceId } }),
      ]);
      logged.forEach(spy => spy.mockRestore());
      expect(kept).toContain(who.email);
      expect(kept).not.toContain(pending!.phone);
      expect(kept).not.toContain(who.phone);

      // Nothing asks for the phone later: the next sign-in goes straight in.
      expect(jar.has("helm-first-login-identity-setup")).toBe(false);
      jar.clear();
      const next = await passwordLoginAction({ identifier: who.email, password: chosen });
      expect(next).toMatchObject({ ok: true, redirectTo: expect.not.stringContaining("identity-completion") });
      expect(jar.has("helm-first-login-identity-setup")).toBe(false);
    });

    it("is not held up by the wrong-code count of the person who owns the typed phone", async () => {
      const [who, owner] = [contact(), contact()];
      const capped = await db.authVerificationCode.create({ data: {
        purpose: "SIGNUP_PHONE", channel: "PHONE", target: owner.phone, codeHash: tag, attempts: 5, expiresAt: new Date(Date.now() + 600_000),
      } });
      providerConfirmed({ email: who.email });
      expect(await begin({ email: who.email, phone: owner.phone })).toMatchObject({ ok: true });
      expect(await db.authVerificationCode.findUnique({ where: { id: capped.id } })).toEqual(capped);
    });

    it.each([
      { name: "never verified", phoneVerifiedAt: null, lastLoginAt: undefined },
      { name: "verified and in use", phoneVerifiedAt: new Date("2026-01-01"), lastLoginAt: new Date("2026-02-01") },
    ])("keeps the phone an invited account already has: $name", async ({ phoneVerifiedAt, lastLoginAt }) => {
      const who = contact();
      const invited = await existingUser({ email: who.email, phone: contact().phone, phoneVerifiedAt, lastLoginAt });
      const { workspace, membership } = await invitedTo(invited.id);
      providerConfirmed({ email: who.email, invitedWorkspaceId: workspace.id });
      const { answer } = await start(who);
      expect(await completeTrialSignupVerificationAction({ enrollmentId: answer.enrollmentId })).toMatchObject({ ok: true, workspaceId: workspace.id });
      const user = await account(invited.id);
      expect(user).toMatchObject({ phone: invited.phone, phoneVerifiedAt: invited.phoneVerifiedAt, name: "New name", emailVerifiedAt: expect.any(Date) });
      expect(verifyPassword(chosen, user.passwordHash)).toBe(true);
      expect((await db.membership.findUniqueOrThrow({ where: { id: membership.id } })).status).toBe("ACTIVE");
    });

    it("answers the same and changes nothing for the owner when the typed phone belongs to somebody else", async () => {
      const [who, free, owner] = [contact(), contact(), contact()];
      const other = await existingUser({ ...owner, password: original, phoneVerifiedAt: new Date("2026-01-01") });
      const run = async (input: typeof who) => {
        jar.clear();
        providerConfirmed({ email: input.email });
        const { result, answer } = await start(input);
        const done = await completeTrialSignupVerificationAction({ enrollmentId: answer.enrollmentId });
        return [{ ...result, enrollmentId: null, verificationPreview: null }, { ...done, workspaceId: null }];
      };
      const taken = await run({ email: who.email, phone: owner.phone });
      expect(taken).toEqual(await run(free));
      expect(taken[1]).toMatchObject({ ok: true });
      await expectUntouched(other);
      expect(await db.user.findUniqueOrThrow({ where: { email: who.email } })).toMatchObject({ phone: null });
    });

    it("leaves the signup and the codes of the person who owns the typed phone alone", async () => {
      const [owner, who] = [contact(), contact()];
      vi.unstubAllEnvs();
      vi.stubEnv("HELM_ORGANIZATION_CREATION_MODE", "self-service");
      vi.stubEnv("HELM_DEPLOYMENT_SELF_SERVE_SIGNUP", "true");
      const theirs = await start(owner);
      const before = await enrollmentOf(owner.email);
      expect(before!.codes).toHaveLength(2);

      closeCodePreview();
      providerConfirmed({ email: who.email });
      const mine = await start({ email: who.email, phone: owner.phone });
      expect(await enrollmentOf(owner.email)).toEqual(before);
      expect(await completeTrialSignupVerificationAction({ enrollmentId: mine.answer.enrollmentId })).toMatchObject({ ok: true });

      jar.clear();
      expect(await completeTrialSignupVerificationAction(theirs.answer)).toMatchObject({ ok: true });
      expect(await db.user.findUniqueOrThrow({ where: { email: owner.email } })).toMatchObject({ phone: owner.phone });
    });

    it("does not use the typed phone to find an invitation", async () => {
      const [who, owner] = [contact(), contact()];
      const other = await existingUser(owner);
      const { workspace, membership } = await invitedTo(other.id);
      const typed = { email: who.email, phone: owner.phone };
      providerConfirmed({ email: who.email, invitedWorkspaceId: workspace.id });

      vi.stubEnv("HELM_DEPLOYMENT_SELF_SERVE_SIGNUP", "false");
      expect(await begin(typed)).toMatchObject({ ok: false, error: expect.stringContaining("invited members only") });
      expect(await enrollmentOf(who.email)).toBeNull();

      vi.stubEnv("HELM_DEPLOYMENT_SELF_SERVE_SIGNUP", "true");
      const { answer } = await start(typed);
      vi.stubEnv("HELM_DEPLOYMENT_SELF_SERVE_SIGNUP", "false");
      expect(await completeTrialSignupVerificationAction({ enrollmentId: answer.enrollmentId }))
        .toMatchObject({ ok: false, error: expect.stringContaining("no longer valid") });
      expect(await db.user.count({ where: { email: who.email } })).toBe(0);

      vi.stubEnv("HELM_DEPLOYMENT_SELF_SERVE_SIGNUP", "true");
      const done = await completeTrialSignupVerificationAction({ enrollmentId: answer.enrollmentId });
      expect(done).toMatchObject({ ok: true, redirectTo: "/setup?onboarding=trial" });
      expect(done.workspaceId).not.toBe(workspace.id);
      expect(await db.membership.findMany({ where: { workspaceId: workspace.id } })).toEqual([membership]);
    });

    it.each([
      { name: "a new account", existing: false },
      { name: "an invited account with a phone", existing: true },
    ])("puts back $name after workspace creation failed and lets signup start again", async ({ existing }) => {
      const who = contact();
      const invited = existing
        ? await existingUser({ email: who.email, phone: contact().phone, phoneVerifiedAt: new Date("2026-01-01") })
        : null;
      providerConfirmed({ email: who.email });
      const failed = await start(who);
      nextWorkspaceFails();
      await expect(completeTrialSignupVerificationAction({ enrollmentId: failed.answer.enrollmentId })).rejects.toThrow("synthetic failure");
      creation.before = null;
      const left = await db.user.findUniqueOrThrow({ where: { email: who.email } });
      if (invited) expect(await stored(left.id)).toEqual({ ...invited, updatedAt: null });
      else expect(left).toMatchObject({ phone: null, phoneVerifiedAt: null, emailVerifiedAt: null, passwordHash: null, lastLoginAt: null });

      const { answer } = await start(who);
      expect(await completeTrialSignupVerificationAction({ enrollmentId: answer.enrollmentId })).toMatchObject({ ok: true });
      expect(await account(left.id)).toMatchObject({ phone: invited?.phone ?? null, phoneVerifiedAt: invited?.phoneVerifiedAt ?? null });
    });

    it("keeps a phone another flow set before workspace creation failed", async () => {
      const who = contact();
      const changed = { phone: contact().phone, phoneVerifiedAt: new Date("2026-03-01") };
      providerConfirmed({ email: who.email });
      const { answer } = await start(who);
      creation.before = async (id) => {
        await db.user.update({ where: { id }, data: changed });
        throw new Error("synthetic failure");
      };
      await expect(completeTrialSignupVerificationAction({ enrollmentId: answer.enrollmentId })).rejects.toThrow("synthetic failure");
      expect(await db.user.findUniqueOrThrow({ where: { email: who.email } })).toMatchObject({ ...changed, passwordHash: null });
    });
  });

  type Confirmed = "email" | "phone" | "both" | "neither";
  it.each<{ from: Confirmed; to: Confirmed }>([
    { from: "email", to: "both" }, { from: "email", to: "phone" }, { from: "email", to: "neither" },
    { from: "both", to: "email" }, { from: "phone", to: "email" }, { from: "phone", to: "both" },
    { from: "neither", to: "email" }, { from: "neither", to: "phone" }, { from: "neither", to: "both" },
  ])("asks to start again when the provider confirmed $from at the start and $to at the end", async ({ from, to }) => {
    const who = contact();
    const before = await existingUser({ email: who.email, phone: contact().phone });
    const signIn = (confirmed: Confirmed) => {
      jar.clear();
      if (confirmed !== "neither") providerConfirmed({
        ...(confirmed === "phone" ? {} : { email: who.email }), ...(confirmed === "email" ? {} : { phone: who.phone }),
      });
    };
    signIn(from);
    const { answer } = await start(who);
    signIn(to);
    expect(await completeTrialSignupVerificationAction(answer)).toMatchObject({ ok: false, error: expect.stringContaining("start again") });
    await expectUntouched(before);
    // Nothing was spent: the same person can finish with the sign-in they started with.
    signIn(from);
    expect(await completeTrialSignupVerificationAction(answer)).toMatchObject({ ok: true });
  });

  describe("when the email code cannot be delivered and has no preview", () => {
    beforeEach(closeCodePreview);
    const rejected = async () => { throw new Error("synthetic delivery failure"); };

    it.each([
      { confirmed: "only the phone", phone: true, reason: "mail is not configured", send: null },
      { confirmed: "only the phone", phone: true, reason: "sending fails", send: rejected },
      { confirmed: "nothing", phone: false, reason: "mail is not configured", send: null },
      { confirmed: "nothing", phone: false, reason: "sending fails", send: rejected },
    ])("says so and leaves no signup behind: the provider confirmed $confirmed, $reason", async ({ phone, send }) => {
      const who = contact();
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      if (phone) providerConfirmed({ phone: who.phone });
      mail.send = send;
      const failed = await begin(who);
      log.mockRestore();
      expect(failed).toEqual({ ok: false, error: expect.stringContaining("could not be sent") });
      expect(await enrollmentOf(who.email)).toBeNull();
      expect(await db.authEnrollment.count({ where: { phone: who.phone } })).toBe(0);

      const sent: string[] = [];
      mail.send = async ({ to, text }) => { sent.push(to, /\d{6}/.exec(text)![0]); return { sent: true }; };
      const { result, answer } = await start(who);
      expect(result).toMatchObject({ requiresEmailCode: true, requiresPhoneCode: !phone, verificationPreview: { emailCode: null, phoneCode: null } });
      expect(sent[0]).toBe(who.email);
      if (phone) {
        expect(await completeTrialSignupVerificationAction({ enrollmentId: answer.enrollmentId, emailCode: sent[1] })).toMatchObject({ ok: true });
        expect(await db.user.findUniqueOrThrow({ where: { email: who.email } })).toMatchObject({ phone: who.phone, phoneVerifiedAt: expect.any(Date) });
      }
    });

    it("keeps counting wrong codes across a failed delivery", async () => {
      const who = contact();
      mail.send = async () => ({ sent: true });
      await start(who);
      await db.authVerificationCode.updateMany({ where: { target: { in: [who.email, who.phone] } }, data: { attempts: 4 } });
      mail.send = null;
      expect(await begin(who)).toMatchObject({ ok: false });
      mail.send = async () => ({ sent: true });
      const { answer } = await start(who);
      const issued = await db.authVerificationCode.findMany({ where: { enrollmentId: answer.enrollmentId } });
      expect(issued.map(r => [r.purpose, r.attempts]).sort()).toEqual([["SIGNUP_EMAIL", 4], ["SIGNUP_PHONE", 4]]);
    });
  });
});
