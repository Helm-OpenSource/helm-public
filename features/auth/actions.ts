"use server";

import { randomUUID } from "node:crypto";
import { cookies } from "next/headers";
import { z } from "zod";
import {
  AuthCodeChannel,
  AuthCodePurpose,
  MembershipStatus,
  Prisma,
  WorkspaceRole,
  type Workspace,
} from "@prisma/client";
import { db } from "@/lib/db";
import {
  clearFailedLogins,
  getLoginLockStatus,
  recordFailedLogin,
} from "@/lib/auth/login-rate-limit.service";
import {
  ACTIVE_WORKSPACE_COOKIE,
  activateMembershipIfInvited,
  clearSession,
  createSession,
  requireCurrentUser,
  resolvePreferredMembership,
  setActiveWorkspace,
  userHasPassword,
} from "@/lib/auth/session";
import { canSelfCreateOrganization } from "@/lib/auth/organization-creation-policy";
import { isEmailEntryEnabled } from "@/lib/auth/email-entry-policy";
import { resolveLoginCallbackDestination } from "@/lib/auth/login-callback";
import { FIRST_LOGIN_IDENTITY_SETUP_COOKIE } from "@/lib/auth/session-cookies";
import { AUTH_SESSION_PROVIDER_TYPES, type AuthSessionProviderType } from "@/lib/auth/provider-seam";
import { releaseSignupAccount, saveSignupAccount } from "@/lib/auth/signup-account";
import { createSelfServeTrialOrganization } from "@/lib/auth/trial-onboarding";
import { logEvent } from "@/lib/analytics";
import { resolveUiLocale, type UiLocale, UI_LOCALE_COOKIE } from "@/lib/i18n/config";
import { normalizeWorkspaceUiConfig } from "@/lib/workspace-ops";
import {
  addMinutes,
  AUTH_CODE_TTL_MINUTES,
  buildVerificationPreview,
  canExposeVerificationCodePreview,
  generateVerificationCode,
  hashPassword,
  hashVerificationCode,
  normalizeEmailAddress,
  normalizePhoneNumber,
  shouldForceVerificationCodePreview,
  SIGNUP_ENROLLMENT_TTL_MINUTES,
  verifyHashedVerificationCode,
  verifyPassword,
} from "@/lib/auth/formal-auth";
import { recordUserLastLogin } from "@/lib/auth/login-activity";
import { externalMemberPostLoginPath, externalScopeOf } from "@/lib/auth/external-member-scope";
import {
  PUBLIC_OAUTH_SIGNUP_PREFILL_COOKIE,
  readPublicOauthSignupPrefillCookie,
} from "@/lib/auth/public-oauth";
import {
  getSystemMailSenderEmail,
  sendSystemMailIfConfigured,
  SYSTEM_MAIL_PURPOSES,
} from "@/lib/notifications/system-mail";
import { getDemoModeProfiles } from "@/lib/demo/demo-modes";
import {
  FIRST_LOGIN_IDENTITY_SETUP_PATH,
  resolvePostLoginRedirectPath,
  shouldRequireFirstLoginIdentityCompletion,
} from "@/lib/auth/first-login-identity-completion";
import {
  filterDeploymentMemberships,
  isWorkspaceAllowedForDeployment,
  resolveDeploymentEntryConfig,
  resolveDeploymentPostLoginPath,
} from "@/lib/auth/deployment-entry";

const codeSchema = z.string().trim().regex(/^\d{6}$/);
const authValidationMessages = {
  passwordConfirmationIncomplete: {
    zh: "请完整填写密码和确认密码",
    en: "Password confirmation is incomplete",
  },
  passwordsMustMatch: {
    zh: "两次输入的密码必须一致",
    en: "Passwords must match",
  },
} as const;

type AuthValidationMessageKey = keyof typeof authValidationMessages;

function getAuthValidationMessage(locale: UiLocale, key: AuthValidationMessageKey) {
  const message = authValidationMessages[key];
  return locale === "en-US" ? message.en : message.zh;
}

function resolveAuthValidationIssueMessage(
  locale: UiLocale,
  issueMessage?: string,
  fallback?: string,
) {
  if (issueMessage && issueMessage in authValidationMessages) {
    return getAuthValidationMessage(locale, issueMessage as AuthValidationMessageKey);
  }

  return issueMessage ?? fallback;
}

const passwordSchema = z
  .string()
  .min(8)
  .regex(/[A-Za-z]/, "Password must include a letter")
  .regex(/\d/, "Password must include a number");

const publicLocaleSchema = z.enum(["zh-CN", "en-US"]);

const legacyEmailLoginSchema = z.object({
  email: z.string().email(),
  locale: publicLocaleSchema.optional(),
});

const trialSignupSchema = z
  .object({
    name: z.string().trim().min(1).max(40),
    email: z.string().email(),
    phone: z.string().trim().min(1).max(32),
    organizationName: z.string().trim().min(2).max(60),
    title: z.string().trim().max(80).optional(),
    password: passwordSchema,
    confirmPassword: z.string().min(8),
    locale: z.enum(["zh-CN", "en-US"]).optional(),
  })
  .refine((value) => value.password === value.confirmPassword, {
    message: "passwordsMustMatch",
    path: ["confirmPassword"],
  });

const completeSignupSchema = z.object({
  enrollmentId: z.string().min(1),
  emailCode: z.string().trim().optional(),
  phoneCode: z.string().trim().optional(),
  title: z.string().trim().max(80).optional(),
  locale: publicLocaleSchema.optional(),
});

const passwordLoginSchema = z.object({
  identifier: z.string().trim().min(1).max(120),
  password: z.string().min(8),
  locale: publicLocaleSchema.optional(),
});

const requestPhoneLoginCodeSchema = z.object({
  phone: z.string().trim().min(1).max(32),
  locale: publicLocaleSchema.optional(),
});

const phoneCodeLoginSchema = z.object({
  phone: z.string().trim().min(1).max(32),
  code: codeSchema,
  locale: publicLocaleSchema.optional(),
});

const firstLoginIdentityCompletionSchema = z
  .object({
    email: z.string().optional(),
    phone: z.string().optional(),
    password: z.string().optional(),
    confirmPassword: z.string().optional(),
    locale: publicLocaleSchema.optional(),
  })
  .superRefine((value, ctx) => {
    const hasPasswordInput = Boolean(value.password || value.confirmPassword);
    if (!hasPasswordInput) {
      return;
    }
    if (!value.password || !value.confirmPassword) {
      ctx.addIssue({
        code: "custom",
        message: "passwordConfirmationIncomplete",
        path: ["confirmPassword"],
      });
      return;
    }
    if (value.password !== value.confirmPassword) {
      ctx.addIssue({
        code: "custom",
        message: "passwordsMustMatch",
        path: ["confirmPassword"],
      });
      return;
    }
    const passwordParsed = passwordSchema.safeParse(value.password);
    if (!passwordParsed.success) {
      ctx.addIssue({
        code: "custom",
        message: passwordParsed.error.issues[0]?.message ?? "Password format invalid",
        path: ["password"],
      });
    }
  });

const loginWorkspaceSelectionSchema = z.object({
  workspaceId: z.string().min(1),
  locale: publicLocaleSchema.optional(),
});
const LOGIN_WORKSPACE_SELECTOR_PATH = "/login/workspaces";

type AuthUser = {
  id: string;
  email: string;
  phone: string | null;
  passwordHash: string | null;
  lastLoginAt: Date | null;
  memberships: Array<{
    workspaceId: string;
    role: WorkspaceRole;
    status: MembershipStatus;
    accessScope?: string | null;
    workspace: Workspace;
  }>;
};

function getSelectableDeploymentMemberships<
  T extends {
    status: MembershipStatus;
    workspace: Workspace;
  },
>(memberships: T[]) {
  return filterDeploymentMemberships(
    memberships.filter(
      (membership) => membership.status !== MembershipStatus.INACTIVE,
    ),
  );
}

function resolveActionInputLocale(input: unknown): UiLocale {
  if (typeof input !== "object" || input === null || !("locale" in input)) {
    return resolveUiLocale();
  }

  const locale = (input as { locale?: string | null }).locale;
  return resolveUiLocale(locale ?? undefined);
}

export async function updatePublicLocaleAction(nextLocale: UiLocale) {
  const parsed = publicLocaleSchema.safeParse(nextLocale);

  if (!parsed.success) {
    return {
      ok: false as const,
      error: "INVALID_LOCALE",
    };
  }

  const cookieStore = await cookies();
  const locale = resolveUiLocale(parsed.data);

  cookieStore.set(UI_LOCALE_COOKIE, locale, {
    httpOnly: false,
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 24 * 365,
  });

  return {
    ok: true as const,
    locale,
  };
}

async function finalizeLoginForUser(
  user: AuthUser,
  sourcePage: string,
  providerType: AuthSessionProviderType,
  locale: UiLocale,
  callback?: string,
) {
  const english = locale === "en-US";
  const cookieStore = await cookies();
  const activeWorkspaceId = cookieStore.get(ACTIVE_WORKSPACE_COOKIE)?.value;
  const selectableMemberships = getSelectableDeploymentMemberships(
    user.memberships,
  );
  const activeMembership = resolvePreferredMembership(
    selectableMemberships,
    activeWorkspaceId,
  );

  if (!activeMembership) {
    return {
      ok: false as const,
      error: english
        ? "This account is not attached to an active organization."
        : "当前账号还没有可进入的组织。",
    };
  }

  const requiresWorkspaceSelection = selectableMemberships.length > 1;
  await recordUserLastLogin(user.id);
  const workspaceConfig = normalizeWorkspaceUiConfig(activeMembership.workspace);
  const requiresIdentityCompletion =
    externalScopeOf(activeMembership) === null && !workspaceConfig.demoMode && shouldRequireFirstLoginIdentityCompletion({ ...user, hasPassword: Boolean(user.passwordHash) });
  const entryKind = workspaceConfig.demoMode
    ? "demo"
    : activeMembership.status === MembershipStatus.INVITED
      ? "invited"
      : "workspace";

  let loginWorkspaceId: string | null = activeMembership.workspaceId;
  let loginMembership = activeMembership;
  if (activeMembership.status === MembershipStatus.INVITED) {
    if (requiresWorkspaceSelection) {
      // Do not bind a multi-workspace login to a preferred INVITED workspace.
      // The member will choose it explicitly in the selector.
      loginWorkspaceId = null;
    } else {
      const resultingMembership = await activateMembershipIfInvited({
        workspaceId: activeMembership.workspaceId,
        userId: user.id,
      });
      if (resultingMembership?.status !== MembershipStatus.ACTIVE) {
        await clearSession();
        return {
          ok: true as const,
          redirectTo: "/invite-pending",
          workspaceName: activeMembership.workspace.name ?? (english ? "your workspace" : "\u5f53\u524d\u5de5\u4f5c\u533a"),
          entryKind: "invited",
          requiresWorkspaceSelection: false,
          invitationPending: true,
        };
      }
      loginMembership = { ...activeMembership, status: MembershipStatus.ACTIVE };
    }
  }

  await createSession({
    userId: user.id,
    email: user.email,
    workspaceId: loginWorkspaceId,
    sourcePage,
    providerType,
    ...(providerType === AUTH_SESSION_PROVIDER_TYPES.PASSWORD && user.passwordHash
      ? { expectedPasswordHash: user.passwordHash } : {}),
  });

  if (requiresIdentityCompletion) {
    cookieStore.set(FIRST_LOGIN_IDENTITY_SETUP_COOKIE, "1", {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: 60 * 60 * 24 * 14,
    });
  } else {
    cookieStore.delete(FIRST_LOGIN_IDENTITY_SETUP_COOKIE);
  }

  const redirectTo = externalMemberPostLoginPath(loginMembership, resolveLoginCallbackDestination(
    requiresWorkspaceSelection
      ? LOGIN_WORKSPACE_SELECTOR_PATH
      : requiresIdentityCompletion
        ? FIRST_LOGIN_IDENTITY_SETUP_PATH
        : resolveDeploymentPostLoginPath(resolvePostLoginRedirectPath(loginMembership)),
    callback,
  ));

  await logEvent({
    workspaceId: activeMembership.workspaceId,
    userId: user.id,
    eventName: "daily_login",
    eventCategory: "auth",
    targetType: "User",
    targetId: user.id,
    metadata: {
      email: user.email,
      phone: user.phone,
      sourcePage,
    },
    sourcePage,
  });

  return {
    ok: true as const,
    redirectTo,
    workspaceName: activeMembership.workspace.name ?? (english ? "your workspace" : "当前工作区"),
    entryKind,
    requiresWorkspaceSelection,
  };
}

async function findUserByIdentifier(identifier: string) {
  const email = identifier.includes("@") ? normalizeEmailAddress(identifier) : null;
  const phone = email ? null : normalizePhoneNumber(identifier);

  if (!email && !phone) {
    return null;
  }

  return db.user.findFirst({
    where: email ? { email } : { phone: phone ?? undefined },
    select: {
      id: true,
      email: true,
      phone: true,
      passwordHash: true,
      lastLoginAt: true,
      memberships: {
        where: {
          status: {
            not: MembershipStatus.INACTIVE,
          },
        },
        orderBy: {
          createdAt: "asc",
        },
        include: {
          workspace: true,
        },
      },
    },
  });
}

const AUTH_CODE_MAX_ATTEMPTS = 5;

class AuthCodeIssueAttemptsExceededError extends Error {
  constructor() {
    super("auth_code_attempts_exceeded");
    this.name = "AuthCodeIssueAttemptsExceededError";
  }
}

function isAuthCodeIssueAttemptsExceededError(error: unknown) {
  return error instanceof AuthCodeIssueAttemptsExceededError;
}

async function resolveAuthCodeIssueAttemptCarry(input: {
  purpose: AuthCodePurpose;
  target: string;
}) {
  const activeCode = await db.authVerificationCode.findFirst({
    where: {
      purpose: input.purpose,
      target: input.target,
      consumedAt: null,
      expiresAt: {
        gt: new Date(),
      },
    },
    orderBy: [{ attempts: "desc" }, { createdAt: "desc" }],
    select: {
      attempts: true,
    },
  });
  return activeCode?.attempts ?? 0;
}

function getAuthCodeIssueAttemptsExceededMessage(input: {
  flow: "signup" | "login";
  channel?: "email" | "phone";
  english: boolean;
}) {
  if (input.flow === "login") {
    return input.english
      ? "Too many login verification attempts. Wait for the current code to expire before requesting a new code."
      : "登录验证码尝试次数过多，请等待当前验证码过期后再重新获取。";
  }

  if (input.channel === "email") {
    return input.english
      ? "Too many email verification attempts. Wait for the current code to expire before starting signup again."
      : "邮箱验证码尝试次数过多，请等待当前验证码过期后再重新开始注册。";
  }

  return input.english
    ? "Too many phone verification attempts. Wait for the current code to expire before starting signup again."
    : "手机验证码尝试次数过多，请等待当前验证码过期后再重新开始注册。";
}

async function issueAuthCode(input: {
  purpose: AuthCodePurpose;
  channel: AuthCodeChannel;
  target: string;
  enrollmentId?: string;
  userId?: string;
  initialAttempts?: number;
}) {
  const code = generateVerificationCode();
  const expiresAt = addMinutes(new Date(), AUTH_CODE_TTL_MINUTES);
  const initialAttempts =
    input.initialAttempts ?? (await resolveAuthCodeIssueAttemptCarry(input));

  if (initialAttempts >= AUTH_CODE_MAX_ATTEMPTS) {
    throw new AuthCodeIssueAttemptsExceededError();
  }

  await db.authVerificationCode.deleteMany({
    where: {
      purpose: input.purpose,
      target: input.target,
      consumedAt: null,
      attempts: {
        lte: initialAttempts,
      },
    },
  });

  const cappedActiveCode = await db.authVerificationCode.findFirst({
    where: {
      purpose: input.purpose,
      target: input.target,
      consumedAt: null,
      expiresAt: {
        gt: new Date(),
      },
      attempts: {
        gte: AUTH_CODE_MAX_ATTEMPTS,
      },
    },
    select: {
      id: true,
    },
  });

  if (cappedActiveCode) {
    throw new AuthCodeIssueAttemptsExceededError();
  }

  await db.authVerificationCode.create({
    data: {
      purpose: input.purpose,
      channel: input.channel,
      target: input.target,
      codeHash: hashVerificationCode({
        purpose: input.purpose,
        target: input.target,
        code,
      }),
      expiresAt,
      attempts: initialAttempts,
      enrollmentId: input.enrollmentId,
      userId: input.userId,
    },
  });

  return code;
}

async function resolveActiveAuthCode(input: {
  purpose: AuthCodePurpose;
  target: string;
  enrollmentId?: string;
  userId?: string;
}) {
  return db.authVerificationCode.findFirst({
    where: {
      purpose: input.purpose,
      target: input.target,
      consumedAt: null,
      enrollmentId: input.enrollmentId,
      userId: input.userId,
    },
    orderBy: {
      createdAt: "desc",
    },
  });
}

async function sendSignupEmailCode(input: {
  email: string;
  code: string;
  organizationName: string;
  english: boolean;
}) {
  const titlePrefix = input.english ? "[Helm]" : "【Helm】";
  const subject = input.english
    ? `${titlePrefix} Your verification code`
    : `${titlePrefix} 你的注册验证码`;
  const text = input.english
    ? `Your Helm workspace signup verification code is ${input.code}. It expires in ${AUTH_CODE_TTL_MINUTES} minutes.\n\nOrganization: ${input.organizationName}\nEmail: ${input.email}\n\nIf you did not request this code, please ignore this email.`
    : `你的 Helm 工作区注册验证码是 ${input.code}，${AUTH_CODE_TTL_MINUTES} 分钟内有效。\n\n组织：${input.organizationName}\n邮箱：${input.email}\n\n如果这不是你本人操作，请忽略此邮件。`;

  return sendSystemMailIfConfigured({
    purpose: SYSTEM_MAIL_PURPOSES.AUTH_CODE,
    to: input.email,
    subject,
    text,
  });
}

async function verifyAuthCode(input: {
  purpose: AuthCodePurpose;
  target: string;
  code: string;
  enrollmentId?: string;
  userId?: string;
}) {
  const record = await resolveActiveAuthCode(input);
  if (!record) {
    return { ok: false as const, reason: "missing" as const };
  }

  // Fast path only, deliberately NOT the authority. It answers with the
  // application's clock at READ time, so it cannot speak for the moment the
  // claim is written: a code expiring between this line and the claim below
  // would still be accepted, and two app hosts need not agree on the time.
  // Both claim statements carry `expiresAt > UTC_TIMESTAMP(3)` in their own
  // WHERE, so expiry is decided by the database at the instant of the write.
  // This check survives because it produces the accurate "expired" reason for
  // the common case; a claim refusal cannot tell expiry from a lost race.
  if (record.expiresAt.getTime() < Date.now()) {
    return { ok: false as const, reason: "expired" as const };
  }

  if (record.attempts >= AUTH_CODE_MAX_ATTEMPTS) {
    return { ok: false as const, reason: "attempts_exceeded" as const };
  }

  // Reserving an attempt is a compare-and-swap: the row must still be
  // unconsumed AND under the attempt ceiling at the moment of the write.
  //
  // This cannot be a conditional `updateMany`. Prisma compiles one into
  // `SELECT id WHERE <predicate>` followed by `UPDATE ... WHERE id IN (?)`,
  // so the predicate is evaluated at READ time and dropped from the write.
  // Two concurrent verifications of the same code therefore both observe
  // `attempts < MAX`, both increment, and both see count === 1 — which is
  // how a brute-force ceiling silently stops being a ceiling.
  //
  // One statement, with the pre-state in the UPDATE's own WHERE, is the only
  // form where the affected-row count actually proves the state was unchanged.
  const attemptReservation = await db.$executeRaw`
    UPDATE \`AuthVerificationCode\`
       SET \`attempts\` = \`attempts\` + 1
     WHERE \`id\` = ${record.id}
       AND \`consumedAt\` IS NULL
       AND \`expiresAt\` > UTC_TIMESTAMP(3)
       AND \`attempts\` < ${AUTH_CODE_MAX_ATTEMPTS}
  `;

  if (attemptReservation !== 1) {
    return { ok: false as const, reason: "attempts_exceeded" as const };
  }

  const valid = verifyHashedVerificationCode({
    purpose: input.purpose,
    target: input.target,
    code: input.code,
    expectedHash: record.codeHash,
  });

  if (!valid) {
    return {
      ok: false as const,
      reason:
        record.attempts + 1 >= AUTH_CODE_MAX_ATTEMPTS
          ? ("attempts_exceeded" as const)
          : ("invalid" as const),
    };
  }

  // Consuming the code is the one-time-credential claim, and it has the same
  // shape problem as the attempt reservation above: a conditional
  // `updateMany` drops `consumedAt IS NULL` from the write, so two concurrent
  // verifications of the SAME code can both report count === 1 and both
  // return ok — the code is spent twice. That is a replayable one-time
  // credential, not a rate-limit nuisance.
  //
  // `consumedAt` is written from the database's own clock rather than the
  // application's, so the timestamp cannot disagree between two app hosts.
  const consumeReservation = await db.$executeRaw`
    UPDATE \`AuthVerificationCode\`
       SET \`consumedAt\` = UTC_TIMESTAMP(3)
     WHERE \`id\` = ${record.id}
       AND \`consumedAt\` IS NULL
       AND \`expiresAt\` > UTC_TIMESTAMP(3)
  `;

  if (consumeReservation !== 1) {
    return { ok: false as const, reason: "attempts_exceeded" as const };
  }

  return { ok: true as const };
}

function getSignupCodeError(input: {
  reason: "missing" | "expired" | "invalid" | "attempts_exceeded";
  channel: "email" | "phone";
  english: boolean;
}) {
  if (input.reason === "expired") {
    if (input.channel === "email") {
      return input.english
        ? "The email verification code expired. Start signup again to get a new one."
        : "邮箱验证码已过期，请重新开始注册获取新验证码。";
    }
    return input.english
      ? "The phone verification code expired. Start signup again to get a new one."
      : "手机验证码已过期，请重新开始注册获取新验证码。";
  }

  if (input.reason === "attempts_exceeded") {
    if (input.channel === "email") {
      return input.english
        ? "Too many email verification attempts. Start signup again to get a new code."
        : "邮箱验证码尝试次数过多，请重新开始注册获取新验证码。";
    }
    return input.english
      ? "Too many phone verification attempts. Start signup again to get a new code."
      : "手机验证码尝试次数过多，请重新开始注册获取新验证码。";
  }

  if (input.channel === "email") {
    return input.english ? "The email verification code is incorrect." : "邮箱验证码不正确。";
  }
  return input.english ? "The phone verification code is incorrect." : "手机验证码不正确。";
}

function readDingTalkInvitePrefillContext(input: {
  cookieStore: Awaited<ReturnType<typeof cookies>>;
}) {
  const prefill = readPublicOauthSignupPrefillCookie(
    input.cookieStore.get(PUBLIC_OAUTH_SIGNUP_PREFILL_COOKIE)?.value ?? null,
  );

  if (!prefill || prefill.provider !== "dingtalk" || !prefill.organizationName) {
    return null;
  }

  return prefill;
}

async function hasAllowedInviteMembership(input: {
  cookieStore: Awaited<ReturnType<typeof cookies>>;
  email: string;
  phone: string | null;
}) {
  const prefill = readDingTalkInvitePrefillContext({
    cookieStore: input.cookieStore,
  });
  if (!prefill?.invitedWorkspaceId) {
    return false;
  }

  const membership = await db.membership.findFirst({
    where: {
      workspaceId: prefill.invitedWorkspaceId,
      status: {
        not: MembershipStatus.INACTIVE,
      },
      user: {
        OR: [
          { email: input.email },
          ...(input.phone ? [{ phone: input.phone }] : []),
        ],
      },
    },
    include: {
      workspace: true,
    },
  });

  return Boolean(
    membership &&
      isWorkspaceAllowedForDeployment(
        membership.workspace,
        resolveDeploymentEntryConfig(),
      ),
  );
}

/**
 * Which signup contacts the provider sign-in already confirmed. Each contact
 * counts only for itself: a confirmed phone says nothing about the email, and
 * the reverse. A sign-in for a different email or phone confirms neither.
 */
function readConfirmedSignupContacts(input: {
  cookieStore: Awaited<ReturnType<typeof cookies>>;
  email: string;
  phone: string | null;
}) {
  const prefill = readDingTalkInvitePrefillContext({
    cookieStore: input.cookieStore,
  });
  if (
    !prefill ||
    (prefill.email && prefill.email !== input.email) ||
    (prefill.phone && prefill.phone !== input.phone)
  ) {
    return { email: false, phone: false };
  }

  return { email: Boolean(prefill.email), phone: Boolean(prefill.phone) };
}

const DEMO_ENTRY_EMAILS: ReadonlySet<string> = new Set(
  (["zh-CN", "en-US"] as const)
    .flatMap((locale) => getDemoModeProfiles(locale))
    .map((profile) => normalizeEmailAddress(profile.accountEmail)),
);

export async function loginAction(input: string | z.infer<typeof legacyEmailLoginSchema>, callback?: string) {
  const actionInput = typeof input === "string" ? { email: input } : input;
  const locale = resolveActionInputLocale(actionInput);
  const english = locale === "en-US";
  if (!isEmailEntryEnabled()) {
    return { ok: false, error: english ? "Use a verified sign-in method." : "请使用经过验证的登录方式。" };
  }
  const parsed = legacyEmailLoginSchema.safeParse(actionInput);

  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? (english ? "Please enter a valid email address" : "邮箱格式不正确"),
    };
  }

  const normalizedEmail = normalizeEmailAddress(parsed.data.email);

  const user = await db.user.findUnique({
    where: { email: normalizedEmail },
    include: {
      memberships: {
        where: {
          status: {
            not: MembershipStatus.INACTIVE,
          },
        },
        orderBy: {
          createdAt: "asc",
        },
        include: {
          workspace: true,
        },
      },
    },
  });

  const deploymentMemberships = user
    ? getSelectableDeploymentMemberships(user.memberships)
    : [];

  if (!user || deploymentMemberships.length === 0) {
    return {
      ok: false,
      error: english
        ? "This email does not have an organization available on this deployment."
        : "这个邮箱在当前部署没有可进入的组织。",
    };
  }

  const isDemoEntryEmail = DEMO_ENTRY_EMAILS.has(normalizedEmail);
  const hasActiveMembership = deploymentMemberships.some(
    (membership) => membership.status === MembershipStatus.ACTIVE,
  );
  const hasInvitedMembership = deploymentMemberships.some(
    (membership) => membership.status === MembershipStatus.INVITED,
  );
  const demoMembership = deploymentMemberships.find((membership) =>
    normalizeWorkspaceUiConfig(membership.workspace).demoMode,
  );

  if (isDemoEntryEmail && demoMembership) {
    return finalizeLoginForUser(
      { ...user, memberships: deploymentMemberships },
      "/login",
      AUTH_SESSION_PROVIDER_TYPES.EMAIL_ENTRY,
      locale,
      callback,
    );
  }

  // Keep the work-email compatibility entry narrow: it only accepts teammates
  // who are still invite-only. Active formal accounts must use credentials.
  if (!isDemoEntryEmail && hasInvitedMembership && !hasActiveMembership) {
    return finalizeLoginForUser(
      { ...user, memberships: deploymentMemberships },
      "/login",
      AUTH_SESSION_PROVIDER_TYPES.EMAIL_ENTRY,
      locale,
      callback,
    );
  }

  if (isDemoEntryEmail && !demoMembership) {
    return {
      ok: false,
      error: english
        ? "This entry is reserved for the demo workspaces. Please sign in with your password or phone verification code."
        : "该入口仅用于演示工作区。请使用密码登录或手机验证码登录正式账号。",
    };
  }

  return {
    ok: false,
    error: english
      ? "This entry is reserved for demo workspaces and invite-only teammates. Please sign in with your password or phone verification code."
      : "该入口仅用于演示工作区和仅邀请状态的成员。请使用密码登录或手机验证码登录正式账号。",
  };
}

export async function startTrialSignupAction(input: z.infer<typeof trialSignupSchema>) {
  const cookieStore = await cookies();
  const inputLocale = resolveActionInputLocale(input);
  const parsed = trialSignupSchema.safeParse(input);
  const locale: UiLocale = parsed.success
    ? resolveUiLocale(parsed.data.locale ?? inputLocale)
    : inputLocale;
  const english = locale === "en-US";

  if (!parsed.success) {
    return {
      ok: false,
      error:
        resolveAuthValidationIssueMessage(locale, parsed.error.issues[0]?.message) ??
        (english
          ? "Please complete your name, work email, phone number, organization name, and password"
          : "请完整填写姓名、工作邮箱、手机号、组织名称和密码"),
    };
  }

  const normalizedEmail = normalizeEmailAddress(parsed.data.email);
  const normalizedPhone = normalizePhoneNumber(parsed.data.phone);
  const confirmed = readConfirmedSignupContacts({
    cookieStore,
    email: normalizedEmail,
    phone: normalizedPhone ?? "",
  });

  if (!normalizedPhone) {
    return {
      ok: false,
      error: english ? "Please enter a valid phone number" : "请输入有效的手机号",
    };
  }

  // Signup phone codes have no delivery. When the provider confirmed only the
  // email, the typed phone takes no part in signup: it is not matched, stored
  // or used to look up anybody else's signup.
  const savesPhone = confirmed.phone || !confirmed.email;
  const requiresPhoneCode = savesPhone && !confirmed.phone;

  const deploymentConfig = resolveDeploymentEntryConfig();
  if (
    (!deploymentConfig.selfServeSignupEnabled || !canSelfCreateOrganization()) &&
    !(await hasAllowedInviteMembership({
      cookieStore,
      email: normalizedEmail,
      phone: savesPhone ? normalizedPhone : null,
    }))
  ) {
    return {
      ok: false as const,
      error: english
        ? "This deployment accepts invited members only. Ask an administrator for a new invitation."
        : "当前部署仅接受受邀成员。请联系管理员重新发送邀请。",
    };
  }

  const [emailInitialAttempts, phoneInitialAttempts] = await Promise.all([
    confirmed.email
      ? 0
      : resolveAuthCodeIssueAttemptCarry({
          purpose: AuthCodePurpose.SIGNUP_EMAIL,
          target: normalizedEmail,
        }),
    requiresPhoneCode
      ? resolveAuthCodeIssueAttemptCarry({
          purpose: AuthCodePurpose.SIGNUP_PHONE,
          target: normalizedPhone,
        })
      : 0,
  ]);

  if (emailInitialAttempts >= AUTH_CODE_MAX_ATTEMPTS) {
    return {
      ok: false,
      error: getAuthCodeIssueAttemptsExceededMessage({
        flow: "signup",
        channel: "email",
        english,
      }),
    };
  }

  if (phoneInitialAttempts >= AUTH_CODE_MAX_ATTEMPTS) {
    return {
      ok: false,
      error: getAuthCodeIssueAttemptsExceededMessage({
        flow: "signup",
        channel: "phone",
        english,
      }),
    };
  }

  // Signup codes only; other flows keep their own codes.
  await db.authVerificationCode.deleteMany({
    where: {
      purpose: { in: [AuthCodePurpose.SIGNUP_EMAIL, AuthCodePurpose.SIGNUP_PHONE] },
      target: {
        in: savesPhone ? [normalizedEmail, normalizedPhone] : [normalizedEmail],
      },
    },
  });

  await db.authEnrollment.deleteMany({
    where: {
      OR: [{ email: normalizedEmail }, ...(savesPhone ? [{ phone: normalizedPhone }] : [])],
    },
  });

  const enrollment = await db.authEnrollment.create({
    data: {
      name: parsed.data.name.trim(),
      email: normalizedEmail,
      // The column is required and unique, so fill it with a value that is
      // nobody's phone. The verified times say which contacts count.
      phone: savesPhone ? normalizedPhone : `unconfirmed:${randomUUID()}`,
      organizationName: parsed.data.organizationName.trim(),
      locale,
      passwordHash: hashPassword(parsed.data.password),
      emailVerifiedAt: confirmed.email ? new Date() : null,
      phoneVerifiedAt: confirmed.phone ? new Date() : null,
      expiresAt: addMinutes(new Date(), SIGNUP_ENROLLMENT_TTL_MINUTES),
    },
  });

  if (confirmed.email) {
    return {
      ok: true,
      step: "verify",
      enrollmentId: enrollment.id,
      requiresVerificationCodes: false,
      requiresEmailCode: false,
      requiresPhoneCode: false,
      savesPhone,
      verificationPreview: buildVerificationPreview({
        email: normalizedEmail,
        phone: normalizedPhone,
      }),
    };
  }

  let emailCode: string;
  let phoneCode: string | undefined;
  try {
    [emailCode, phoneCode] = await Promise.all([
      issueAuthCode({
        purpose: AuthCodePurpose.SIGNUP_EMAIL,
        channel: AuthCodeChannel.EMAIL,
        target: normalizedEmail,
        enrollmentId: enrollment.id,
        initialAttempts: emailInitialAttempts,
      }),
      requiresPhoneCode
        ? issueAuthCode({
            purpose: AuthCodePurpose.SIGNUP_PHONE,
            channel: AuthCodeChannel.PHONE,
            target: normalizedPhone,
            enrollmentId: enrollment.id,
            initialAttempts: phoneInitialAttempts,
          })
        : undefined,
    ]);
  } catch (error) {
    if (isAuthCodeIssueAttemptsExceededError(error)) {
      return {
        ok: false,
        error: getAuthCodeIssueAttemptsExceededMessage({
          flow: "signup",
          english,
        }),
      };
    }
    throw error;
  }

  const emailDelivery = await sendSignupEmailCode({
    email: normalizedEmail,
    code: emailCode,
    organizationName: enrollment.organizationName,
    english,
  }).catch((error) => {
    console.error("[auth] failed to send signup verification email", error);
    return {
      sent: false as const,
      reason: "send_failed" as const,
      sender: getSystemMailSenderEmail(),
    };
  });
  const forceCodePreview = shouldForceVerificationCodePreview();
  const canExposeCodePreview = canExposeVerificationCodePreview();
  if (!emailDelivery?.sent && !canExposeCodePreview) {
    // Nobody can read this code, so drop the signup. Its codes stay, detached,
    // until they expire: they carry the wrong-code count into the next start.
    await db.$transaction(async (tx) => {
      await tx.authVerificationCode.updateMany({
        where: { enrollmentId: enrollment.id },
        data: { enrollmentId: null },
      });
      await tx.authEnrollment.deleteMany({ where: { id: enrollment.id } });
    });
    return {
      ok: false,
      error: english
        ? "The verification email could not be sent. Please start signup again later."
        : "验证码邮件没有发出去，请稍后重新开始注册。",
    };
  }

  return {
    ok: true,
    step: "verify",
    enrollmentId: enrollment.id,
    requiresVerificationCodes: true,
    requiresEmailCode: true,
    requiresPhoneCode,
    savesPhone,
    verificationPreview: buildVerificationPreview({
      email: normalizedEmail,
      emailCode:
        canExposeCodePreview && (!emailDelivery?.sent || forceCodePreview)
          ? emailCode
          : undefined,
      phone: normalizedPhone,
      phoneCode: canExposeCodePreview ? phoneCode : undefined,
    }),
  };
}

export async function completeTrialSignupVerificationAction(
  input: z.infer<typeof completeSignupSchema>,
) {
  const cookieStore = await cookies();
  const inputLocale = resolveActionInputLocale(input);
  let english = inputLocale === "en-US";
  const parsed = completeSignupSchema.safeParse(input);

  if (!parsed.success) {
    return {
      ok: false,
      error: english ? "Please complete required signup information" : "请完成注册必填信息",
    };
  }

  const enrollment = await db.authEnrollment.findUnique({
    where: { id: parsed.data.enrollmentId },
  });

  if (!enrollment) {
    return {
      ok: false,
      error: english ? "The signup session expired. Please start again." : "注册会话已过期，请重新开始。",
    };
  }

  const enrollmentLocale = resolveUiLocale(enrollment.locale ?? inputLocale);
  english = enrollmentLocale === "en-US";

  if (enrollment.expiresAt.getTime() < Date.now()) {
    await db.authEnrollment.delete({
      where: { id: enrollment.id },
    });
    return {
      ok: false,
      error: english ? "The signup verification expired. Please start again." : "注册验证已过期，请重新开始。",
    };
  }

  const started = {
    email: Boolean(enrollment.emailVerifiedAt),
    phone: Boolean(enrollment.phoneVerifiedAt),
  };
  // Null when signup started with only the email confirmed. The enrollment then
  // holds no phone, so use this instead of `enrollment.phone` from here on.
  const phone = started.email && !started.phone ? null : enrollment.phone;

  const deploymentConfig = resolveDeploymentEntryConfig();
  if (
    (!deploymentConfig.selfServeSignupEnabled || !canSelfCreateOrganization()) &&
    !(await hasAllowedInviteMembership({
      cookieStore,
      email: enrollment.email,
      phone,
    }))
  ) {
    return {
      ok: false as const,
      error: english
        ? "This invitation is no longer valid for this deployment."
        : "该邀请已失效，无法进入当前部署。",
    };
  }

  const confirmed = readConfirmedSignupContacts({
    cookieStore,
    email: enrollment.email,
    phone,
  });
  // The start step decided what to ask for and what to store from the provider
  // sign-in of that moment. If it has lapsed or was replaced by one that
  // confirms something else, those decisions no longer hold: start over.
  if (started.email !== confirmed.email || started.phone !== confirmed.phone) {
    return {
      ok: false,
      error: english ? "The signup session expired. Please start again." : "注册会话已过期，请重新开始。",
    };
  }
  const invitePrefill = readDingTalkInvitePrefillContext({ cookieStore });
  const normalizedSignupTitle =
    parsed.data.title?.trim() || invitePrefill?.title?.trim() || null;

  const emailCodeParsed = codeSchema.safeParse(parsed.data.emailCode ?? "");
  const phoneCodeParsed = codeSchema.safeParse(parsed.data.phoneCode ?? "");

  if (
    !confirmed.email &&
    (!emailCodeParsed.success || (!confirmed.phone && !phoneCodeParsed.success))
  ) {
    return {
      ok: false,
      error: confirmed.phone
        ? english ? "Please enter the email verification code" : "请填写邮箱验证码"
        : english ? "Please enter both verification codes" : "请完整填写邮箱和手机验证码",
    };
  }

  if (!confirmed.email) {
    const emailResult = await verifyAuthCode({
      purpose: AuthCodePurpose.SIGNUP_EMAIL,
      target: enrollment.email,
      code: emailCodeParsed.data!,
      enrollmentId: enrollment.id,
    });
    if (!emailResult.ok) {
      return {
        ok: false,
        error: getSignupCodeError({
          reason: emailResult.reason,
          channel: "email",
          english,
        }),
      };
    }
  }

  if (phone && !confirmed.phone) {
    const phoneResult = await verifyAuthCode({
      purpose: AuthCodePurpose.SIGNUP_PHONE,
      target: phone,
      code: phoneCodeParsed.data!,
      enrollmentId: enrollment.id,
    });
    if (!phoneResult.ok) {
      return {
        ok: false,
        error: getSignupCodeError({
          reason: phoneResult.reason,
          channel: "phone",
          english,
        }),
      };
    }
  }

  // The email, and the phone unless it is null, are verified from here on, so
  // these answers only reach the person who controls them.
  const saved = await saveSignupAccount({
    email: enrollment.email,
    name: enrollment.name,
    passwordHash: enrollment.passwordHash,
    verifiedPhone: phone,
  }, normalizedSignupTitle);
  if (saved.status === "phone_in_use") {
    return {
      ok: false,
      error: english ? "This phone number is already attached to another account." : "这个手机号已经绑定到另一个账号。",
    };
  }
  if (saved.status === "account_exists") {
    return {
      ok: false,
      error: english
        ? "This account is already set up. Please sign in, or ask your administrator to reset the password."
        : "这个账号已经设置完成，请直接登录；忘记密码请联系管理员重置。",
    };
  }
  const savedUser = saved.user;

  // A COOKIE IS NOT AN INVITE, even a signed one. The workspace id in the
  // prefill originates in the OAuth start URL's query parameters, so whoever
  // began the flow chose it; signing proves only that WE serialised it, never
  // that the person completing signup was invited to that workspace. Joining
  // is therefore gated on a real Membership row for this identity —
  // `hasAllowedInviteMembership`, the check this file already contained and
  // which this path did not call. Previously a workspace id named in an
  // unauthenticated cookie was upserted straight to ACTIVE MEMBER, and the
  // only obstacle was knowing a valid workspace id.
  const invitedWorkspaceId =
    (confirmed.email || confirmed.phone) &&
    invitePrefill?.invitedWorkspaceId &&
    (await hasAllowedInviteMembership({
      cookieStore,
      email: enrollment.email,
      phone,
    }))
      ? invitePrefill.invitedWorkspaceId
      : null;
  // Null until a workspace is actually settled on. The self-serve fallback below
  // is keyed on THIS VALUE rather than on whether an invite id was carried in:
  // the invited branch can be entered and then decline — a membership found
  // revoked is not an invite — and a separate flag could disagree with the value
  // it is supposed to describe.
  let workspaceIdForSession: string | null = null;
  let invitationHandled = false;
  let redirectTo = "/setup?onboarding=trial";

  if (invitedWorkspaceId) {
    const invitedWorkspace = await db.workspace.findUnique({
      where: { id: invitedWorkspaceId },
      select: {
        personalOwnerUserId: true,
        id: true,
        slug: true,
        systemKey: true,
      },
    });

    if (
      !invitedWorkspace ||
      invitedWorkspace.personalOwnerUserId != null ||
      !isWorkspaceAllowedForDeployment(invitedWorkspace, deploymentConfig)
    ) {
      return {
        ok: false,
        error: english
          ? "The invite workspace is no longer available. Ask your teammate to resend the invite."
          : "邀请对应的组织已不可用，请让同事重新发送邀请。",
      };
    }

    const existingMembership = await db.membership.findUnique({
      where: {
        workspaceId_userId: {
          workspaceId: invitedWorkspace.id,
          userId: savedUser.id,
        },
      },
      select: {
        role: true,
        title: true,
        persona: true,
        // Read the CURRENT status. hasAllowedInviteMembership matched by email
        // or phone, which is not necessarily the row this write targets, and it
        // ran before this point in any case.
        status: true,
      },
    });

    const invitedMembershipTitle =
      normalizedSignupTitle || existingMembership?.title?.trim() || null;
    const invitedMembershipPersona =
      existingMembership?.persona?.trim() ||
      invitedMembershipTitle ||
      null;

    // A REVOKED MEMBERSHIP IS NOT AN INVITE.
    //
    // hasAllowedInviteMembership established that SOME non-inactive membership
    // exists for this email or phone. It did not establish that THIS row is
    // live, and it ran before this point. An INACTIVE row is somebody having
    // been removed from the workspace, so signup must not carry them back in —
    // it declines the join and falls through to the self-serve path below,
    // exactly as it does for a user who was never invited.
    if (existingMembership?.status !== MembershipStatus.INACTIVE) {
      invitationHandled = true;
      await db.membership.upsert({
        where: {
          workspaceId_userId: {
            workspaceId: invitedWorkspace.id,
            userId: savedUser.id,
          },
        },
        create: {
          workspaceId: invitedWorkspace.id,
          userId: savedUser.id,
          role: existingMembership?.role ?? WorkspaceRole.MEMBER,
          status: MembershipStatus.INVITED,
          ...(invitedMembershipTitle ? { title: invitedMembershipTitle } : {}),
          ...(invitedMembershipPersona ? { persona: invitedMembershipPersona } : {}),
        },
        update: {
          role: existingMembership?.role ?? WorkspaceRole.MEMBER,
          // STATUS IS DELIBERATELY ABSENT FROM THIS BRANCH.
          //
          // It used to be `status: ACTIVE` unconditionally, which is what made
          // a revoke landing between the read above and this write come back
          // ACTIVE. An upsert cannot express a conditional update, so the
          // transition is done by the guarded statement below instead and this
          // branch is left unable to resurrect anything.
          ...(invitedMembershipTitle && !existingMembership?.title
            ? { title: invitedMembershipTitle }
            : {}),
          ...(invitedMembershipPersona && !existingMembership?.persona
            ? { persona: invitedMembershipPersona }
            : {}),
        },
      });

      const resultingMembership = await activateMembershipIfInvited({
        workspaceId: invitedWorkspace.id,
        userId: savedUser.id,
      });
      if (resultingMembership?.status === MembershipStatus.ACTIVE) {
        workspaceIdForSession = invitedWorkspace.id;
        redirectTo = externalMemberPostLoginPath(resultingMembership, resolveDeploymentPostLoginPath("/dashboard", deploymentConfig));
      }
    }
  }

  if (!workspaceIdForSession && !invitationHandled) {
    // Recheck after invite resolution: an invitation may have been revoked since
    // the entry check. It must never turn into permission to create a workspace.
    if (!canSelfCreateOrganization() || !deploymentConfig.selfServeSignupEnabled) {
      return { ok: false as const, error: english
        ? "Organization creation requires platform approval. Ask an administrator for a valid invitation."
        : "组织创建需要平台审核。请联系管理员获取有效邀请。" };
    }
    const { workspace } = await createSelfServeTrialOrganization({
      user: {
        id: savedUser.id,
        email: savedUser.email,
        name: savedUser.name,
        title: savedUser.title,
      },
      organizationName: enrollment.organizationName,
      locale: enrollmentLocale,
    }).catch(async (error) => {
      await releaseSignupAccount(saved).catch((releaseError) => {
        // The error itself can quote stored values, so log only its code.
        console.error("[auth] could not reopen signup after workspace creation failed", {
          userId: savedUser.id,
          code: releaseError instanceof Prisma.PrismaClientKnownRequestError ? releaseError.code : "unknown",
        });
      });
      throw error;
    });
    workspaceIdForSession = workspace.id;
  }

  if (invitationHandled && !workspaceIdForSession) {
    // Signup is a public verified-identity flow and can be started from a
    // browser that already has a session. When the invite remains pending, do
    // not leave that prior session available to resolve workspace access.
    await clearSession();
  } else {
    await createSession({
      userId: savedUser.id,
      email: savedUser.email,
      workspaceId: workspaceIdForSession,
      sourcePage: "/login",
      providerType: AUTH_SESSION_PROVIDER_TYPES.VERIFIED_SIGNUP,
    });
  }

  cookieStore.set(UI_LOCALE_COOKIE, enrollmentLocale, {
    httpOnly: false,
    sameSite: "lax",
    path: "/",
  });

  await db.authEnrollment.delete({
    where: { id: enrollment.id },
  });
  cookieStore.delete(PUBLIC_OAUTH_SIGNUP_PREFILL_COOKIE);

  return {
    ok: true,
    workspaceId: workspaceIdForSession,
    redirectTo: invitationHandled && !workspaceIdForSession ? "/invite-pending" : redirectTo,
    invitationPending: invitationHandled && !workspaceIdForSession,
  };
}

export async function passwordLoginAction(input: z.infer<typeof passwordLoginSchema>, callback?: string) {
  const locale = resolveActionInputLocale(input);
  const english = locale === "en-US";
  const parsed = passwordLoginSchema.safeParse(input);

  if (!parsed.success) {
    return {
      ok: false,
      error: english ? "Please enter your email or phone and password" : "请输入邮箱或手机号，以及密码",
    };
  }

  // Enumeration resistance: an unauthenticated caller must not be able to
  // distinguish "no such account" / "account exists but has no password" /
  // "wrong password". All three return one generic credential error.
  const invalidCredentials = {
    ok: false as const,
    error: english
      ? "Incorrect email/phone or password."
      : "邮箱/手机号或密码不正确。",
  };

  const temporarilyUnavailable = {
    ok: false as const,
    error: english
      ? "Unable to sign in right now. Please try again later."
      : "当前无法完成登录，请稍后再试。",
  };

  const identifier = parsed.data.identifier;
  let lock: Awaited<ReturnType<typeof getLoginLockStatus>>;
  try {
    // Durable per-identifier rate limit. Checked for ANY identifier (existent
    // or not) so the lockout cannot be used to probe which accounts exist.
    lock = await getLoginLockStatus(identifier);
  } catch {
    return temporarilyUnavailable;
  }

  if (lock.locked) {
    return {
      ok: false as const,
      error: english
        ? "Too many attempts. Please try again later."
        : "尝试次数过多，请稍后再试。",
    };
  }

  let user: Awaited<ReturnType<typeof findUserByIdentifier>>;
  try {
    user = await findUserByIdentifier(identifier);
  } catch {
    return temporarilyUnavailable;
  }

  const deploymentMemberships = user
    ? getSelectableDeploymentMemberships(user.memberships)
    : [];
  if (
    !user ||
    deploymentMemberships.length === 0 ||
    !user.passwordHash ||
    !verifyPassword(parsed.data.password, user.passwordHash)
  ) {
    await recordFailedLogin(identifier);
    return invalidCredentials;
  }

  await clearFailedLogins(identifier);
  return finalizeLoginForUser(
    {
      ...user,
      memberships: deploymentMemberships,
    },
    "/login",
    AUTH_SESSION_PROVIDER_TYPES.PASSWORD,
    locale,
    callback,
  );
}

export async function requestPhoneLoginCodeAction(
  input: z.infer<typeof requestPhoneLoginCodeSchema>,
) {
  const locale = resolveActionInputLocale(input);
  const english = locale === "en-US";
  const parsed = requestPhoneLoginCodeSchema.safeParse(input);

  if (!parsed.success) {
    return {
      ok: false,
      error: english ? "Please enter your phone number" : "请输入手机号",
    };
  }

  const normalizedPhone = normalizePhoneNumber(parsed.data.phone);
  if (!normalizedPhone) {
    return {
      ok: false,
      error: english ? "Please enter a valid phone number" : "请输入有效的手机号",
    };
  }

  const user = await db.user.findFirst({
    where: { phone: normalizedPhone },
    include: {
      memberships: {
        where: {
          status: {
            not: MembershipStatus.INACTIVE,
          },
        },
        include: {
          workspace: true,
        },
      },
    },
  });

  const deploymentMemberships = user
    ? getSelectableDeploymentMemberships(user.memberships)
    : [];
  if (!user || deploymentMemberships.length === 0) {
    return {
      ok: false,
      error: english
        ? "This phone number is not attached to an active organization account."
        : "这个手机号当前没有绑定可进入的组织账号。",
    };
  }

  if (!user.phoneVerifiedAt) {
    return {
      ok: false,
      error: english
        ? "This phone number has not finished verification yet."
        : "这个手机号还没有完成验证。",
    };
  }

  let code: string;
  try {
    code = await issueAuthCode({
      purpose: AuthCodePurpose.LOGIN_PHONE,
      channel: AuthCodeChannel.PHONE,
      target: normalizedPhone,
      userId: user.id,
    });
  } catch (error) {
    if (isAuthCodeIssueAttemptsExceededError(error)) {
      return {
        ok: false,
        error: getAuthCodeIssueAttemptsExceededMessage({
          flow: "login",
          english,
        }),
      };
    }
    throw error;
  }

  return {
    ok: true,
    phone: normalizedPhone,
    verificationPreview: buildVerificationPreview({
      email: user.email,
      phone: normalizedPhone,
      phoneCode: canExposeVerificationCodePreview() ? code : undefined,
    }),
  };
}

export async function beginPublicPhoneEntryAction(
  input: z.infer<typeof requestPhoneLoginCodeSchema>,
) {
  const locale = resolveActionInputLocale(input);
  const english = locale === "en-US";
  const parsed = requestPhoneLoginCodeSchema.safeParse(input);

  if (!parsed.success) {
    return {
      ok: false as const,
      error: english ? "Please enter your phone number" : "请输入手机号",
    };
  }

  const normalizedPhone = normalizePhoneNumber(parsed.data.phone);
  if (!normalizedPhone) {
    return {
      ok: false as const,
      error: english ? "Please enter a valid phone number" : "请输入有效的手机号",
    };
  }

  const user = await db.user.findFirst({
    where: { phone: normalizedPhone },
    include: {
      memberships: {
        where: {
          status: {
            not: MembershipStatus.INACTIVE,
          },
        },
        include: {
          workspace: true,
        },
      },
    },
  });

  const deploymentConfig = resolveDeploymentEntryConfig();
  const deploymentMemberships = user
    ? getSelectableDeploymentMemberships(user.memberships)
    : [];
  if (
    !user ||
    deploymentMemberships.length === 0 ||
    !user.phoneVerifiedAt
  ) {
    if (!deploymentConfig.selfServeSignupEnabled) {
      return {
        ok: false as const,
        error: english
          ? "This deployment accepts existing invited members only."
          : "当前部署仅允许已有受邀成员登录。",
      };
    }

    return {
      ok: true as const,
      mode: "signup" as const,
      phone: normalizedPhone,
      signupHref: `/login?tab=signup&phone=${encodeURIComponent(normalizedPhone)}`,
    };
  }

  let code: string;
  try {
    code = await issueAuthCode({
      purpose: AuthCodePurpose.LOGIN_PHONE,
      channel: AuthCodeChannel.PHONE,
      target: normalizedPhone,
      userId: user.id,
    });
  } catch (error) {
    if (isAuthCodeIssueAttemptsExceededError(error)) {
      return {
        ok: false as const,
        error: getAuthCodeIssueAttemptsExceededMessage({
          flow: "login",
          english,
        }),
      };
    }
    throw error;
  }

  return {
    ok: true as const,
    mode: "login" as const,
    phone: normalizedPhone,
    verificationPreview: buildVerificationPreview({
      email: user.email,
      phone: normalizedPhone,
      phoneCode: canExposeVerificationCodePreview() ? code : undefined,
    }),
  };
}

export async function loginWithPhoneCodeAction(
  input: z.infer<typeof phoneCodeLoginSchema>,
  callback?: string,
) {
  const locale = resolveActionInputLocale(input);
  const english = locale === "en-US";
  const parsed = phoneCodeLoginSchema.safeParse(input);

  if (!parsed.success) {
    return {
      ok: false,
      error: english ? "Please enter your phone and verification code" : "请输入手机号和验证码",
    };
  }

  const normalizedPhone = normalizePhoneNumber(parsed.data.phone);
  if (!normalizedPhone) {
    return {
      ok: false,
      error: english ? "Please enter a valid phone number" : "请输入有效的手机号",
    };
  }

  const user = await db.user.findFirst({
    where: { phone: normalizedPhone },
    include: {
      memberships: {
        where: {
          status: {
            not: MembershipStatus.INACTIVE,
          },
        },
        orderBy: {
          createdAt: "asc",
        },
        include: {
          workspace: true,
        },
      },
    },
  });

  const deploymentMemberships = user
    ? getSelectableDeploymentMemberships(user.memberships)
    : [];
  if (!user || deploymentMemberships.length === 0) {
    return {
      ok: false,
      error: english ? "This phone number does not match an active organization account." : "这个手机号当前没有匹配到可进入的组织账号。",
    };
  }

  const verification = await verifyAuthCode({
    purpose: AuthCodePurpose.LOGIN_PHONE,
    target: normalizedPhone,
    code: parsed.data.code,
    userId: user.id,
  });

  if (!verification.ok) {
    return {
      ok: false,
      error:
        verification.reason === "expired"
          ? english
            ? "The login verification code expired. Request a new code."
            : "登录验证码已过期，请重新获取。"
          : verification.reason === "attempts_exceeded"
            ? english
              ? "Too many login verification attempts. Request a new code."
              : "登录验证码尝试次数过多，请重新获取。"
          : english
            ? "The login verification code is incorrect."
            : "登录验证码不正确。",
    };
  }

  return finalizeLoginForUser(user, "/login", AUTH_SESSION_PROVIDER_TYPES.PHONE_CODE, locale, callback);
}

export async function completeFirstLoginIdentityCompletionAction(
  input: z.infer<typeof firstLoginIdentityCompletionSchema>,
  callback?: string,
) {
  const cookieStore = await cookies();
  const locale = resolveActionInputLocale(input);
  const english = locale === "en-US";
  const parsed = firstLoginIdentityCompletionSchema.safeParse(input);
  const activeWorkspaceId = cookieStore.get(ACTIVE_WORKSPACE_COOKIE)?.value;

  if (!parsed.success) {
    return {
      ok: false,
      error:
        resolveAuthValidationIssueMessage(locale, parsed.error.issues[0]?.message) ??
        (english ? "Please complete required fields." : "请完成必填项。"),
    };
  }

  const sessionUser = await requireCurrentUser();
  const user = await db.user.findUnique({
    where: { id: sessionUser.id },
    omit: { passwordHash: true },
    include: {
      memberships: {
        where: {
          status: {
            not: MembershipStatus.INACTIVE,
          },
        },
        orderBy: {
          createdAt: "asc",
        },
        include: {
          workspace: true,
        },
      },
    },
  });

  const deploymentMemberships = user
    ? getSelectableDeploymentMemberships(user.memberships)
    : [];
  if (!user || deploymentMemberships.length === 0) {
    return {
      ok: false,
      error: english ? "Current account has no active workspace membership." : "当前账号没有可进入的工作区成员关系。",
    };
  }

  const hasPendingIdentitySetupCookie = Boolean(
    cookieStore.get(FIRST_LOGIN_IDENTITY_SETUP_COOKIE)?.value,
  );
  const existingNormalizedEmail = normalizeEmailAddress(user.email ?? "");
  const existingNormalizedPhone = normalizePhoneNumber(user.phone ?? "");
  const requiresEmailCompletion = !existingNormalizedEmail;
  const requiresPhoneCompletion = !existingNormalizedPhone;
  const requiresPasswordSetup = !(await userHasPassword(user.id));
  const normalizedInputEmail = normalizeEmailAddress(parsed.data.email ?? "");
  const normalizedInputPhone = normalizePhoneNumber(parsed.data.phone ?? "");

  if (!hasPendingIdentitySetupCookie) {
    const membership = resolvePreferredMembership(
      deploymentMemberships,
      activeWorkspaceId,
    );
    if (!membership) {
      return {
        ok: false,
        error: english ? "Unable to resolve active workspace." : "无法确定当前工作区。",
      };
    }
    return {
      ok: true,
      redirectTo: externalMemberPostLoginPath(membership, resolveLoginCallbackDestination(
        resolveDeploymentPostLoginPath(resolvePostLoginRedirectPath(membership)),
        callback,
      )),
    };
  }

  if (!requiresEmailCompletion && !requiresPhoneCompletion && !requiresPasswordSetup) {
    cookieStore.delete(FIRST_LOGIN_IDENTITY_SETUP_COOKIE);
    const membership = resolvePreferredMembership(
      deploymentMemberships,
      activeWorkspaceId,
    );
    if (!membership) {
      return {
        ok: false,
        error: english ? "Unable to resolve active workspace." : "无法确定当前工作区。",
      };
    }
    return {
      ok: true,
      redirectTo: externalMemberPostLoginPath(membership, resolveLoginCallbackDestination(
        resolveDeploymentPostLoginPath(resolvePostLoginRedirectPath(membership)),
        callback,
      )),
    };
  }

  if (requiresEmailCompletion && !normalizedInputEmail) {
    return {
      ok: false,
      error: english ? "Please enter a valid email address." : "请输入有效邮箱地址。",
    };
  }

  if (requiresPhoneCompletion && !normalizedInputPhone) {
    return {
      ok: false,
      error: english ? "Please enter a valid phone number." : "请输入有效手机号。",
    };
  }

  if (requiresPasswordSetup) {
    const passwordParsed = passwordSchema.safeParse(parsed.data.password);
    if (!passwordParsed.success || parsed.data.password !== parsed.data.confirmPassword) {
      return {
        ok: false,
        error: english
          ? "Please set and confirm a valid password."
          : "请设置并确认有效密码。",
      };
    }
  }

  try {
    const completed = await db.$transaction(async (tx) => {
      // The checks above ran before this write. Look again on the locked row:
      // a sign-in detail or first password set in the meantime is kept, and the
      // person signs in again. Unchanged also means a missing one is still missing.
      const [current] = await tx.$queryRaw<Array<{ email: string; phone: string | null; established: number | bigint }>>`
        SELECT email, phone, (passwordHash IS NOT NULL OR passwordSetAt IS NOT NULL) AS established
        FROM User WHERE id = ${user.id} FOR UPDATE`;
      if (
        !current || current.email !== user.email || current.phone !== user.phone ||
        (requiresPasswordSetup && Number(current.established))
      ) {
        return false;
      }
      await tx.user.update({
        where: { id: user.id },
        data: {
          ...(requiresEmailCompletion ? { email: normalizedInputEmail } : {}),
          ...(requiresPhoneCompletion ? { phone: normalizedInputPhone } : {}),
          ...(requiresPasswordSetup && parsed.data.password
            ? {
                passwordHash: hashPassword(parsed.data.password),
                passwordSetAt: new Date(),
              }
            : {}),
        },
      });
      return true;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
    if (!completed) {
      return {
        ok: false,
        error: english
          ? "Account details changed. Please sign in again."
          : "账号信息已更新，请重新登录。",
      };
    }
  } catch (error) {
    const message =
      error instanceof Error ? error.message : String(error);
    if (message.includes("Unique constraint")) {
      return {
        ok: false,
        error: english
          ? "Email or phone is already used by another account."
          : "邮箱或手机号已被其他账号占用。",
      };
    }
    return {
      ok: false,
      error: english ? "Failed to update identity profile." : "更新身份资料失败。",
    };
  }

  cookieStore.delete(FIRST_LOGIN_IDENTITY_SETUP_COOKIE);

  const membership = resolvePreferredMembership(
    deploymentMemberships,
    activeWorkspaceId,
  );
  if (!membership) {
    return {
      ok: false,
      error: english ? "Unable to resolve active workspace." : "无法确定当前工作区。",
    };
  }

  return {
    ok: true,
    redirectTo: externalMemberPostLoginPath(membership, resolveLoginCallbackDestination(
      resolveDeploymentPostLoginPath(resolvePostLoginRedirectPath(membership)),
      callback,
    )),
  };
}

export async function selectLoginWorkspaceAction(
  input: z.infer<typeof loginWorkspaceSelectionSchema>,
  callback?: string,
) {
  const parsed = loginWorkspaceSelectionSchema.safeParse(input);
  const english = resolveActionInputLocale(parsed.success ? parsed.data : input) === "en-US";
  if (!parsed.success) {
    return {
      ok: false,
      error: english ? "Please choose an organization." : "请选择要进入的组织。",
    };
  }

  const user = await requireCurrentUser();
  const membership = await db.membership.findUnique({
    where: {
      workspaceId_userId: {
        workspaceId: parsed.data.workspaceId,
        userId: user.id,
      },
    },
    include: {
      workspace: true,
    },
  });

  if (
    !membership ||
    membership.status === MembershipStatus.INACTIVE ||
    !isWorkspaceAllowedForDeployment(membership.workspace)
  ) {
    return {
      ok: false,
      error: english ? "The selected organization is unavailable." : "选择的组织当前不可用。",
    };
  }

  let selectedMembership = membership;
  if (membership.status === MembershipStatus.INVITED) {
    const resultingMembership = await activateMembershipIfInvited({
      workspaceId: parsed.data.workspaceId,
      userId: user.id,
    });
    if (!resultingMembership) {
      return {
        ok: false,
        error: english ? "The selected organization is unavailable." : "选择的组织当前不可用。",
      };
    }
    if (resultingMembership.status === MembershipStatus.INVITED) {
      return { ok: true, redirectTo: "/invite-pending", invitationPending: true };
    }
    if (resultingMembership.status !== MembershipStatus.ACTIVE) {
      return {
        ok: false,
        error: english ? "The selected organization is unavailable." : "选择的组织当前不可用。",
      };
    }
    selectedMembership = { ...membership, status: resultingMembership.status };
  }

  await setActiveWorkspace(parsed.data.workspaceId);

  const requiresIdentityCompletion = externalScopeOf(selectedMembership) === null &&
    shouldRequireFirstLoginIdentityCompletion({ ...user, hasPassword: await userHasPassword(user.id) });
  const redirectTo = externalMemberPostLoginPath(selectedMembership, resolveLoginCallbackDestination(
    requiresIdentityCompletion
      ? FIRST_LOGIN_IDENTITY_SETUP_PATH
      : resolveDeploymentPostLoginPath(resolvePostLoginRedirectPath(selectedMembership)),
    callback,
  ));

  return {
    ok: true,
    redirectTo,
    invitationPending: false,
  };
}

export async function logoutAction() {
  await clearSession();
  return { ok: true };
}
