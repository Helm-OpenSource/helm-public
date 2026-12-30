import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { AuthCodeChannel, AuthCodePurpose, MembershipStatus, WorkspaceRole } from "@prisma/client";
import { hashPassword, hashVerificationCode } from "@/lib/auth/formal-auth";
import { writePublicOauthSignupPrefillCookie } from "@/lib/auth/public-oauth";
import { sendSystemMailIfConfigured } from "@/lib/notifications/system-mail";
import { __resetPackRegistryForTest, registerPackContributions } from "@/lib/extensions/registry-contract";

const mocks = vi.hoisted(() => {
  const cookieStore = {
    get: vi.fn((_name?: string): { value: string } | undefined => ({ value: "en-US" })),
    set: vi.fn(),
    delete: vi.fn(),
  };
  const authVerificationCode = {
    create: vi.fn(),
    deleteMany: vi.fn(),
    findFirst: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  };
  const authEnrollment = {
    delete: vi.fn(),
    deleteMany: vi.fn(),
    create: vi.fn(),
    findUnique: vi.fn(),
  };
  const user = {
    create: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
  };
  const workspace = {
    findUnique: vi.fn(),
  };
  const membership = {
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    upsert: vi.fn(),
  };
  return {
    cookieStore,
    db: {
      authEnrollment,
      authVerificationCode,
      user,
      workspace,
      membership,
      memberActivationToken: { updateMany: vi.fn() },
      authSession: { updateMany: vi.fn() },
      $queryRaw: vi.fn(),
      $transaction: vi.fn(),
      // One-time code claims are single atomic statements rather than
      // conditional updateMany calls, because Prisma drops the predicate from
      // the write on MySQL. The mock below emulates the statements' semantics.
      $executeRaw: vi.fn(),
    },
    trialOnboarding: {
      createSelfServeTrialOrganization: vi.fn(),
    },
    session: {
      activateMembershipIfInvited: vi.fn(),
      clearSession: vi.fn(),
      createSession: vi.fn(),
      requireCurrentUser: vi.fn(),
      setActiveWorkspace: vi.fn(),
      userHasPassword: vi.fn(async () => true),
      resolvePreferredMembership: vi.fn((memberships: unknown[]) => memberships[0] ?? null),
    },
    analytics: {
      logEvent: vi.fn(),
    },
    loginActivity: {
      recordUserLastLogin: vi.fn(),
    },
    workspaceOps: {
      normalizeWorkspaceUiConfig: vi.fn((): { demoMode: string | null } => ({
        demoMode: null,
      })),
    },
  };
});

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => mocks.cookieStore),
}));

vi.mock("@/lib/db", () => ({
  db: mocks.db,
}));

vi.mock("@/lib/auth/session", () => ({
  ACTIVE_WORKSPACE_COOKIE: "helm-active-workspace",
  activateMembershipIfInvited: mocks.session.activateMembershipIfInvited,
  clearSession: mocks.session.clearSession,
  createSession: mocks.session.createSession,
  requireCurrentUser: mocks.session.requireCurrentUser,
  setActiveWorkspace: mocks.session.setActiveWorkspace,
  userHasPassword: mocks.session.userHasPassword,
  resolvePreferredMembership: mocks.session.resolvePreferredMembership,
}));

vi.mock("@/lib/auth/trial-onboarding", () => ({
  createSelfServeTrialOrganization: mocks.trialOnboarding.createSelfServeTrialOrganization,
}));

vi.mock("@/lib/analytics", () => ({
  logEvent: mocks.analytics.logEvent,
}));

vi.mock("@/lib/auth/login-activity", () => ({
  recordUserLastLogin: mocks.loginActivity.recordUserLastLogin,
}));

vi.mock("@/lib/notifications/system-mail", () => ({
  getSystemMailSenderEmail: () => "system@example.com",
  sendSystemMailIfConfigured: vi.fn(),
  SYSTEM_MAIL_PURPOSES: {
    AUTH_CODE: "auth_code",
  },
}));

vi.mock("@/lib/demo/demo-modes", () => ({
  getDemoModeProfiles: () => [
    {
      accountEmail: "founder@demo.com",
    },
  ],
}));

vi.mock("@/lib/workspace-ops", () => ({
  normalizeWorkspaceUiConfig: mocks.workspaceOps.normalizeWorkspaceUiConfig,
}));

import {
  completeFirstLoginIdentityCompletionAction,
  completeTrialSignupVerificationAction,
  loginAction,
  passwordLoginAction,
  requestPhoneLoginCodeAction,
  selectLoginWorkspaceAction,
  startTrialSignupAction,
  loginWithPhoneCodeAction,
} from "@/features/auth/actions";

type AuthCodeRecord = {
  id: string;
  purpose: AuthCodePurpose;
  channel: AuthCodeChannel;
  target: string;
  codeHash: string;
  expiresAt: Date;
  attempts: number;
  consumedAt: Date | null;
  enrollmentId?: string | null;
  userId?: string | null;
};

const now = new Date("2026-05-03T08:00:00.000Z");

function makeCodeRecord(input: {
  id: string;
  purpose: AuthCodePurpose;
  channel?: AuthCodeChannel;
  target: string;
  code: string;
  attempts?: number;
  enrollmentId?: string | null;
  userId?: string | null;
}): AuthCodeRecord {
  return {
    id: input.id,
    purpose: input.purpose,
    channel: input.channel ?? AuthCodeChannel.PHONE,
    target: input.target,
    codeHash: hashVerificationCode({
      purpose: input.purpose,
      target: input.target,
      code: input.code,
    }),
    expiresAt: new Date(now.getTime() + 10 * 60 * 1000),
    attempts: input.attempts ?? 0,
    consumedAt: null,
    enrollmentId: input.enrollmentId ?? null,
    userId: input.userId ?? null,
  };
}

function createActiveUser() {
  return {
    id: "user-1",
    email: "owner@example.com",
    phone: "+8613800000000",
    memberships: [
      {
        workspaceId: "workspace-1",
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.ACTIVE,
        workspace: {
          id: "workspace-1",
          name: "Acme",
          profileType: "startup",
        },
      },
    ],
  };
}

function createMultiOrgUser() {
  return {
    id: "user-1",
    email: "owner@example.com",
    phone: "+8613800000000",
    memberships: [
      {
        workspaceId: "workspace-1",
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.ACTIVE,
        workspace: {
          id: "workspace-1",
          name: "Acme",
          profileType: "startup",
        },
      },
      {
        workspaceId: "workspace-2",
        role: WorkspaceRole.ADMIN,
        status: MembershipStatus.ACTIVE,
        workspace: {
          id: "workspace-2",
          name: "Beacon",
          profileType: "sales",
        },
      },
    ],
  };
}

function createEnrollment() {
  return {
    id: "enrollment-1",
    name: "Owner",
    email: "owner@example.com",
    phone: "+8613800000000",
    organizationName: "Acme",
    locale: "en-US",
    passwordHash: "scrypt:hash",
    emailVerifiedAt: null as Date | null,
    phoneVerifiedAt: null as Date | null,
    expiresAt: new Date(now.getTime() + 30 * 60 * 1000),
  };
}

/** What the start step stores when the provider confirmed both contacts. */
const confirmedByProvider = { emailVerifiedAt: now, phoneVerifiedAt: now };

function createSignupInput() {
  return {
    name: "Owner",
    email: "owner@example.com",
    phone: "13800000000",
    organizationName: "Acme",
    password: "Password123",
    confirmPassword: "Password123",
    locale: "en-US" as const,
  };
}

/**
 * Issue a prefill cookie the way the OAuth callback does — through the real
 * writer, so the tests below exercise a genuinely signed value. Hand-rolling
 * the JSON here would be forging it, which is what the attack tests do on
 * purpose and what the legitimate-flow tests must NOT do: a fixture that can
 * mint its own credentials cannot tell a working signature from an absent one.
 */
function issuePrefillCookie(input: {
  email?: string | null;
  phone?: string | null;
  name?: string | null;
  organizationName?: string | null;
  invitedWorkspaceId?: string | null;
  title?: string | null;
}): string {
  let issued = "";
  writePublicOauthSignupPrefillCookie(
    { set: (_name: string, value: string) => { issued = value; } },
    { provider: "dingtalk", ...input },
    now,
  );
  return issued;
}

function installAuthCodeStore(records: AuthCodeRecord[]) {
  mocks.db.authVerificationCode.findFirst.mockImplementation(async ({ where }) => {
    return (
      records.find((record) => {
        if (where.expiresAt?.gt && record.expiresAt.getTime() <= where.expiresAt.gt.getTime()) {
          return false;
        }
        if (where.attempts?.gte && record.attempts < where.attempts.gte) {
          return false;
        }
        return (
          record.purpose === where.purpose &&
          record.target === where.target &&
          record.consumedAt === null &&
          (where.enrollmentId === undefined || record.enrollmentId === where.enrollmentId) &&
          (where.userId === undefined || record.userId === where.userId)
        );
      }) ?? null
    );
  });

  mocks.db.authVerificationCode.deleteMany.mockImplementation(async ({ where }) => {
    let deleted = 0;
    for (const record of records) {
      const targetMatches =
        where.target === undefined
          ? true
          : Array.isArray(where.target?.in)
            ? where.target.in.includes(record.target)
            : record.target === where.target;
      if (
        (!where.purpose || (where.purpose.in ?? [where.purpose]).includes(record.purpose)) &&
        targetMatches &&
        (where.attempts?.lte === undefined || record.attempts <= where.attempts.lte) &&
        (where.consumedAt === undefined || record.consumedAt === where.consumedAt)
      ) {
        record.consumedAt = now;
        deleted += 1;
      }
    }
    return { count: deleted };
  });

  mocks.db.authVerificationCode.create.mockImplementation(async ({ data }) => {
    const record: AuthCodeRecord = {
      id: `created-${records.length + 1}`,
      purpose: data.purpose,
      channel: data.channel,
      target: data.target,
      codeHash: data.codeHash,
      expiresAt: data.expiresAt,
      attempts: data.attempts ?? 0,
      consumedAt: null,
      enrollmentId: data.enrollmentId ?? null,
      userId: data.userId ?? null,
    };
    records.push(record);
    return record;
  });

  mocks.db.authVerificationCode.updateMany.mockImplementation(async ({ where, data }) => {
    const record = records.find((candidate) => candidate.id === where.id);
    if (!record || record.consumedAt !== null) {
      return { count: 0 };
    }
    if (where.attempts && record.attempts >= where.attempts.lt) {
      return { count: 0 };
    }
    if (data.attempts?.increment) {
      record.attempts += data.attempts.increment;
    }
    if (data.consumedAt !== undefined) {
      record.consumedAt = data.consumedAt;
    }
    return { count: 1 };
  });

  // Emulates the two atomic claim statements in `verifyAuthCode`. Both carry
  // the pre-state in the UPDATE's own WHERE, so a row that is already consumed
  // — or already at the attempt ceiling — yields zero affected rows rather
  // than a successful claim. Anything else throws: a silent 0 would let an
  // implementation change pass as "no rows matched" instead of failing.
  mocks.db.$executeRaw.mockImplementation(
    async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join("?");
      const record = records.find((candidate) => candidate.id === values[0]);
      if (!record || record.consumedAt !== null) {
        return 0;
      }
      // The statements decide expiry in the database at write time, so the
      // mock must too: an expired row affects zero rows however the caller
      // read it a moment earlier.
      if (
        sql.includes("`expiresAt` > UTC_TIMESTAMP(3)") &&
        record.expiresAt.getTime() <= Date.now()
      ) {
        return 0;
      }
      if (sql.includes("`attempts` = `attempts` + 1")) {
        const ceiling = values[1] as number;
        if (record.attempts >= ceiling) {
          return 0;
        }
        record.attempts += 1;
        return 1;
      }
      if (sql.includes("`consumedAt` = UTC_TIMESTAMP(3)")) {
        record.consumedAt = new Date();
        return 1;
      }
      throw new Error(`unexpected raw auth code statement: ${sql}`);
    },
  );

  mocks.db.authVerificationCode.update.mockImplementation(async ({ where, data }) => {
    const record = records.find((candidate) => candidate.id === where.id);
    if (!record) {
      throw new Error(`unknown auth code ${where.id}`);
    }
    if (data.consumedAt !== undefined) {
      record.consumedAt = data.consumedAt;
    }
    if (data.attempts?.increment) {
      record.attempts += data.attempts.increment;
    }
    return record;
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  vi.clearAllMocks();
  // Callback transactions run on the same mocked delegates; the locked account
  // lookup finds no row unless a test says otherwise.
  mocks.db.$transaction.mockImplementation(async (work: (tx: typeof mocks.db) => unknown) => work(mocks.db));
  mocks.db.$queryRaw.mockResolvedValue([]);
  mocks.cookieStore.get.mockReturnValue({ value: "en-US" });
  mocks.session.requireCurrentUser.mockResolvedValue({ id: "user-1" });
  mocks.session.resolvePreferredMembership.mockImplementation(
    (memberships: unknown[]) => memberships[0] ?? null,
  );
  mocks.workspaceOps.normalizeWorkspaceUiConfig.mockReturnValue({ demoMode: null });
  mocks.session.activateMembershipIfInvited.mockResolvedValue({ status: MembershipStatus.ACTIVE });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("auth verification code attempt cap", () => {
  it("localizes trial signup password confirmation errors from the submitted locale", async () => {
    const result = await startTrialSignupAction({
      ...createSignupInput(),
      confirmPassword: "Password456",
      locale: "zh-CN",
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe("两次输入的密码必须一致");
    expect(mocks.db.authEnrollment.create).not.toHaveBeenCalled();
  });

  it("blocks login when the active phone code already reached the attempt cap", async () => {
    const record = makeCodeRecord({
      id: "login-code-1",
      purpose: AuthCodePurpose.LOGIN_PHONE,
      target: "+8613800000000",
      code: "123456",
      attempts: 5,
      userId: "user-1",
    });
    installAuthCodeStore([record]);
    mocks.db.user.findFirst.mockResolvedValue(createActiveUser());

    const result = await loginWithPhoneCodeAction({
      phone: "13800000000",
      code: "123456",
      locale: "en-US",
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("Request a new code");
    expect(mocks.db.authVerificationCode.updateMany).not.toHaveBeenCalled();
    expect(mocks.db.authVerificationCode.update).not.toHaveBeenCalled();
    expect(mocks.session.createSession).not.toHaveBeenCalled();
    expect(record.consumedAt).toBeNull();
    expect(record.attempts).toBe(5);
  });

  it("reserves the final invalid login attempt and asks for a new code", async () => {
    const record = makeCodeRecord({
      id: "login-code-2",
      purpose: AuthCodePurpose.LOGIN_PHONE,
      target: "+8613800000000",
      code: "123456",
      attempts: 4,
      userId: "user-1",
    });
    installAuthCodeStore([record]);
    mocks.db.user.findFirst.mockResolvedValue(createActiveUser());

    const result = await loginWithPhoneCodeAction({
      phone: "13800000000",
      code: "999999",
      locale: "en-US",
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("Request a new code");
    // The attempt reservation must carry BOTH pre-state conditions in the
    // statement that performs the write, not merely in a preceding read.
    const reservation = mocks.db.$executeRaw.mock.calls.find(
      ([strings]: [TemplateStringsArray]) =>
        strings.join("?").includes("`attempts` = `attempts` + 1"),
    );
    expect(reservation).toBeDefined();
    const [reservationSql, ...reservationValues] = reservation as [
      TemplateStringsArray,
      ...unknown[],
    ];
    expect(reservationSql.join("?")).toContain("`consumedAt` IS NULL");
    expect(reservationSql.join("?")).toContain("`attempts` < ?");
    expect(reservationValues).toEqual(["login-code-2", 5]);
    expect(mocks.db.authVerificationCode.updateMany).not.toHaveBeenCalled();
    expect(mocks.db.authVerificationCode.update).not.toHaveBeenCalled();
    expect(record.attempts).toBe(5);
    expect(record.consumedAt).toBeNull();
  });

  it("allows a valid login code on the final attempt and consumes it", async () => {
    const record = makeCodeRecord({
      id: "login-code-3",
      purpose: AuthCodePurpose.LOGIN_PHONE,
      target: "+8613800000000",
      code: "123456",
      attempts: 4,
      userId: "user-1",
    });
    installAuthCodeStore([record]);
    mocks.db.user.findFirst.mockResolvedValue(createActiveUser());

    const result = await loginWithPhoneCodeAction({
      phone: "13800000000",
      code: "123456",
      locale: "en-US",
    });

    expect(result.ok).toBe(true);
    expect(mocks.session.createSession).toHaveBeenCalledTimes(1);
    expect(record.attempts).toBe(5);
    expect(record.consumedAt).toEqual(now);
  });

  it("redirects to workspace selection when phone-code login user belongs to multiple organizations", async () => {
    const record = makeCodeRecord({
      id: "login-code-multi-workspace",
      purpose: AuthCodePurpose.LOGIN_PHONE,
      target: "+8613800000000",
      code: "123456",
      attempts: 1,
      userId: "user-1",
    });
    installAuthCodeStore([record]);
    mocks.db.user.findFirst.mockResolvedValue(createMultiOrgUser());

    const result = await loginWithPhoneCodeAction({
      phone: "13800000000",
      code: "123456",
    });

    expect(result.ok).toBe(true);
    if (!result.ok || !("redirectTo" in result)) {
      throw new Error("expected successful multi-organization phone login");
    }
    expect(result.redirectTo).toBe("/login/workspaces");
    expect(result.requiresWorkspaceSelection).toBe(true);
    expect(mocks.session.activateMembershipIfInvited).not.toHaveBeenCalled();
  });

  it("refuses a code that expires between the read and the claim", async () => {
    const record = makeCodeRecord({
      id: "login-code-expiring",
      purpose: AuthCodePurpose.LOGIN_PHONE,
      target: "+8613800000000",
      code: "123456",
      attempts: 0,
      userId: "user-1",
    });
    installAuthCodeStore([record]);
    mocks.db.user.findFirst.mockResolvedValue(createActiveUser());

    // Valid when the action reads it; the clock crosses `expiresAt` before the
    // claim runs. The application-clock check at the top of verifyAuthCode has
    // already passed and cannot revisit it, so only a database predicate in
    // the claim statement can still refuse.
    record.expiresAt = new Date(now.getTime() + 1_000);

    // A thrown error would be indistinguishable from any other failure here —
    // the action reports ok:false either way — so the violation is recorded as
    // a fact the test asserts on directly.
    let wroteWithoutExpiryGuard = false;
    mocks.db.$executeRaw.mockImplementation(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?");
        vi.setSystemTime(new Date(now.getTime() + 5_000));
        if (record.id !== values[0] || record.consumedAt !== null) return 0;
        if (!sql.includes("`expiresAt` > UTC_TIMESTAMP(3)")) {
          wroteWithoutExpiryGuard = true;
          return 1;
        }
        return record.expiresAt.getTime() <= Date.now() ? 0 : 1;
      },
    );

    const result = await loginWithPhoneCodeAction({
      phone: "13800000000",
      code: "123456",
      locale: "en-US",
    });

    // The flow must have REACHED the claim; asserting only ok===false would
    // pass on "code not found", which proves nothing about expiry.
    expect(mocks.db.$executeRaw).toHaveBeenCalled();
    expect(wroteWithoutExpiryGuard).toBe(false);
    expect(result.ok).toBe(false);
    expect(mocks.session.createSession).not.toHaveBeenCalled();
    expect(record.consumedAt).toBeNull();
  });

  // The test above crosses expiry BEFORE the first write, so the ATTEMPT
  // RESERVATION is the statement that refuses and the consume claim is never
  // reached — deleting the consume statement's own expiry predicate left the
  // suite green. Here the reservation SUCCEEDS and expiry is crossed only
  // afterwards, which puts the consume claim in the position of being the only
  // thing that can still refuse. Two claims, two predicates, two tests.
  it("refuses to consume a code that expires after the attempt reservation", async () => {
    const record = makeCodeRecord({
      id: "login-code-expiring-after-reservation",
      purpose: AuthCodePurpose.LOGIN_PHONE,
      target: "+8613800000000",
      code: "123456",
      attempts: 0,
      userId: "user-1",
    });
    installAuthCodeStore([record]);
    mocks.db.user.findFirst.mockResolvedValue(createActiveUser());

    // Still valid at the read AND at the attempt reservation; it lapses in the
    // window between the reservation and the claim.
    record.expiresAt = new Date(now.getTime() + 1_000);

    let reservationSucceeded = false;
    let consumeAttempted = false;
    let consumedWithoutExpiryGuard = false;
    mocks.db.$executeRaw.mockImplementation(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?");
        // The database decides expiry from ITS clock at the instant of each
        // write, which is what `Date.now()` stands in for here.
        const expired = record.expiresAt.getTime() <= Date.now();
        if (record.id !== values[0] || record.consumedAt !== null) return 0;

        if (sql.includes("`attempts` = `attempts` + 1")) {
          if (sql.includes("`expiresAt` > UTC_TIMESTAMP(3)") && expired) return 0;
          record.attempts += 1;
          reservationSucceeded = true;
          // Only NOW does the clock cross expiry: the reservation is already
          // committed and cannot be revisited.
          vi.setSystemTime(new Date(now.getTime() + 5_000));
          return 1;
        }

        if (sql.includes("`consumedAt` = UTC_TIMESTAMP(3)")) {
          consumeAttempted = true;
          if (!sql.includes("`expiresAt` > UTC_TIMESTAMP(3)")) {
            // A claim with no expiry predicate spends the code regardless of
            // the database clock. Recorded as a fact rather than thrown: the
            // action reports ok:false on any throw, which would hide it.
            consumedWithoutExpiryGuard = true;
            record.consumedAt = new Date();
            return 1;
          }
          return expired ? 0 : 1;
        }

        throw new Error(`unexpected raw auth code statement: ${sql}`);
      },
    );

    const result = await loginWithPhoneCodeAction({
      phone: "13800000000",
      code: "123456",
      locale: "en-US",
    });

    // The flow must have got PAST the reservation and reached the claim;
    // otherwise this test would prove the same thing as the one above.
    expect(reservationSucceeded).toBe(true);
    expect(record.attempts).toBe(1);
    expect(consumeAttempted).toBe(true);
    expect(consumedWithoutExpiryGuard).toBe(false);
    expect(result.ok).toBe(false);
    expect(mocks.session.createSession).not.toHaveBeenCalled();
    expect(record.consumedAt).toBeNull();
  });

  it("rejects a valid login code when another request already consumed it", async () => {
    const record = makeCodeRecord({
      id: "login-code-4",
      purpose: AuthCodePurpose.LOGIN_PHONE,
      target: "+8613800000000",
      code: "123456",
      attempts: 1,
      userId: "user-1",
    });
    installAuthCodeStore([record]);
    // A competing request consumes the code between this caller's attempt
    // reservation and its claim: the reservation still succeeds, but the
    // claim's `consumedAt IS NULL` no longer holds at write time, so the
    // statement affects zero rows. This is exactly the interleaving a
    // conditional updateMany cannot detect.
    mocks.db.$executeRaw.mockImplementation(
      async (strings: TemplateStringsArray, ..._values: unknown[]) => {
        const sql = strings.join("?");
        if (sql.includes("`attempts` = `attempts` + 1")) {
          record.attempts += 1;
          return 1;
        }
        if (sql.includes("`consumedAt` = UTC_TIMESTAMP(3)")) {
          return 0;
        }
        throw new Error(`unexpected raw auth code statement: ${sql}`);
      },
    );
    mocks.db.user.findFirst.mockResolvedValue(createActiveUser());

    const result = await loginWithPhoneCodeAction({
      phone: "13800000000",
      code: "123456",
      locale: "en-US",
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("Request a new code");
    expect(mocks.session.createSession).not.toHaveBeenCalled();
    expect(record.consumedAt).toBeNull();
  });

  it("maps capped signup email codes to a start-again message", async () => {
    const enrollment = createEnrollment();
    const record = makeCodeRecord({
      id: "signup-email-code",
      purpose: AuthCodePurpose.SIGNUP_EMAIL,
      channel: AuthCodeChannel.EMAIL,
      target: enrollment.email,
      code: "123456",
      attempts: 5,
      enrollmentId: enrollment.id,
    });
    installAuthCodeStore([record]);
    mocks.db.authEnrollment.findUnique.mockResolvedValue(enrollment);

    const result = await completeTrialSignupVerificationAction({
      enrollmentId: enrollment.id,
      emailCode: "123456",
      phoneCode: "123456",
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("Start signup again");
    expect(mocks.db.authVerificationCode.updateMany).not.toHaveBeenCalled();
  });

  it("maps capped signup phone codes to a start-again message after email succeeds", async () => {
    const enrollment = createEnrollment();
    const emailRecord = makeCodeRecord({
      id: "signup-email-code",
      purpose: AuthCodePurpose.SIGNUP_EMAIL,
      channel: AuthCodeChannel.EMAIL,
      target: enrollment.email,
      code: "123456",
      enrollmentId: enrollment.id,
    });
    const phoneRecord = makeCodeRecord({
      id: "signup-phone-code",
      purpose: AuthCodePurpose.SIGNUP_PHONE,
      channel: AuthCodeChannel.PHONE,
      target: enrollment.phone,
      code: "123456",
      attempts: 5,
      enrollmentId: enrollment.id,
    });
    installAuthCodeStore([emailRecord, phoneRecord]);
    mocks.db.authEnrollment.findUnique.mockResolvedValue(enrollment);

    const result = await completeTrialSignupVerificationAction({
      enrollmentId: enrollment.id,
      emailCode: "123456",
      phoneCode: "123456",
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("Start signup again");
    expect(emailRecord.consumedAt).toEqual(now);
    expect(phoneRecord.consumedAt).toBeNull();
  });

  it("carries previous login phone attempts into a resent code", async () => {
    const record = makeCodeRecord({
      id: "login-code-resend",
      purpose: AuthCodePurpose.LOGIN_PHONE,
      target: "+8613800000000",
      code: "123456",
      attempts: 4,
      userId: "user-1",
    });
    installAuthCodeStore([record]);
    mocks.db.user.findFirst.mockResolvedValue({
      ...createActiveUser(),
      phoneVerifiedAt: now,
      memberships: [{ status: MembershipStatus.ACTIVE }],
    });

    const result = await requestPhoneLoginCodeAction({
      phone: "13800000000",
      locale: "en-US",
    });

    expect(result.ok).toBe(true);
    expect(mocks.db.authVerificationCode.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          attempts: 4,
          purpose: AuthCodePurpose.LOGIN_PHONE,
          target: "+8613800000000",
        }),
      }),
    );
  });

  it("does not issue a phone code for a membership outside a private deployment", async () => {
    vi.stubEnv("HELM_DEPLOYMENT_ENTRY_PROFILE", "tenant");
    vi.stubEnv("HELM_DEPLOYMENT_ENTRY_HOME_PATH", "/tenant/home");
    vi.stubEnv("HELM_DEPLOYMENT_ALLOWED_WORKSPACE_SLUGS", "allowed-workspace");
    installAuthCodeStore([]);
    mocks.db.user.findFirst.mockResolvedValue({
      ...createActiveUser(),
      phoneVerifiedAt: now,
      memberships: [
        {
          status: MembershipStatus.ACTIVE,
          workspace: {
            slug: "other-workspace",
            systemKey: null,
          },
        },
      ],
    });

    const result = await requestPhoneLoginCodeAction({
      phone: "13800000000",
      locale: "en-US",
    });

    expect(result.ok).toBe(false);
    expect(mocks.db.authVerificationCode.create).not.toHaveBeenCalled();
  });

  it("rejects resend when a concurrent verification reaches the cap before delete", async () => {
    const record = makeCodeRecord({
      id: "login-code-race-resend",
      purpose: AuthCodePurpose.LOGIN_PHONE,
      target: "+8613800000000",
      code: "123456",
      attempts: 4,
      userId: "user-1",
    });
    installAuthCodeStore([record]);
    mocks.db.authVerificationCode.deleteMany.mockImplementation(async () => {
      record.attempts = 5;
      return { count: 0 };
    });
    mocks.db.user.findFirst.mockResolvedValue({
      ...createActiveUser(),
      phoneVerifiedAt: now,
      memberships: [{ status: MembershipStatus.ACTIVE }],
    });

    const result = await requestPhoneLoginCodeAction({
      phone: "13800000000",
      locale: "en-US",
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("Too many login verification attempts");
    expect(mocks.db.authVerificationCode.create).not.toHaveBeenCalled();
    expect(record.attempts).toBe(5);
    expect(record.consumedAt).toBeNull();
  });

  it("does not issue a new login phone code after the active code reached the cap", async () => {
    const record = makeCodeRecord({
      id: "login-code-capped-resend",
      purpose: AuthCodePurpose.LOGIN_PHONE,
      target: "+8613800000000",
      code: "123456",
      attempts: 5,
      userId: "user-1",
    });
    installAuthCodeStore([record]);
    mocks.db.user.findFirst.mockResolvedValue({
      ...createActiveUser(),
      phoneVerifiedAt: now,
      memberships: [{ status: MembershipStatus.ACTIVE }],
    });

    const result = await requestPhoneLoginCodeAction({
      phone: "13800000000",
      locale: "en-US",
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("Too many login verification attempts");
    expect(mocks.db.authVerificationCode.deleteMany).not.toHaveBeenCalled();
    expect(mocks.db.authVerificationCode.create).not.toHaveBeenCalled();
  });

  it("replaces only signup codes when signup starts", async () => {
    const [email, phone] = ["owner@example.com", "+8613800000000"];
    const login = makeCodeRecord({ id: "login", purpose: AuthCodePurpose.LOGIN_PHONE, target: phone, code: "123456", attempts: 4, userId: "user-1" });
    const signup = [
      makeCodeRecord({ id: "signup-phone", purpose: AuthCodePurpose.SIGNUP_PHONE, target: phone, code: "123456", attempts: 2 }),
      makeCodeRecord({ id: "signup-email", purpose: AuthCodePurpose.SIGNUP_EMAIL, channel: AuthCodeChannel.EMAIL, target: email, code: "123456", attempts: 1 }),
    ];
    installAuthCodeStore([login, ...signup]);
    mocks.db.authEnrollment.create.mockResolvedValue(createEnrollment());

    expect((await startTrialSignupAction(createSignupInput())).ok).toBe(true);

    expect(login).toMatchObject({ attempts: 4, consumedAt: null });
    expect(signup.every((record) => record.consumedAt !== null)).toBe(true);
    expect(mocks.db.authVerificationCode.create.mock.calls.map(([call]) => [call.data.purpose, call.data.attempts]))
      .toEqual([[AuthCodePurpose.SIGNUP_EMAIL, 1], [AuthCodePurpose.SIGNUP_PHONE, 2]]);
  });

  it("does not restart signup when an active email code already reached the cap", async () => {
    const enrollment = createEnrollment();
    const record = makeCodeRecord({
      id: "signup-email-capped-restart",
      purpose: AuthCodePurpose.SIGNUP_EMAIL,
      channel: AuthCodeChannel.EMAIL,
      target: enrollment.email,
      code: "123456",
      attempts: 5,
      enrollmentId: enrollment.id,
    });
    installAuthCodeStore([record]);
    mocks.db.user.findFirst.mockResolvedValue(null);

    const result = await startTrialSignupAction(createSignupInput());

    expect(result.ok).toBe(false);
    expect(result.error).toContain("Too many email verification attempts");
    expect(mocks.db.authEnrollment.deleteMany).not.toHaveBeenCalled();
    expect(mocks.db.authVerificationCode.create).not.toHaveBeenCalled();
  });

  it("allows verified trial signup start even when the same user already belongs to another organization", async () => {
    installAuthCodeStore([]);
    mocks.db.user.findFirst.mockResolvedValue({
      ...createActiveUser(),
      memberships: [{ status: MembershipStatus.ACTIVE }],
    });
    mocks.db.authEnrollment.create.mockResolvedValue(createEnrollment());

    const result = await startTrialSignupAction(createSignupInput());

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error("expected successful signup start for multi-organization membership");
    }
    expect(result.step).toBe("verify");
    expect(mocks.db.authEnrollment.create).toHaveBeenCalledTimes(1);
  });

  it("does not expose signup verification codes in production previews", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PLAYWRIGHT_BASE_URL", "http://127.0.0.1:61053");
    installAuthCodeStore([]);
    vi.mocked(sendSystemMailIfConfigured).mockResolvedValueOnce({ sent: true, sender: "system@example.com", messageId: "message-1" });
    mocks.db.user.findFirst.mockResolvedValue(null);
    mocks.db.authEnrollment.create.mockResolvedValue(createEnrollment());

    const result = await startTrialSignupAction(createSignupInput());

    expect(result.ok).toBe(true);
    if (!result.ok || !result.verificationPreview) {
      throw new Error("expected signup verification preview");
    }
    expect(result.verificationPreview.emailCode).toBeNull();
    expect(result.verificationPreview.phoneCode).toBeNull();
  });

  it("does not expose phone login codes in production previews", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PLAYWRIGHT_BASE_URL", "http://127.0.0.1:61053");
    installAuthCodeStore([]);
    mocks.db.user.findFirst.mockResolvedValue({
      ...createActiveUser(),
      phoneVerifiedAt: now,
      memberships: [{ status: MembershipStatus.ACTIVE }],
    });

    const result = await requestPhoneLoginCodeAction({
      phone: "13800000000",
      locale: "en-US",
    });

    expect(result.ok).toBe(true);
    if (!result.ok || !result.verificationPreview) {
      throw new Error("expected phone login verification preview");
    }
    expect(result.verificationPreview.phoneCode).toBeNull();
  });

  it("skips signup auth codes when dingtalk oauth prefill matches enrollment identity", async () => {
    installAuthCodeStore([]);
    const prefillCookie = issuePrefillCookie({
      name: "Owner",
      email: "owner@example.com",
      phone: "+8613800000000",
      organizationName: "Acme",
    });
    mocks.cookieStore.get.mockImplementation((name?: string) => {
      if (name === "helm-public-oauth-signup-prefill") {
        return { value: prefillCookie };
      }
      if (name === "helm-ui-locale") {
        return { value: "en-US" };
      }
      return undefined;
    });
    mocks.db.user.findFirst.mockResolvedValue(null);
    mocks.db.authEnrollment.create.mockResolvedValue(createEnrollment());

    const result = await startTrialSignupAction(createSignupInput());

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error("expected successful signup start");
    }
    expect(result.requiresVerificationCodes).toBe(false);
    expect(mocks.db.authVerificationCode.create).not.toHaveBeenCalled();
  });

  it("completes signup without auth codes when dingtalk oauth prefill matches enrollment identity", async () => {
    installAuthCodeStore([]);
    const prefillCookie = issuePrefillCookie({
      name: "Owner",
      email: "owner@example.com",
      phone: "+8613800000000",
      organizationName: "Acme",
    });
    mocks.cookieStore.get.mockImplementation((name?: string) => {
      if (name === "helm-public-oauth-signup-prefill") {
        return { value: prefillCookie };
      }
      if (name === "helm-ui-locale") {
        return { value: "en-US" };
      }
      return undefined;
    });
    mocks.db.authEnrollment.findUnique.mockResolvedValue({ ...createEnrollment(), ...confirmedByProvider });
    mocks.db.user.findUnique.mockResolvedValue(null);
    mocks.db.user.create.mockResolvedValue({
      id: "user-1",
      email: "owner@example.com",
      name: "Owner",
      phone: "+8613800000000",
      title: null,
      passwordHash: "scrypt:hash",
    });
    mocks.db.user.update.mockResolvedValue({
      id: "user-1",
      email: "owner@example.com",
      name: "Owner",
      phone: "+8613800000000",
      title: null,
    });
    mocks.trialOnboarding.createSelfServeTrialOrganization.mockResolvedValue({
      workspace: {
        id: "workspace-1",
      },
    });

    const result = await completeTrialSignupVerificationAction({
      enrollmentId: "enrollment-1",
      emailCode: "",
      phoneCode: "",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error("expected successful signup completion");
    }
    expect(result.redirectTo).toBe("/setup?onboarding=trial");
    expect(mocks.session.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        workspaceId: "workspace-1",
      }),
    );
  });

  it("joins invited workspace instead of creating a new trial workspace when prefill carries workspace id", async () => {
    installAuthCodeStore([]);
    const prefillCookie = issuePrefillCookie({
      name: "Owner",
      email: "owner@example.com",
      phone: "+8613800000000",
      organizationName: "Acme",
      invitedWorkspaceId: "workspace-invite-1",
    });
    mocks.cookieStore.get.mockImplementation((name?: string) => {
      if (name === "helm-public-oauth-signup-prefill") {
        return { value: prefillCookie };
      }
      if (name === "helm-ui-locale") {
        return { value: "en-US" };
      }
      return undefined;
    });
    mocks.db.authEnrollment.findUnique.mockResolvedValue({ ...createEnrollment(), ...confirmedByProvider });
    mocks.db.user.findUnique.mockResolvedValue(null);
    mocks.db.user.create.mockResolvedValue({
      id: "user-1",
      email: "owner@example.com",
      name: "Owner",
      phone: "+8613800000000",
      title: null,
      passwordHash: "scrypt:hash",
    });
    mocks.db.user.update.mockResolvedValue({
      id: "user-1",
      email: "owner@example.com",
      name: "Owner",
      phone: "+8613800000000",
      title: null,
    });
    // The genuine invite this flow requires: a Membership row already exists
    // for this identity in the target workspace. Without it the cookie is just
    // a request field naming a workspace.
    mocks.db.membership.findFirst.mockResolvedValue({
      workspaceId: "workspace-invite-1",
      workspace: { id: "workspace-invite-1", slug: "invite", systemKey: null },
    });
    mocks.db.workspace.findUnique.mockResolvedValue({
      id: "workspace-invite-1",
      featureFlagsJson: JSON.stringify({ membershipAutoActivation: true }),
    });
    mocks.db.membership.findUnique.mockResolvedValue(null);
    mocks.db.membership.upsert.mockResolvedValue({
      workspaceId: "workspace-invite-1",
      userId: "user-1",
      role: WorkspaceRole.MEMBER,
      status: MembershipStatus.ACTIVE,
    });

    const result = await completeTrialSignupVerificationAction({
      enrollmentId: "enrollment-1",
      emailCode: "",
      phoneCode: "",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error("expected successful invited join");
    }
    expect(result.redirectTo).toBe("/dashboard");
    expect(mocks.db.membership.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          workspaceId_userId: {
            workspaceId: "workspace-invite-1",
            userId: "user-1",
          },
        },
        create: expect.objectContaining({ status: MembershipStatus.INVITED }),
      }),
    );
    expect(mocks.session.activateMembershipIfInvited).toHaveBeenCalledWith({ workspaceId: "workspace-invite-1", userId: "user-1" });
    expect(mocks.trialOnboarding.createSelfServeTrialOrganization).not.toHaveBeenCalled();
    expect(mocks.session.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        workspaceId: "workspace-invite-1",
      }),
    );
  });

  describe("signup contacts are confirmed one by one", () => {
    const email = "owner@example.com";
    const phone = "+8613800000000";

    function signInWith(prefill: Parameters<typeof issuePrefillCookie>[0]) {
      const value = issuePrefillCookie({ organizationName: "Acme", ...prefill });
      mocks.cookieStore.get.mockImplementation((name?: string) =>
        name === "helm-public-oauth-signup-prefill" ? { value } : undefined);
    }

    function expectNothingWritten() {
      expect(mocks.db.user.create).not.toHaveBeenCalled();
      expect(mocks.db.user.update).not.toHaveBeenCalled();
      expect(mocks.db.membership.upsert).not.toHaveBeenCalled();
      expect(mocks.trialOnboarding.createSelfServeTrialOrganization).not.toHaveBeenCalled();
      expect(mocks.session.createSession).not.toHaveBeenCalled();
    }

    it.each([
      { contact: "phone", prefill: { phone }, issued: [AuthCodePurpose.SIGNUP_EMAIL], needsEmail: true, needsPhone: false },
      { contact: "email", prefill: { email }, issued: [], needsEmail: false, needsPhone: false },
      { contact: "neither", prefill: {}, issued: [AuthCodePurpose.SIGNUP_EMAIL, AuthCodePurpose.SIGNUP_PHONE], needsEmail: true, needsPhone: true },
      { contact: "neither, for a different email", prefill: { email: "other@example.com", phone }, issued: [AuthCodePurpose.SIGNUP_EMAIL, AuthCodePurpose.SIGNUP_PHONE], needsEmail: true, needsPhone: true },
    ])("start asks only for what is left when the provider confirmed $contact", async ({ contact, prefill, issued, needsEmail, needsPhone }) => {
      installAuthCodeStore([]);
      signInWith(prefill);
      mocks.db.authEnrollment.create.mockResolvedValue(createEnrollment());

      const result = await startTrialSignupAction(createSignupInput());

      expect(result).toMatchObject({
        ok: true, requiresVerificationCodes: needsEmail || needsPhone, requiresEmailCode: needsEmail, requiresPhoneCode: needsPhone,
        savesPhone: contact !== "email",
      });
      expect(mocks.db.authVerificationCode.create.mock.calls.map(([call]) => call.data.purpose)).toEqual(issued);
      const { data } = mocks.db.authEnrollment.create.mock.calls[0][0];
      expect([data.emailVerifiedAt !== null, data.phoneVerifiedAt !== null]).toEqual([!needsEmail, contact === "phone"]);
      expect(data.phone === phone).toBe(contact !== "email");
    });

    it.each([
      { contact: "phone", prefill: { phone }, stored: { phoneVerifiedAt: now }, asks: "email verification code" },
      { contact: "neither", prefill: {}, stored: {}, asks: "both verification codes" },
    ])("completion without codes writes nothing when the provider confirmed $contact", async ({ prefill, stored, asks }) => {
      installAuthCodeStore([]);
      signInWith(prefill);
      mocks.db.authEnrollment.findUnique.mockResolvedValue({ ...createEnrollment(), ...stored });

      const result = await completeTrialSignupVerificationAction({ enrollmentId: "enrollment-1" });

      expect(result.ok).toBe(false);
      expect(result.error).toContain(asks);
      expect(mocks.db.$transaction).not.toHaveBeenCalled();
      expectNothingWritten();
    });

    it("completes without codes and without a phone when the provider confirmed only the email", async () => {
      installAuthCodeStore([]);
      signInWith({ email });
      mocks.db.authEnrollment.findUnique.mockResolvedValue({ ...createEnrollment(), emailVerifiedAt: now });
      mocks.db.user.create.mockResolvedValue({ id: "user-1", email, phone: null, name: "Owner", title: null });
      mocks.trialOnboarding.createSelfServeTrialOrganization.mockResolvedValue({ workspace: { id: "workspace-1" } });

      const result = await completeTrialSignupVerificationAction({ enrollmentId: "enrollment-1" });

      expect(result).toMatchObject({ ok: true, workspaceId: "workspace-1" });
      expect(mocks.db.user.findFirst).not.toHaveBeenCalled();
      const { data } = mocks.db.user.create.mock.calls[0][0];
      expect(data).toMatchObject({ email, emailVerifiedAt: expect.any(Date) });
      expect(data).not.toHaveProperty("phone");
      expect(data).not.toHaveProperty("phoneVerifiedAt");
    });

    it("asks to start over once the provider sign-in has lapsed", async () => {
      installAuthCodeStore([]);
      mocks.cookieStore.get.mockReturnValue(undefined);
      mocks.db.authEnrollment.findUnique.mockResolvedValue({ ...createEnrollment(), phoneVerifiedAt: now });

      const result = await completeTrialSignupVerificationAction({ enrollmentId: "enrollment-1", emailCode: "123456" });

      expect(result.ok).toBe(false);
      expect(result.error).toContain("Please start again");
      expectNothingWritten();
    });

    it("lets an invited member with a confirmed phone finish with the email code", async () => {
      const enrollment = { ...createEnrollment(), phoneVerifiedAt: now };
      const code = makeCodeRecord({
        id: "signup-email", purpose: AuthCodePurpose.SIGNUP_EMAIL, channel: AuthCodeChannel.EMAIL,
        target: enrollment.email, code: "123456", enrollmentId: enrollment.id,
      });
      installAuthCodeStore([code]);
      signInWith({ phone, invitedWorkspaceId: "workspace-invite-1" });
      mocks.db.authEnrollment.findUnique.mockResolvedValue(enrollment);
      mocks.db.user.findFirst.mockResolvedValue(null);
      mocks.db.$queryRaw.mockResolvedValue([{ id: "user-1", phone: null, phoneVerifiedAt: null, lastLoginAt: null, established: 0 }]);
      mocks.db.user.update.mockResolvedValue({ id: "user-1", email, phone, name: "Owner", title: null });
      mocks.db.membership.findFirst.mockResolvedValue({ workspace: { id: "workspace-invite-1", slug: "invite", systemKey: null } });
      mocks.db.workspace.findUnique.mockResolvedValue({ id: "workspace-invite-1", slug: "invite", systemKey: null });
      mocks.db.membership.findUnique.mockResolvedValue({ role: WorkspaceRole.MEMBER, title: null, persona: null, status: MembershipStatus.INVITED });

      const result = await completeTrialSignupVerificationAction({ enrollmentId: enrollment.id, emailCode: "123456" });

      expect(result).toMatchObject({ ok: true, workspaceId: "workspace-invite-1" });
      expect(code.consumedAt).not.toBeNull();
      expect(mocks.db.user.create).not.toHaveBeenCalled();
      expect(mocks.trialOnboarding.createSelfServeTrialOrganization).not.toHaveBeenCalled();
    });

    it("keeps an existing account as it is even when both contacts are confirmed", async () => {
      installAuthCodeStore([]);
      signInWith({ email, phone });
      mocks.db.authEnrollment.findUnique.mockResolvedValue({ ...createEnrollment(), ...confirmedByProvider });
      mocks.db.user.findFirst.mockResolvedValue(null);
      mocks.db.$queryRaw.mockResolvedValue([{ id: "user-1", phone, phoneVerifiedAt: now, lastLoginAt: now, established: 1 }]);

      const result = await completeTrialSignupVerificationAction({ enrollmentId: "enrollment-1" });

      expect(result.ok).toBe(false);
      expect(result.error).toContain("Please sign in");
      expectNothingWritten();
    });
  });

  it("fails closed on own workspace selection when auto-activation is off", async () => {
    mocks.session.requireCurrentUser.mockResolvedValue({
      id: "user-1", email: "member@example.com", phone: "+8613800000000",
      lastLoginAt: new Date(), memberships: [],
    });
    mocks.db.membership.findUnique.mockResolvedValue({
      workspaceId: "workspace-1", userId: "user-1", role: WorkspaceRole.MEMBER,
      status: MembershipStatus.INVITED,
      workspace: { id: "workspace-1", slug: "workspace-1", status: "ACTIVE", profileType: "startup" },
    });
    mocks.session.activateMembershipIfInvited.mockResolvedValue({ status: MembershipStatus.INVITED });

    const result = await selectLoginWorkspaceAction({ workspaceId: "workspace-1", locale: "en-US" });

    expect(result).toMatchObject({ ok: true, redirectTo: "/invite-pending", invitationPending: true });
    expect(mocks.session.activateMembershipIfInvited).toHaveBeenCalledWith({ workspaceId: "workspace-1", userId: "user-1" });
    expect(mocks.session.setActiveWorkspace).not.toHaveBeenCalled();
  });

  it("switches to the member's workspace after opted-in activation succeeds", async () => {
    mocks.session.requireCurrentUser.mockResolvedValue({
      id: "user-1", email: "member@example.com", phone: "+8613800000000",
      lastLoginAt: new Date(), memberships: [],
    });
    mocks.db.membership.findUnique.mockResolvedValue({
      workspaceId: "workspace-1", userId: "user-1", role: WorkspaceRole.MEMBER,
      status: MembershipStatus.INVITED,
      workspace: { id: "workspace-1", slug: "workspace-1", status: "ACTIVE", profileType: "startup" },
    });
    mocks.session.activateMembershipIfInvited.mockResolvedValue({ status: MembershipStatus.ACTIVE });

    const result = await selectLoginWorkspaceAction({ workspaceId: "workspace-1", locale: "en-US" });

    expect(result).toMatchObject({ ok: true, redirectTo: "/dashboard", invitationPending: false });
    expect(mocks.session.setActiveWorkspace).toHaveBeenCalledWith("workspace-1");
  });

  it("does not turn an admin's workspace selection into acceptance for a different member", async () => {
    mocks.session.requireCurrentUser.mockResolvedValue({ id: "admin-1", email: "admin@example.com" });
    mocks.db.membership.findUnique.mockResolvedValue(null);

    const result = await selectLoginWorkspaceAction({ workspaceId: "workspace-1", locale: "en-US" });

    expect(result.ok).toBe(false);
    expect(mocks.db.membership.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { workspaceId_userId: { workspaceId: "workspace-1", userId: "admin-1" } },
    }));
    expect(mocks.session.activateMembershipIfInvited).not.toHaveBeenCalled();
    expect(mocks.session.setActiveWorkspace).not.toHaveBeenCalled();
  });

  // A REVOKED INVITE MUST NOT BE RESURRECTED BY SIGNUP.
  //
  // hasAllowedInviteMembership checks that a non-INACTIVE membership exists for
  // this identity, and that check is real. But it runs BEFORE the write, and it
  // matches by email/phone rather than by the row the write targets. The write
  // itself was an upsert whose `update` branch set status: ACTIVE
  // unconditionally, so a membership revoked in that window came back ACTIVE
  // and the user was seated in the workspace they had just been removed from.
  it.each([
    { mode: "self-service", signup: "true", allowed: true },
    { mode: "governed", signup: "true", allowed: false },
    { mode: "self-service", signup: "false", allowed: false },
  ])("does not resurrect revoked membership or bypass $mode/$signup creation policy", async ({ mode, signup, allowed }) => {
    vi.stubEnv("HELM_ORGANIZATION_CREATION_MODE", mode);
    vi.stubEnv("HELM_DEPLOYMENT_SELF_SERVE_SIGNUP", signup);
    installAuthCodeStore([]);
    const prefillCookie = issuePrefillCookie({
      name: "Owner",
      email: "owner@example.com",
      phone: "+8613800000000",
      organizationName: "Acme",
      invitedWorkspaceId: "workspace-invite-1",
    });
    mocks.cookieStore.get.mockImplementation((name?: string) => {
      if (name === "helm-public-oauth-signup-prefill") {
        return { value: prefillCookie };
      }
      if (name === "helm-ui-locale") {
        return { value: "en-US" };
      }
      return undefined;
    });
    mocks.db.authEnrollment.findUnique.mockResolvedValue({ ...createEnrollment(), ...confirmedByProvider });
    mocks.db.user.findUnique.mockResolvedValue(null);
    mocks.db.user.create.mockResolvedValue({
      id: "user-1",
      email: "owner@example.com",
      name: "Owner",
      phone: "+8613800000000",
      title: null,
      passwordHash: "scrypt:hash",
    });
    mocks.db.user.update.mockResolvedValue({
      id: "user-1",
      email: "owner@example.com",
      name: "Owner",
      phone: "+8613800000000",
      title: null,
    });
    // The pre-check still sees a live invite for this identity.
    mocks.db.membership.findFirst.mockResolvedValue({
      workspaceId: "workspace-invite-1",
      workspace: { id: "workspace-invite-1", slug: "invite", systemKey: null },
    });
    mocks.db.workspace.findUnique.mockResolvedValue({
      id: "workspace-invite-1",
    });
    // ...but THIS user's membership in that workspace has been revoked.
    mocks.db.membership.findUnique.mockResolvedValue({
      role: WorkspaceRole.MEMBER,
      title: null,
      persona: null,
      status: MembershipStatus.INACTIVE,
    });
    mocks.trialOnboarding.createSelfServeTrialOrganization.mockResolvedValue({
      workspace: { id: "workspace-trial-1" },
    });

    const result = await completeTrialSignupVerificationAction({
      enrollmentId: "enrollment-1",
      emailCode: "",
      phoneCode: "",
    });

    // The revoked membership is never written back to ACTIVE.
    expect(mocks.db.membership.upsert).not.toHaveBeenCalled();
    // And no session is seated in the workspace they were removed from.
    expect(mocks.session.createSession).not.toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "workspace-invite-1" }),
    );
    expect(result.ok).toBe(allowed);
    if (allowed) expect(mocks.trialOnboarding.createSelfServeTrialOrganization).toHaveBeenCalled();
    else {
      expect(mocks.trialOnboarding.createSelfServeTrialOrganization).not.toHaveBeenCalled();
      expect(mocks.session.createSession).not.toHaveBeenCalled();
    }
  });

  it("keeps a matching invite pending when auto-activation is explicitly disabled", async () => {
    installAuthCodeStore([]);
    const prefillCookie = issuePrefillCookie({
      name: "Owner",
      email: "owner@example.com",
      phone: "+8613800000000",
      organizationName: "Acme",
      invitedWorkspaceId: "workspace-invite-1",
      title: "高级JAVA开发工程师",
    });
    mocks.cookieStore.get.mockImplementation((name?: string) => {
      if (name === "helm-public-oauth-signup-prefill") {
        return { value: prefillCookie };
      }
      if (name === "helm-auth-session") {
        return { value: "existing-workspace-session" };
      }
      if (name === "helm-ui-locale") {
        return { value: "zh-CN" };
      }
      return undefined;
    });
    mocks.db.authEnrollment.findUnique.mockResolvedValue({ ...createEnrollment(), ...confirmedByProvider });
    mocks.db.user.findUnique.mockResolvedValue(null);
    mocks.db.user.create.mockResolvedValue({
      id: "user-1",
      email: "owner@example.com",
      name: "Owner",
      phone: "+8613800000000",
      title: null,
      passwordHash: "scrypt:hash",
    });
    mocks.db.user.update.mockResolvedValue({
      id: "user-1",
      email: "owner@example.com",
      name: "Owner",
      phone: "+8613800000000",
      title: "高级JAVA开发工程师",
    });
    // The genuine invite this flow requires: a Membership row already exists
    // for this identity in the target workspace. Without it the cookie is just
    // a request field naming a workspace.
    mocks.db.membership.findFirst.mockResolvedValue({
      workspaceId: "workspace-invite-1",
      workspace: { id: "workspace-invite-1", slug: "invite", systemKey: null },
    });
    mocks.db.workspace.findUnique.mockResolvedValue({
      id: "workspace-invite-1",
      featureFlagsJson: JSON.stringify({ membershipAutoActivation: false }),
    });
    mocks.db.membership.findUnique.mockResolvedValue(null);
    mocks.db.membership.upsert.mockResolvedValue({
      workspaceId: "workspace-invite-1",
      userId: "user-1",
      role: WorkspaceRole.MEMBER,
      status: MembershipStatus.INVITED,
      title: "高级JAVA开发工程师",
      persona: "高级JAVA开发工程师",
    });
    mocks.session.activateMembershipIfInvited.mockResolvedValue({ status: MembershipStatus.INVITED });

    const result = await completeTrialSignupVerificationAction({
      enrollmentId: "enrollment-1",
      emailCode: "",
      phoneCode: "",
      title: "",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected successful signup with pending invite");
    expect(result).toMatchObject({ invitationPending: true, workspaceId: null, redirectTo: "/invite-pending" });
    expect(mocks.db.membership.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          status: MembershipStatus.INVITED,
          title: "高级JAVA开发工程师",
          persona: "高级JAVA开发工程师",
        }),
      }),
    );
    expect(mocks.session.activateMembershipIfInvited).toHaveBeenCalledWith({ workspaceId: "workspace-invite-1", userId: "user-1" });
    expect(mocks.trialOnboarding.createSelfServeTrialOrganization).not.toHaveBeenCalled();
    expect(mocks.session.createSession).not.toHaveBeenCalled();
    // The disabled verified-signup flow cannot reuse an unrelated pre-existing
    // workspace session to give the still-invited member active access.
    expect(mocks.session.clearSession).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// THE PREFILL COOKIE IS AN AUTHORIZATION INPUT, SO IT MUST BE UNFORGEABLE.
//
// `completeTrialSignupVerificationAction` lives in a "use server" module: it is
// publicly invocable and unauthenticated. It reads the OAuth signup prefill
// COOKIE and lets it decide two things — whether email and phone verification
// codes are required at all, and which workspace the new account joins.
// `httpOnly` does not help here: it stops page JavaScript from READING the
// cookie, it does nothing about a client that simply sends whatever Cookie
// header it likes.
//
// These tests are written as an attacker, not as a description of the fix:
// they forge a cookie and assert the outcome the attacker wants is REFUSED.
// ---------------------------------------------------------------------------
describe("forged OAuth signup prefill cookie", () => {
  const FORGED = JSON.stringify({
    provider: "dingtalk",
    name: "Mallory",
    email: "attacker@example.com",
    phone: "+8613900000000",
    organizationName: "Anything",
    invitedWorkspaceId: "workspace-victim",
    expiresAt: "2099-01-01T00:00:00.000Z",
  });

  function sendCookie(value: string) {
    mocks.cookieStore.get.mockImplementation((name?: string) => {
      if (name === "helm-public-oauth-signup-prefill") return { value };
      if (name === "helm-ui-locale") return { value: "en-US" };
      return undefined;
    });
  }

  function attackerEnrollment() {
    return {
      id: "enrollment-attack",
      name: "Mallory",
      email: "attacker@example.com",
      phone: "+8613900000000",
      organizationName: "Anything",
      locale: "en-US",
      passwordHash: "scrypt:hash",
      expiresAt: new Date(now.getTime() + 30 * 60 * 1000),
    };
  }

  beforeEach(() => {
    installAuthCodeStore([]);
    mocks.db.authEnrollment.findUnique.mockResolvedValue(attackerEnrollment());
    mocks.db.user.findUnique.mockResolvedValue(null);
    mocks.db.user.create.mockResolvedValue({
      id: "user-attacker",
      email: "attacker@example.com",
      name: "Mallory",
      phone: "+8613900000000",
      title: null,
      passwordHash: "scrypt:hash",
    });
    mocks.db.user.update.mockResolvedValue({
      id: "user-attacker",
      email: "attacker@example.com",
      name: "Mallory",
      phone: "+8613900000000",
      title: null,
    });
    mocks.db.workspace.findUnique.mockResolvedValue({ id: "workspace-victim" });
    mocks.db.membership.findUnique.mockResolvedValue(null);
    mocks.db.membership.upsert.mockResolvedValue({
      workspaceId: "workspace-victim",
      userId: "user-attacker",
      role: WorkspaceRole.MEMBER,
      status: MembershipStatus.ACTIVE,
    });
    // No membership exists for this identity in the target workspace: the
    // attacker was never invited. This is the fact the fix must consult.
    mocks.db.membership.findFirst.mockResolvedValue(null);
  });

  it("CONTROL: the harness can reach a successful signup (a refusal here means the setup broke)", async () => {
    // Same fixtures, real verification codes, no cookie. If this cannot
    // succeed, the refusals asserted below prove nothing.
    sendCookie("");
    const enrollment = attackerEnrollment();
    installAuthCodeStore([
      makeCodeRecord({
        id: "signup-email",
        purpose: AuthCodePurpose.SIGNUP_EMAIL,
        channel: AuthCodeChannel.EMAIL,
        target: enrollment.email,
        code: "123456",
        enrollmentId: enrollment.id,
      }),
      makeCodeRecord({
        id: "signup-phone",
        purpose: AuthCodePurpose.SIGNUP_PHONE,
        channel: AuthCodeChannel.PHONE,
        target: enrollment.phone,
        code: "123456",
        enrollmentId: enrollment.id,
      }),
    ]);

    const result = await completeTrialSignupVerificationAction({
      enrollmentId: enrollment.id,
      emailCode: "123456",
      phoneCode: "123456",
    });

    expect(result.ok).toBe(true);
  });

  it("refuses to skip verification codes for an unsigned, attacker-authored cookie", async () => {
    sendCookie(FORGED);

    const result = await completeTrialSignupVerificationAction({
      enrollmentId: "enrollment-attack",
      // No codes at all. The whole point of the attack is that the cookie
      // makes the codes optional.
      emailCode: "",
      phoneCode: "",
    });

    expect(result.ok).toBe(false);
    // The account must not exist, and must certainly not be stamped as having
    // had its email and phone verified.
    expect(mocks.db.user.create).not.toHaveBeenCalled();
    expect(mocks.session.createSession).not.toHaveBeenCalled();
  });

  it("refuses to grant workspace membership named by an unsigned cookie", async () => {
    sendCookie(FORGED);

    await completeTrialSignupVerificationAction({
      enrollmentId: "enrollment-attack",
      emailCode: "",
      phoneCode: "",
    });

    // ACTIVE MEMBER of a workspace the attacker merely named in a cookie is
    // the payload of this attack; nothing less than zero upserts is a pass.
    expect(mocks.db.membership.upsert).not.toHaveBeenCalled();
  });

  // A SIGNATURE PROVES ORIGIN, NOT ENTITLEMENT. The workspace id in this
  // cookie comes from the OAuth start URL's query parameters, so whoever began
  // the flow chose it; the signature only says WE serialised it. An attacker
  // who completes a perfectly genuine DingTalk sign-in, having started it with
  // someone else's workspace id in the URL, holds a validly signed cookie
  // naming a workspace they were never invited to. Membership must therefore
  // rest on a real invite record, never on the cookie.
  it("refuses workspace membership from a GENUINELY SIGNED cookie with no invite behind it", async () => {
    const enrollment = { ...attackerEnrollment(), ...confirmedByProvider };
    mocks.db.authEnrollment.findUnique.mockResolvedValue(enrollment);
    mocks.cookieStore.get.mockImplementation((name?: string) => {
      if (name === "helm-public-oauth-signup-prefill") {
        return {
          value: issuePrefillCookie({
            name: enrollment.name,
            email: enrollment.email,
            phone: enrollment.phone,
            organizationName: "Anything",
            invitedWorkspaceId: "workspace-victim",
          }),
        };
      }
      if (name === "helm-ui-locale") return { value: "en-US" };
      return undefined;
    });
    // The decisive fact: no Membership row ties this identity to that
    // workspace.
    mocks.db.membership.findFirst.mockResolvedValue(null);
    mocks.trialOnboarding.createSelfServeTrialOrganization.mockResolvedValue({
      workspace: { id: "workspace-fresh-trial" },
    });

    const result = await completeTrialSignupVerificationAction({
      enrollmentId: enrollment.id,
      emailCode: "",
      phoneCode: "",
    });

    // Signup itself may proceed — the OAuth identity is genuine — but the
    // account must land in its own new trial workspace, never as an ACTIVE
    // MEMBER of the one the cookie named.
    expect(mocks.db.membership.upsert).not.toHaveBeenCalled();
    expect(mocks.session.createSession).not.toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "workspace-victim" }),
    );
    if (result.ok) {
      expect(mocks.trialOnboarding.createSelfServeTrialOrganization).toHaveBeenCalled();
    }
  });

  it("refuses a cookie whose JSON is well-formed but whose signature is absent or wrong", async () => {
    for (const value of [
      FORGED,
      `${FORGED}.`,
      `${FORGED}.not-a-real-signature`,
      `.${FORGED}`,
    ]) {
      mocks.db.user.create.mockClear();
      mocks.db.membership.upsert.mockClear();
      sendCookie(value);

      const result = await completeTrialSignupVerificationAction({
        enrollmentId: "enrollment-attack",
        emailCode: "",
        phoneCode: "",
      });

      expect(result.ok, `cookie variant: ${value.slice(0, 24)}`).toBe(false);
      expect(mocks.db.membership.upsert).not.toHaveBeenCalled();
    }
  });
});

describe("password login action", () => {
  it.each([
    ["partner-portal", false, false, "/ext-demo/portal"],
    ["partner-portal", false, true, "/ext-demo/portal"],
    ["partner-portal", true, false, "/ext-demo/portal"],
    ["unregistered-scope", false, false, "/login"],
  ] as const)("keeps %s members on their surface despite deployment home and workspace selection (%s, returning=%s)", async (accessScope, multiple, returning, expected) => {
    __resetPackRegistryForTest();
    registerPackContributions("demo-pack", { externalMemberSurfaces: [{ scope: "partner-portal", landingPath: "/ext-demo/portal", pathPrefixes: ["/ext-demo/portal"] }] });
    vi.stubEnv("HELM_DEPLOYMENT_ENTRY_PROFILE", "tenant");
    vi.stubEnv("HELM_DEPLOYMENT_ENTRY_HOME_PATH", "/tenant/home");
    vi.stubEnv("HELM_DEPLOYMENT_ALLOWED_WORKSPACE_SLUGS", "workspace-1,workspace-2");
    const membership = { workspaceId: "workspace-1", role: WorkspaceRole.MEMBER, status: MembershipStatus.ACTIVE, accessScope,
      workspace: { id: "workspace-1", slug: "workspace-1", name: "Example", profileType: "startup" } };
    mocks.db.user.findFirst.mockResolvedValue({ id: "user-1", email: "member@example.com", phone: null,
      passwordHash: hashPassword("Password123"), lastLoginAt: returning ? now : null,
      memberships: [membership, ...(multiple ? [{ ...membership, workspaceId: "workspace-2", workspace: { ...membership.workspace, id: "workspace-2", slug: "workspace-2" } }] : [])] });
    try {
      const result = await passwordLoginAction({ identifier: "member@example.com", password: "Password123", locale: "en-US" }, "/tenant-alpha/workspace");
      expect(result).toMatchObject({ ok: true, redirectTo: expected });
      expect(mocks.cookieStore.set.mock.calls.some(([name]) => name === "helm-first-login-identity-setup")).toBe(false);
    } finally { __resetPackRegistryForTest(); }
  });

  it("selects only the identity fields needed to verify credentials and establish an active membership", async () => {
    const passwordHash = hashPassword("Password123");
    const user = {
      id: "user-1",
      email: "owner@example.com",
      phone: null,
      passwordHash,
      lastLoginAt: new Date("2026-05-02T08:00:00.000Z"),
      memberships: [
        {
          workspaceId: "workspace-1",
          role: WorkspaceRole.OWNER,
          status: MembershipStatus.ACTIVE,
          workspace: {
            id: "workspace-1",
            name: "Acme",
            profileType: "startup",
          },
        },
      ],
    };
    mocks.db.user.findFirst.mockResolvedValue(user);

    const callback = "/tenant-alpha/workspace?view=summary#selected=example";
    const result = await passwordLoginAction({
      identifier: "owner@example.com",
      password: "Password123",
      locale: "en-US",
    }, callback);

    expect(mocks.db.user.findFirst).toHaveBeenCalledWith({
      where: { email: "owner@example.com" },
      select: {
        id: true,
        email: true,
        phone: true,
        passwordHash: true,
        lastLoginAt: true,
        memberships: {
          where: { status: { not: MembershipStatus.INACTIVE } },
          orderBy: { createdAt: "asc" },
          include: { workspace: true },
        },
      },
    });
    expect(result).toMatchObject({ ok: true, redirectTo: callback });
    expect(mocks.session.createSession).toHaveBeenCalledWith({
      userId: "user-1",
      email: "owner@example.com",
      workspaceId: "workspace-1",
      sourcePage: "/login",
      providerType: "PASSWORD",
      expectedPasswordHash: passwordHash,
    });
  });

  it("returns a user-facing unavailable error when user lookup fails", async () => {
    mocks.db.user.findFirst.mockRejectedValue(new Error("database unavailable"));

    const result = await passwordLoginAction({
      identifier: "owner@example.com",
      password: "Password123",
      locale: "en-US",
    });

    expect(result).toEqual({
      ok: false,
      error: "Unable to sign in right now. Please try again later.",
    });
    expect(mocks.session.createSession).not.toHaveBeenCalled();
  });

  it("clears an existing session and does not bind a single pending invite login", async () => {
    mocks.cookieStore.get.mockImplementation((name?: string) => {
      if (name === "helm-auth-session") return { value: "existing-session" };
      if (name === "helm-ui-locale") return { value: "en-US" };
      return undefined;
    });
    mocks.db.user.findFirst.mockResolvedValue({
      id: "user-1", email: "member@example.com", phone: null,
      passwordHash: hashPassword("Password123"), lastLoginAt: null,
      memberships: [{
        workspaceId: "workspace-invite-1", role: WorkspaceRole.MEMBER,
        status: MembershipStatus.INVITED,
        workspace: { id: "workspace-invite-1", name: "Invite", profileType: "startup" },
      }],
    });
    mocks.session.activateMembershipIfInvited.mockResolvedValue({ status: MembershipStatus.INVITED });

    const result = await passwordLoginAction({ identifier: "member@example.com", password: "Password123", locale: "en-US" });

    expect(result).toMatchObject({ ok: true, redirectTo: "/invite-pending", invitationPending: true });
    expect(mocks.session.activateMembershipIfInvited).toHaveBeenCalledWith({ workspaceId: "workspace-invite-1", userId: "user-1" });
    expect(mocks.session.clearSession).toHaveBeenCalledTimes(1);
    expect(mocks.session.createSession).not.toHaveBeenCalled();
  });

  it("does not bind a preferred invited workspace during multi-membership login", async () => {
    mocks.cookieStore.get.mockImplementation((name?: string) => {
      if (name === "helm-active-workspace") return { value: "workspace-invite-1" };
      if (name === "helm-ui-locale") return { value: "en-US" };
      return undefined;
    });
    mocks.db.user.findFirst.mockResolvedValue({
      id: "user-1", email: "member@example.com", phone: null,
      passwordHash: hashPassword("Password123"), lastLoginAt: null,
      memberships: [
        { workspaceId: "workspace-invite-1", role: WorkspaceRole.MEMBER, status: MembershipStatus.INVITED,
          workspace: { id: "workspace-invite-1", name: "Invite", profileType: "startup" } },
        { workspaceId: "workspace-active-1", role: WorkspaceRole.MEMBER, status: MembershipStatus.ACTIVE,
          workspace: { id: "workspace-active-1", name: "Active", profileType: "startup" } },
      ],
    });

    const result = await passwordLoginAction({ identifier: "member@example.com", password: "Password123", locale: "en-US" });

    expect(result).toMatchObject({ ok: true, redirectTo: "/login/workspaces", requiresWorkspaceSelection: true });
    expect(mocks.session.createSession).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: null }));
    expect(mocks.session.activateMembershipIfInvited).not.toHaveBeenCalled();
  });

  it("keeps missing users on the generic credential error path", async () => {
    mocks.db.user.findFirst.mockResolvedValue(null);

    const result = await passwordLoginAction({
      identifier: "missing@example.com",
      password: "Password123",
      locale: "en-US",
    });

    expect(result).toEqual({
      ok: false,
      error: "Incorrect email/phone or password.",
    });
    expect(mocks.session.createSession).not.toHaveBeenCalled();
  });
});

describe("invite-pending bilingual copy", () => {
  it("describes only this workspace's pending invitation and member-owned next steps", () => {
    const page = readFileSync(new URL("../../app/(auth)/invite-pending/page.tsx", import.meta.url), "utf8");

    expect(page).toContain(
      "This workspace invitation is still pending, so this workspace is not available yet. Automatic invite activation is disabled for this workspace. Ask its owner or an admin to review the setting; they cannot accept the invitation for you. If enabled, sign in and choose this workspace yourself.",
    );
    expect(page).toContain(
      "此工作区邀请仍待处理，当前工作区尚未激活，暂不可访问。此工作区已关闭自动激活邀请。请联系工作区负责人或管理员检查设置；他们不能代替你接受邀请。若设置开启，请由你本人重新登录并选择此工作区。",
    );
    expect(page).not.toContain("no workspace access was granted");
    expect(page).not.toContain("尚未授予工作区访问权限");
  });
});

describe("first-login identity completion action", () => {
  it("localizes incomplete password confirmation errors from the submitted locale", async () => {
    const result = await completeFirstLoginIdentityCompletionAction({
      password: "Password123",
      locale: "zh-CN",
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe("请完整填写密码和确认密码");
    expect(mocks.session.requireCurrentUser).not.toHaveBeenCalled();
  });

  it("does not route first-time demo users into identity completion", async () => {
    vi.stubEnv("HELM_AUTH_EMAIL_ENTRY_ENABLED", "true");
    mocks.cookieStore.get.mockImplementation((name?: string) => {
      if (name === "helm-ui-locale") {
        return { value: "zh-CN" };
      }
      return undefined;
    });
    mocks.workspaceOps.normalizeWorkspaceUiConfig.mockReturnValue({ demoMode: "founder" });
    mocks.db.user.findUnique.mockResolvedValue({
      id: "demo-user-1",
      email: "founder@demo.com",
      name: "林舟",
      phone: "+8613800000000",
      passwordHash: null,
      lastLoginAt: null,
      memberships: [
        {
          workspaceId: "demo-workspace-1",
          role: WorkspaceRole.OWNER,
          status: MembershipStatus.ACTIVE,
          workspace: {
            id: "demo-workspace-1",
            name: "创始人经营工作台 Demo",
            profileType: null,
          },
        },
      ],
    });

    const result = await loginAction("founder@demo.com");

    expect(result.ok).toBe(true);
    if (!result.ok || !("redirectTo" in result)) {
      throw new Error("expected demo login success");
    }
    expect(result.redirectTo).toBe("/dashboard");
    expect(result.entryKind).toBe("demo");
    expect(mocks.cookieStore.set).not.toHaveBeenCalledWith(
      "helm-first-login-identity-setup",
      "1",
      expect.any(Object),
    );
    expect(mocks.cookieStore.delete).toHaveBeenCalledWith("helm-first-login-identity-setup");
  });

  it("fills missing phone and password, then clears pending cookie", async () => {
    const cookieValues: Record<string, string> = {
      "helm-ui-locale": "en-US",
      "helm-active-workspace": "workspace-1",
      "helm-first-login-identity-setup": "1",
    };
    mocks.cookieStore.get.mockImplementation((name?: string) => {
      if (!name) {
        return undefined;
      }
      const value = cookieValues[name];
      return value ? { value } : undefined;
    });
    mocks.session.userHasPassword.mockResolvedValueOnce(false);
    mocks.db.$queryRaw.mockResolvedValue([{ email: "owner@example.com", phone: null, established: 0 }]);
    mocks.db.user.findUnique.mockResolvedValue({
      id: "user-1",
      email: "owner@example.com",
      phone: null,
      memberships: [
        {
          workspaceId: "workspace-1",
          role: WorkspaceRole.OWNER,
          status: MembershipStatus.ACTIVE,
          workspace: {
            id: "workspace-1",
            name: "Acme",
            profileType: null,
            defaultLocale: "en-US",
            pilotMode: true,
            dataRetentionDays: 90,
            captureConsentRequired: true,
            featureFlagsJson: null,
          },
        },
      ],
    });

    const result = await completeFirstLoginIdentityCompletionAction({
      phone: "13800000000",
      password: "Password123",
      confirmPassword: "Password123",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error("expected successful completion");
    }
    expect(result.redirectTo).toBe("/setup");
    expect(mocks.db.user.update).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: {
        phone: "+8613800000000",
        passwordHash: expect.any(String),
        passwordSetAt: expect.any(Date),
      },
    });
    expect(mocks.cookieStore.delete).toHaveBeenCalledWith("helm-first-login-identity-setup");
  });

  it("keeps a password that was set while identity completion was open", async () => {
    mocks.cookieStore.get.mockImplementation((name?: string) =>
      name === "helm-first-login-identity-setup" ? { value: "1" } : undefined);
    mocks.session.userHasPassword.mockResolvedValueOnce(false);
    mocks.db.user.findUnique.mockResolvedValue(createActiveUser());
    mocks.db.$queryRaw.mockResolvedValue([{ email: "owner@example.com", phone: "+8613800000000", established: 1 }]);

    const result = await completeFirstLoginIdentityCompletionAction({
      password: "Password123",
      confirmPassword: "Password123",
    });

    expect(result.ok).toBe(false);
    expect(mocks.db.user.update).not.toHaveBeenCalled();
  });

  it("rejects invalid phone when phone补录 is required", async () => {
    const cookieValues: Record<string, string> = {
      "helm-ui-locale": "zh-CN",
      "helm-active-workspace": "workspace-1",
      "helm-first-login-identity-setup": "1",
    };
    mocks.cookieStore.get.mockImplementation((name?: string) => {
      if (!name) {
        return undefined;
      }
      const value = cookieValues[name];
      return value ? { value } : undefined;
    });
    mocks.db.user.findUnique.mockResolvedValue({
      id: "user-1",
      email: "owner@example.com",
      phone: null,
      memberships: [
        {
          workspaceId: "workspace-1",
          role: WorkspaceRole.MEMBER,
          status: MembershipStatus.ACTIVE,
          workspace: {
            id: "workspace-1",
            name: "Acme",
            profileType: "sales",
          },
        },
      ],
    });

    const result = await completeFirstLoginIdentityCompletionAction({
      phone: "abc",
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("有效手机号");
    expect(mocks.db.user.update).not.toHaveBeenCalled();
  });

  it("skips update when pending cookie is absent", async () => {
    const cookieValues: Record<string, string> = {
      "helm-ui-locale": "en-US",
      "helm-active-workspace": "workspace-1",
    };
    mocks.cookieStore.get.mockImplementation((name?: string) => {
      if (!name) {
        return undefined;
      }
      const value = cookieValues[name];
      return value ? { value } : undefined;
    });
    mocks.db.user.findUnique.mockResolvedValue({
      id: "user-1",
      email: "owner@example.com",
      phone: "+8613800000000",
      memberships: [
        {
          workspaceId: "workspace-1",
          role: WorkspaceRole.MEMBER,
          status: MembershipStatus.ACTIVE,
          workspace: {
            id: "workspace-1",
            name: "Acme",
            profileType: "sales",
          },
        },
      ],
    });

    const result = await completeFirstLoginIdentityCompletionAction({
      email: "owner@example.com",
      phone: "13800000000",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error("expected successful redirect");
    }
    expect(result.redirectTo).toBe("/dashboard");
    expect(mocks.db.user.update).not.toHaveBeenCalled();
  });
});

describe("deployment email-entry policy", () => {
  it.each([undefined, "false"])("refuses compatibility email entry before account lookup when set to %s", async (value) => {
    vi.stubEnv("HELM_AUTH_EMAIL_ENTRY_ENABLED", value);
    try {
      const result = await loginAction({ email: "invitee@example.com", locale: "en-US" });
      expect(result.ok).toBe(false);
      expect(mocks.db.user.findUnique).not.toHaveBeenCalled();
      expect(mocks.session.createSession).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });
});

describe("governed trial entry", () => {
  it("refuses uninvited signup even when the signup flag is true", async () => {
    vi.stubEnv("HELM_ORGANIZATION_CREATION_MODE", "governed");
    vi.stubEnv("HELM_DEPLOYMENT_SELF_SERVE_SIGNUP", "true");
    mocks.db.membership.findFirst.mockResolvedValue(null);
    const result = await startTrialSignupAction(createSignupInput());
    expect(result.ok).toBe(false);
    expect(mocks.db.authEnrollment.create).not.toHaveBeenCalled();
  });
});


describe("authenticated workspace selection", () => {
  it("rechecks the destination membership for the signed-in user before switching", async () => {
    const user = { ...createActiveUser(), lastLoginAt: now };
    mocks.session.requireCurrentUser.mockResolvedValue(user);
    mocks.db.membership.findUnique.mockResolvedValue(user.memberships[0]);
    expect(await selectLoginWorkspaceAction({ workspaceId: "workspace-1", locale: "en-US" })).toMatchObject({ ok: true, redirectTo: "/dashboard" });
    expect(mocks.db.membership.findUnique).toHaveBeenCalledWith({
      where: { workspaceId_userId: { workspaceId: "workspace-1", userId: user.id } },
      include: { workspace: true },
    });
    expect(mocks.session.setActiveWorkspace).toHaveBeenCalledWith("workspace-1");
    expect(mocks.session.createSession).not.toHaveBeenCalled();
  });
  it.each([null, { status: MembershipStatus.INACTIVE }])("refuses missing or revoked memberships: %s", async (membership) => {
    mocks.db.membership.findUnique.mockResolvedValue(membership);
    expect(await selectLoginWorkspaceAction({ workspaceId: "other", locale: "en-US" })).toMatchObject({ ok: false });
    expect(mocks.session.setActiveWorkspace).not.toHaveBeenCalled();
  });
  it("refuses a destination outside the deployment allowlist", async () => {
    vi.stubEnv("HELM_DEPLOYMENT_ENTRY_PROFILE", "tenant");
    vi.stubEnv("HELM_DEPLOYMENT_ENTRY_HOME_PATH", "/workspace");
    vi.stubEnv("HELM_DEPLOYMENT_ALLOWED_WORKSPACE_SLUGS", "allowed");
    mocks.db.membership.findUnique.mockResolvedValue({ ...createActiveUser().memberships[0], workspace: { slug: "other" } });
    expect(await selectLoginWorkspaceAction({ workspaceId: "other", locale: "zh-CN" })).toEqual({ ok: false, error: "选择的组织当前不可用。" });
    expect(mocks.session.setActiveWorkspace).not.toHaveBeenCalled();
  });
});
