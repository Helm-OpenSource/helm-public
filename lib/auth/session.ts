import { WORKSPACE_REQUEST_PATH_HEADER, withLoginCallback } from "@/lib/auth/login-callback";
import { isSessionProviderAllowed } from "@/lib/auth/email-entry-policy";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { createHash, randomUUID } from "node:crypto";
import { AccessState, ActorType, MembershipStatus, WorkspaceRole, WorkspaceStatus, Prisma } from "@prisma/client";
import { AUTH_SESSION_PROVIDER_TYPES, type AuthSessionProviderType } from "@/lib/auth/provider-seam";
import {
  hasAuthSessionMissingSourcePage,
  hasAuthSessionMissingWorkspaceSwitchMarker,
  hasAuthSessionProviderSourceMismatch,
  hasAuthSessionWorkspaceMembershipMismatch,
  isAuthSessionStale,
} from "@/lib/auth/session-governance";
import {
  filterDeploymentMemberships,
  isWorkspaceAllowedForDeployment,
  resolveDeploymentEntryConfig,
} from "@/lib/auth/deployment-entry";
import {
  ACTIVE_WORKSPACE_COOKIE,
  FIRST_LOGIN_IDENTITY_SETUP_COOKIE,
  LEGACY_SESSION_COOKIE,
  SESSION_ID_COOKIE,
} from "@/lib/auth/session-cookies";
import { safeWriteAuditLog, writeAuditLog } from "@/lib/audit";
import {
  externalLandingPath,
  externalScopeOf,
  mayUseExternalSurface,
  type ExternalMemberScope,
} from "@/lib/auth/external-member-scope";
import { mayManageMember } from "@/lib/auth/member-authority";
import { isWriteConflictError, runWithWriteConflictRetry } from "@/lib/db/conflict-aware-write";
import { ensureWorkspaceCommercialFoundation, syncWorkspaceAccessState } from "@/lib/billing/foundation";
import { db } from "@/lib/db";
import { safeParseJson } from "@/lib/utils";
import { parseWorkspaceFeatureFlags } from "@/lib/workspace-ops";

const AUTH_SESSION_TTL_DAYS = 14;
// AuthSession.userAgent uses MySQL's default String capacity (VARCHAR(191)).
// Request metadata must not prevent an otherwise valid login or rotation.
const AUTH_SESSION_USER_AGENT_MAX_LENGTH = 191;

export { ACTIVE_WORKSPACE_COOKIE, SESSION_ID_COOKIE } from "@/lib/auth/session-cookies";
export const AUTH_SESSION_SCOPE_REVOKED_AUDIT_ACTION = "AUTH_SESSION_SCOPE_REVOKED";
export const AUTH_SESSION_WORKSPACE_REALIGNED_AUDIT_ACTION = "AUTH_SESSION_WORKSPACE_REALIGNED";
export const AUTH_SESSION_REVOKE_SCOPES = {
  STALE_ACTIVE: "STALE_ACTIVE",
  LEGACY_PROVIDER: "LEGACY_PROVIDER",
  MISSING_SOURCE_PAGE: "MISSING_SOURCE_PAGE",
  MISSING_WORKSPACE_SWITCH_MARKER: "MISSING_WORKSPACE_SWITCH_MARKER",
  PROVIDER_SOURCE_MISMATCH: "PROVIDER_SOURCE_MISMATCH",
  WORKSPACE_MEMBERSHIP_MISMATCH: "WORKSPACE_MEMBERSHIP_MISMATCH",
  OTHER_ACTIVE: "OTHER_ACTIVE",
} as const;

export type AuthSessionRevokeScope =
  (typeof AUTH_SESSION_REVOKE_SCOPES)[keyof typeof AUTH_SESSION_REVOKE_SCOPES];

type AuthSessionScopeReviewRecord = {
  id: string;
  activeWorkspaceId: string | null;
  sourcePage: string | null;
  providerType: string | null;
  lastSeenAt: Date;
  lastWorkspaceSwitchAt: Date | null;
  user: {
    memberships: Array<{
      workspaceId: string;
      status: MembershipStatus;
    }>;
  };
};

export type AuthSessionRevokeScopePreviewItem = {
  scope: AuthSessionRevokeScope;
  eligibleSessionCount: number;
  currentSessionProtected: boolean;
};

export type AuthSessionRevokeScopeExecutionDeltaItem = {
  scope: AuthSessionRevokeScope;
  liveEligibleSessionCount: number;
  currentSessionProtected: boolean;
  lastExecutedAt: Date | null;
  lastExecutedEligibleSessionCount: number | null;
  lastExecutedRevokedSessionCount: number | null;
  lastExecutionShortfallCount: number | null;
  previewEligibleDeltaCount: number | null;
};

export const AUTH_SESSION_REVOKE_CONSISTENCY_STATUSES = {
  CLEAR: "CLEAR",
  REVIEW_ONLY: "REVIEW_ONLY",
  REVOCABLE: "REVOCABLE",
  DRIFT: "DRIFT",
} as const;

export type AuthSessionRevokeConsistencyStatus =
  (typeof AUTH_SESSION_REVOKE_CONSISTENCY_STATUSES)[keyof typeof AUTH_SESSION_REVOKE_CONSISTENCY_STATUSES];

export type AuthSessionRevokeConsistencyItem = {
  scope: AuthSessionRevokeScope;
  status: AuthSessionRevokeConsistencyStatus;
  liveEligibleSessionCount: number;
  currentSessionProtected: boolean;
  lastExecutedAt: Date | null;
  previewEligibleDeltaCount: number | null;
  lastExecutionShortfallCount: number | null;
};

type AuthSessionScopedRevokeAuditRow = {
  createdAt: Date;
  payload: string | null;
};

function buildSessionExpiry(from = new Date()) {
  return new Date(from.getTime() + AUTH_SESSION_TTL_DAYS * 24 * 60 * 60 * 1000);
}

function buildCookieOptions(expiresAt?: Date) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    path: "/",
    secure: process.env.NODE_ENV === "production",
    ...(expiresAt ? { expires: expiresAt } : {}),
  };
}

function hashAuthSessionKey(sessionKey: string) {
  return createHash("sha256").update(sessionKey).digest("hex");
}

function normalizeHeaderValue(value: string | null | undefined, maxLength: number) {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, maxLength) : null;
}

function resolveIpAddress(headerStore: { get(name: string): string | null }) {
  const forwarded = headerStore.get("x-forwarded-for");
  if (forwarded) {
    const [firstIp] = forwarded.split(",");
    return normalizeHeaderValue(firstIp, 128);
  }

  return normalizeHeaderValue(headerStore.get("x-real-ip"), 128);
}

// The stored credential stays with the sign-in and password flows, which read
// it themselves; no session caller gets it.
const authSessionUserInclude = {
  user: {
    omit: { passwordHash: true as const },
    include: {
      memberships: {
        orderBy: {
          createdAt: "asc" as const,
        },
        include: {
          workspace: true,
        },
      },
    },
  },
};

function isSessionUsable(authSession: { expiresAt: Date; revokedAt: Date | null }) {
  return !authSession.revokedAt && authSession.expiresAt.getTime() > Date.now();
}

async function setAuthSessionCookies(input: {
  sessionKey: string;
  workspaceId?: string | null;
  expiresAt: Date;
}) {
  const cookieStore = await cookies();

  cookieStore.set(SESSION_ID_COOKIE, input.sessionKey, buildCookieOptions(input.expiresAt));
  cookieStore.delete(LEGACY_SESSION_COOKIE);

  if (input.workspaceId) {
    cookieStore.set(ACTIVE_WORKSPACE_COOKIE, input.workspaceId, buildCookieOptions(input.expiresAt));
    return;
  }

  cookieStore.delete(ACTIVE_WORKSPACE_COOKIE);
}

async function getAuthSessionRecordByKey(sessionKey: string) {
  const authSession = await db.authSession.findUnique({
    where: {
      sessionKeyHash: hashAuthSessionKey(sessionKey),
    },
    include: authSessionUserInclude,
  });

  return usableSession(authSession);
}

function usableSession<T extends { expiresAt: Date; revokedAt: Date | null; providerType: string | null }>(
  session: T | null,
) {
  return session && isSessionUsable(session) && isSessionProviderAllowed(session.providerType)
    ? session
    : null;
}

// ID-only callers still need both membership checks, in the original preference order.
async function readSessionIdentity(sessionKey: string) {
  const session = await db.authSession.findUnique({
    where: { sessionKeyHash: hashAuthSessionKey(sessionKey) },
    select: {
      id: true,
      activeWorkspaceId: true,
      providerType: true,
      expiresAt: true,
      revokedAt: true,
      user: {
        select: {
          memberships: {
            orderBy: { createdAt: "asc" },
            select: {
              workspaceId: true,
              status: true,
              accessScope: true,
              workspace: { select: { slug: true, systemKey: true } },
            },
          },
        },
      },
    },
  });
  return usableSession(session);
}

async function getAuthSessionForReplacementByKey(sessionKey: string) {
  const authSession = await db.authSession.findUnique({
    where: { sessionKeyHash: hashAuthSessionKey(sessionKey) },
    select: {
      id: true,
      userId: true,
      activeWorkspaceId: true,
      providerType: true,
      revokedAt: true,
      expiresAt: true,
      user: { select: { id: true, name: true } },
    },
  });

  if (!authSession || !isSessionUsable(authSession) || !isSessionProviderAllowed(authSession.providerType)) {
    return null;
  }

  return authSession;
}

function isAuthSessionMissingUserRelationError(error: unknown) {
  if (!(error instanceof Error)) {
    return false;
  }

  return (
    error.message.includes("prisma.authSession.findUnique()") &&
    error.message.includes("Field user is required to return data, got `null` instead.")
  );
}

function getCurrentAuthSessionRecord() {
  return readCurrentSession(getAuthSessionRecordByKey);
}

async function readCurrentSession<T>(read: (key: string) => Promise<T>) {
  const cookieStore = await cookies();
  const sessionKey = cookieStore.get(SESSION_ID_COOKIE)?.value;

  if (!sessionKey) {
    return null;
  }

  try {
    return await read(sessionKey);
  } catch (error) {
    if (!isAuthSessionMissingUserRelationError(error)) {
      throw error;
    }

    console.warn("[auth-session] found corrupt session relation; clearing session");

    try {
      const now = new Date();
      await db.authSession.updateMany({
        where: {
          sessionKeyHash: hashAuthSessionKey(sessionKey),
          revokedAt: null,
        },
        data: {
          revokedAt: now,
          lastSeenAt: now,
        },
      });
    } catch {
      console.warn("[auth-session] failed to revoke corrupt session");
    }

    try {
      cookieStore.delete(SESSION_ID_COOKIE);
      cookieStore.delete(ACTIVE_WORKSPACE_COOKIE);
      cookieStore.delete(FIRST_LOGIN_IDENTITY_SETUP_COOKIE);
      cookieStore.delete(LEGACY_SESSION_COOKIE);
    } catch {
      console.warn("[auth-session] unable to clear corrupt session cookies in readonly context");
    }

    return null;
  }
}

// Use the cookie's exact active workspace. The confirmation service checks
// live membership and grant; a lookup here must never reseat the session.
export async function getCurrentBusinessActionConfirmationSessionOrNull() {
  const key = (await cookies()).get(SESSION_ID_COOKIE)?.value;
  if (!key) return null;
  const session = await getAuthSessionForReplacementByKey(key);
  if (!session?.activeWorkspaceId || session.providerType !== AUTH_SESSION_PROVIDER_TYPES.PASSWORD) return null;
  return { authSessionId: session.id, userId: session.userId, workspaceId: session.activeWorkspaceId };
}

async function rotateAuthSessionRecord(input: {
  authSession: Awaited<ReturnType<typeof getAuthSessionRecordByKey>>;
  actionSourcePage?: string | null;
}) {
  if (!input.authSession) {
    return null;
  }

  const { authSession } = input;
  const rotatedAt = new Date();
  const rotatedSessionKey = randomUUID();
  const expiresAt = buildSessionExpiry(rotatedAt);
  const headerStore = await headers();

  const rotatedSession = await db.$transaction(async tx => {
    const live = await tx.authSession.findUnique({ where: { id: authSession.id } });
    if (!live || !isSessionUsable(live)) throw new Error("Session no longer available");
    const rotated = await tx.authSession.create({
      data: {
        userId: authSession.userId,
        activeWorkspaceId: authSession.activeWorkspaceId ?? undefined,
        sessionKeyHash: hashAuthSessionKey(rotatedSessionKey),
        sourcePage: authSession.sourcePage ?? undefined,
        providerType: authSession.providerType ?? undefined,
        userAgent:
          normalizeHeaderValue(headerStore.get("user-agent"), AUTH_SESSION_USER_AGENT_MAX_LENGTH) ??
          normalizeHeaderValue(authSession.userAgent, AUTH_SESSION_USER_AGENT_MAX_LENGTH) ??
          undefined,
        ipAddress: resolveIpAddress(headerStore) ?? authSession.ipAddress ?? undefined,
        lastSeenAt: rotatedAt,
        lastWorkspaceSwitchAt: authSession.lastWorkspaceSwitchAt ?? undefined,
        // Rotation asks for no password, so it carries the stamp unchanged. Read from the row inside this
        // transaction: a password re-check may have stamped it after the caller's read.
        passwordVerifiedAt: live.passwordVerifiedAt,
        passwordSetAt: live.passwordSetAt,
        expiresAt,
      },
      include: authSessionUserInclude,
    });

    await tx.authSession.update({
      where: { id: authSession.id },
      data: {
        revokedAt: rotatedAt,
        lastSeenAt: rotatedAt,
      },
    });
    return rotated;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, maxWait: 5000, timeout: 15000 });

  await setAuthSessionCookies({
    sessionKey: rotatedSessionKey,
    workspaceId: rotatedSession.activeWorkspaceId,
    expiresAt,
  });

  if (rotatedSession.activeWorkspaceId) {
    await safeWriteAuditLog({
      workspaceId: rotatedSession.activeWorkspaceId,
      userId: rotatedSession.user.id,
      actor: rotatedSession.user.name,
      actorType: ActorType.USER,
      actionType: "AUTH_SESSION_ROTATED",
      targetType: "AuthSession",
      targetId: rotatedSession.id,
      summary: `Rotated auth session for ${rotatedSession.user.email}`,
      payload: {
        previousSessionId: authSession.id,
        providerType: rotatedSession.providerType ?? null,
        entrySourcePage: rotatedSession.sourcePage ?? null,
        actionSourcePage: input.actionSourcePage ?? null,
      },
      sourcePage: input.actionSourcePage ?? undefined,
    });
  }

  return rotatedSession;
}

async function revokeAuthSession(input: {
  sessionId: string;
  workspaceId?: string | null;
  userId: string;
  actor: string;
  sourcePage?: string | null;
}) {
  const revokedAt = new Date();

  await db.authSession.update({
    where: { id: input.sessionId },
    data: {
      revokedAt,
      lastSeenAt: revokedAt,
    },
    select: { id: true },
  });

  await auditSessionRevoked(input);
}

async function auditSessionRevoked(input: Parameters<typeof revokeAuthSession>[0]) {
  if (!input.workspaceId) {
    return;
  }

  await safeWriteAuditLog({
    workspaceId: input.workspaceId,
    userId: input.userId,
    actor: input.actor,
    actorType: ActorType.USER,
    actionType: "AUTH_SESSION_REVOKED",
    targetType: "AuthSession",
    targetId: input.sessionId,
    summary:
      input.sourcePage === "/portal"
        ? `Revoked participant session ${input.sessionId}`
        : `Revoked auth session ${input.sessionId}`,
    payload: {
      sourcePage: input.sourcePage ?? null,
    },
    sourcePage: input.sourcePage ?? undefined,
  });
}

function isReadonlySqliteWriteError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return message.toLowerCase().includes("attempt to write a readonly database");
}

function formatAuthSessionRevokeScopeSummary(scope: AuthSessionRevokeScope) {
  switch (scope) {
    case AUTH_SESSION_REVOKE_SCOPES.STALE_ACTIVE:
      return "stale active auth sessions";
    case AUTH_SESSION_REVOKE_SCOPES.LEGACY_PROVIDER:
      return "legacy-provider auth sessions";
    case AUTH_SESSION_REVOKE_SCOPES.MISSING_SOURCE_PAGE:
      return "missing-source auth sessions";
    case AUTH_SESSION_REVOKE_SCOPES.MISSING_WORKSPACE_SWITCH_MARKER:
      return "missing workspace-switch marker auth sessions";
    case AUTH_SESSION_REVOKE_SCOPES.PROVIDER_SOURCE_MISMATCH:
      return "provider/source mismatch auth sessions";
    case AUTH_SESSION_REVOKE_SCOPES.WORKSPACE_MEMBERSHIP_MISMATCH:
      return "workspace-membership mismatch auth sessions";
    case AUTH_SESSION_REVOKE_SCOPES.OTHER_ACTIVE:
      return "other active auth sessions";
  }
}

export function matchesAuthSessionRevokeScope(
  authSession: AuthSessionScopeReviewRecord,
  scope: AuthSessionRevokeScope,
  now = new Date(),
) {
  switch (scope) {
    case AUTH_SESSION_REVOKE_SCOPES.STALE_ACTIVE:
      return isAuthSessionStale(authSession, now);
    case AUTH_SESSION_REVOKE_SCOPES.LEGACY_PROVIDER:
      return !authSession.providerType;
    case AUTH_SESSION_REVOKE_SCOPES.MISSING_SOURCE_PAGE:
      return hasAuthSessionMissingSourcePage(authSession);
    case AUTH_SESSION_REVOKE_SCOPES.MISSING_WORKSPACE_SWITCH_MARKER:
      return hasAuthSessionMissingWorkspaceSwitchMarker(authSession);
    case AUTH_SESSION_REVOKE_SCOPES.PROVIDER_SOURCE_MISMATCH:
      return hasAuthSessionProviderSourceMismatch(authSession);
    case AUTH_SESSION_REVOKE_SCOPES.WORKSPACE_MEMBERSHIP_MISMATCH:
      return hasAuthSessionWorkspaceMembershipMismatch(authSession);
    case AUTH_SESSION_REVOKE_SCOPES.OTHER_ACTIVE:
      return true;
  }
}

export function buildAuthSessionRevokeScopePreview(input: {
  authSessions: AuthSessionScopeReviewRecord[];
  currentSessionId?: string | null;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  const currentSession = input.currentSessionId
    ? input.authSessions.find((authSession) => authSession.id === input.currentSessionId) ?? null
    : null;

  const liveRevokeScopeSummary: AuthSessionRevokeScopePreviewItem[] = Object.values(
    AUTH_SESSION_REVOKE_SCOPES,
  ).map((scope) => {
    const matchingSessions = input.authSessions.filter((authSession) =>
      matchesAuthSessionRevokeScope(authSession, scope, now),
    );
    const currentSessionProtected = Boolean(
      currentSession && matchesAuthSessionRevokeScope(currentSession, scope, now),
    );

    return {
      scope,
      eligibleSessionCount: matchingSessions.filter(
        (authSession) => authSession.id !== input.currentSessionId,
      ).length,
      currentSessionProtected,
    };
  });

  const currentSessionReviewScopeSummary = currentSession
    ? Object.values(AUTH_SESSION_REVOKE_SCOPES).filter(
        (scope) =>
          scope !== AUTH_SESSION_REVOKE_SCOPES.OTHER_ACTIVE &&
          matchesAuthSessionRevokeScope(currentSession, scope, now),
      )
    : [];

  return {
    liveRevokeScopeSummary,
    currentSessionReviewScopeSummary,
  };
}

export function buildAuthSessionRevokePreviewVsExecutedDelta(input: {
  liveRevokeScopeSummary: AuthSessionRevokeScopePreviewItem[];
  scopedSessionRevokeAudits: AuthSessionScopedRevokeAuditRow[];
}) {
  const latestAuditByScope = new Map<
    AuthSessionRevokeScope,
    {
      createdAt: Date;
      previewEligibleSessionCount: number | null;
      revokedCount: number | null;
    }
  >();

  for (const auditRow of input.scopedSessionRevokeAudits) {
    const payload = safeParseJson(auditRow.payload, null);
    if (!payload || typeof payload !== "object") {
      continue;
    }

    const rawPayload = payload as Record<string, unknown>;
    const scope = rawPayload.scope;
    if (!Object.values(AUTH_SESSION_REVOKE_SCOPES).includes(scope as AuthSessionRevokeScope)) {
      continue;
    }

    if (latestAuditByScope.has(scope as AuthSessionRevokeScope)) {
      continue;
    }

    const previewEligibleSessionCount =
      typeof rawPayload.previewEligibleSessionCount === "number" &&
      Number.isFinite(rawPayload.previewEligibleSessionCount)
        ? Math.max(0, rawPayload.previewEligibleSessionCount)
        : null;
    const revokedCount =
      typeof rawPayload.revokedCount === "number" && Number.isFinite(rawPayload.revokedCount)
        ? Math.max(0, rawPayload.revokedCount)
        : null;

    latestAuditByScope.set(scope as AuthSessionRevokeScope, {
      createdAt: auditRow.createdAt,
      previewEligibleSessionCount,
      revokedCount,
    });
  }

  return Object.values(AUTH_SESSION_REVOKE_SCOPES).map((scope) => {
    const liveScope =
      input.liveRevokeScopeSummary.find((item) => item.scope === scope) ?? {
        scope,
        eligibleSessionCount: 0,
        currentSessionProtected: false,
      };
    const latestAudit = latestAuditByScope.get(scope) ?? null;
    const lastExecutedEligibleSessionCount = latestAudit?.previewEligibleSessionCount ?? null;
    const lastExecutedRevokedSessionCount = latestAudit?.revokedCount ?? null;

    return {
      scope,
      liveEligibleSessionCount: liveScope.eligibleSessionCount,
      currentSessionProtected: liveScope.currentSessionProtected,
      lastExecutedAt: latestAudit?.createdAt ?? null,
      lastExecutedEligibleSessionCount,
      lastExecutedRevokedSessionCount,
      lastExecutionShortfallCount:
        lastExecutedEligibleSessionCount !== null && lastExecutedRevokedSessionCount !== null
          ? lastExecutedEligibleSessionCount - lastExecutedRevokedSessionCount
          : null,
      previewEligibleDeltaCount:
        lastExecutedEligibleSessionCount !== null
          ? liveScope.eligibleSessionCount - lastExecutedEligibleSessionCount
          : null,
    } satisfies AuthSessionRevokeScopeExecutionDeltaItem;
  });
}

export function buildAuthSessionRevokeConsistencySummary(input: {
  previewVsExecutedScopeSummary: AuthSessionRevokeScopeExecutionDeltaItem[];
}) {
  return input.previewVsExecutedScopeSummary.map((item) => {
    const status =
      (item.previewEligibleDeltaCount !== null && item.previewEligibleDeltaCount !== 0) ||
      (item.lastExecutionShortfallCount !== null && item.lastExecutionShortfallCount > 0)
        ? AUTH_SESSION_REVOKE_CONSISTENCY_STATUSES.DRIFT
        : item.liveEligibleSessionCount > 0
          ? AUTH_SESSION_REVOKE_CONSISTENCY_STATUSES.REVOCABLE
          : item.currentSessionProtected
            ? AUTH_SESSION_REVOKE_CONSISTENCY_STATUSES.REVIEW_ONLY
            : AUTH_SESSION_REVOKE_CONSISTENCY_STATUSES.CLEAR;

    return {
      scope: item.scope,
      status,
      liveEligibleSessionCount: item.liveEligibleSessionCount,
      currentSessionProtected: item.currentSessionProtected,
      lastExecutedAt: item.lastExecutedAt,
      previewEligibleDeltaCount: item.previewEligibleDeltaCount,
      lastExecutionShortfallCount: item.lastExecutionShortfallCount,
    } satisfies AuthSessionRevokeConsistencyItem;
  });
}

export async function getCurrentUser() {
  const authSession = await getCurrentAuthSessionRecord();
  if (!authSession) {
    return null;
  }

  const memberships = filterDeploymentMemberships(authSession.user.memberships);
  if (memberships.length === 0) {
    return null;
  }

  return {
    ...authSession.user,
    memberships,
  };
}

// Session users carry no credential. Callers that only need to know whether
// one is set ask the database for that fact.
export async function userHasPassword(userId: string) {
  return (await db.user.count({ where: { id: userId, passwordHash: { not: null } } })) > 0;
}

export async function getWorkspaceLoginPath() {
  return withLoginCallback("/login", (await headers()).get(WORKSPACE_REQUEST_PATH_HEADER));
}

export async function requireCurrentUser() {
  const user = await getCurrentUser();

  if (!user) {
    redirect(await getWorkspaceLoginPath());
  }

  return user;
}

export function resolvePreferredMembership<T extends { workspaceId: string; status: MembershipStatus }>(
  memberships: T[],
  activeWorkspaceId: string | undefined,
) {
  const selectableMemberships = memberships.filter((membership) => membership.status !== MembershipStatus.INACTIVE);
  const activeMemberships = selectableMemberships.filter((membership) => membership.status === MembershipStatus.ACTIVE);
  const invitedMemberships = selectableMemberships.filter((membership) => membership.status === MembershipStatus.INVITED);

  if (activeWorkspaceId) {
    const matched =
      activeMemberships.find((membership) => membership.workspaceId === activeWorkspaceId) ??
      invitedMemberships.find((membership) => membership.workspaceId === activeWorkspaceId);
    if (matched) {
      return matched;
    }
  }

  // NO FALLBACK TO THE UNFILTERED LIST.
  //
  // This line used to end `?? memberships[0] ?? null`, reading the ORIGINAL
  // array after the INACTIVE filter above had been applied to everything else.
  // MembershipStatus has exactly three members, so `activeMemberships` and
  // `invitedMemberships` already cover every selectable one — the discarded arm
  // could contribute an INACTIVE membership and nothing else. A user whose
  // memberships were all revoked got a session seated on a revoked one, and
  // every caller treats this answer as the workspace the session may act in.
  //
  // The existing "ignores inactive memberships" test could not catch it: its
  // fixture carries an INVITED membership beside the INACTIVE one, so the
  // INVITED arm answers and the filter never carries weight.
  //
  // Null is also the right answer for a status this function does not know. If
  // a fourth member is added to the enum it has to be admitted here
  // deliberately rather than inherited by a fallback: an authorization decision
  // fails closed on the unfamiliar.
  return activeMemberships[0] ?? invitedMemberships[0] ?? null;
}

// Membership activation retries the same MySQL 1020 / Prisma P2034 family
// as recommendation persistence; reuse the centralized predicate.
const isMembershipActivationWriteConflict = isWriteConflictError;

function readMembership(input: { workspaceId: string; userId: string }) {
  return db.membership.findUnique({
    where: {
      workspaceId_userId: {
        workspaceId: input.workspaceId,
        userId: input.userId,
      },
    },
  });
}

async function markInvitedMembershipActive(input: { workspaceId: string; userId: string }) {
  return db.$transaction(async (tx) => {
    // Keep INVITED in the UPDATE predicate and write its evidence in the same transaction.
    const count = await tx.$executeRaw`
      UPDATE \`Membership\`
         SET \`status\` = ${MembershipStatus.ACTIVE},
             \`joinedAt\` = UTC_TIMESTAMP(3),
             \`updatedAt\` = UTC_TIMESTAMP(3)
       WHERE \`workspaceId\` = ${input.workspaceId}
         AND \`userId\` = ${input.userId}
         AND \`status\` = ${MembershipStatus.INVITED}
    `;
    if (count > 0) {
      await writeAuditLog({
        workspaceId: input.workspaceId,
        userId: input.userId,
        actor: input.userId,
        actorType: ActorType.USER,
        actionType: MEMBERSHIP_AUTO_ACTIVATED_AUDIT_ACTION,
        targetType: "Membership",
        targetId: `${input.workspaceId}:${input.userId}`,
        summary: "Member auto-activated own invited membership on first authenticated workspace use",
        payload: { workspaceId: input.workspaceId, userId: input.userId, mechanism: "member_first_authenticated_use" },
        sourcePage: "/auth/session",
      }, { client: tx });
    }
    return { count };
  });
}

export const MEMBERSHIP_AUTO_ACTIVATED_AUDIT_ACTION = "MEMBERSHIP_AUTO_ACTIVATED_ON_FIRST_USE";

export async function activateMembershipIfInvited(input: {
  workspaceId: string;
  userId: string;
}) {
  const workspace = await db.workspace.findUnique({
    where: { id: input.workspaceId },
    select: { featureFlagsJson: true },
  });
  if (!workspace || !parseWorkspaceFeatureFlags(workspace.featureFlagsJson).membershipAutoActivation) {
    return readMembership(input);
  }

  let activation: Awaited<ReturnType<typeof markInvitedMembershipActive>>;

  try {
    activation = await markInvitedMembershipActive(input);
  } catch (error) {
    if (!isMembershipActivationWriteConflict(error)) {
      throw error;
    }

    const current = await readMembership(input);
    if (!current || current.status !== MembershipStatus.INVITED) {
      return current;
    }

    try {
      activation = await markInvitedMembershipActive(input);
    } catch (retryError) {
      if (!isMembershipActivationWriteConflict(retryError)) {
        throw retryError;
      }

      return readMembership(input);
    }
  }

  if (activation.count > 0) {
    return readMembership(input);
  }

  return readMembership(input);
}

export async function setActiveWorkspace(workspaceId: string) {
  const authSession = await getCurrentAuthSessionRecord();

  if (!authSession) {
    throw new Error("Active auth session required before switching workspace");
  }

  const membership = await db.membership.findUnique({
    where: {
      workspaceId_userId: {
        workspaceId,
        userId: authSession.user.id,
      },
    },
    include: {
      workspace: true,
    },
  });

  if (!membership || membership.status === MembershipStatus.INACTIVE) {
    throw new Error("Workspace unavailable for current session");
  }
  if (!isWorkspaceAllowedForDeployment(membership.workspace)) {
    throw new Error("Workspace unavailable for this deployment");
  }

  const switchedAt = new Date();

  await db.authSession.update({
    where: { id: authSession.id },
    data: {
      activeWorkspaceId: workspaceId,
      lastSeenAt: switchedAt,
      lastWorkspaceSwitchAt: switchedAt,
    },
  });

  const cookieStore = await cookies();
  cookieStore.set(ACTIVE_WORKSPACE_COOKIE, workspaceId, buildCookieOptions(authSession.expiresAt));

  await safeWriteAuditLog({
    workspaceId,
    userId: authSession.user.id,
    actor: authSession.user.name,
    actorType: ActorType.USER,
    actionType: "AUTH_SESSION_WORKSPACE_SWITCHED",
    targetType: "AuthSession",
    targetId: authSession.id,
    summary: `Switched active workspace to ${membership.workspace.name}`,
    payload: {
      workspaceId,
    },
    sourcePage: "/settings",
  });
}

export async function getCurrentWorkspaceSession() {
  const session = await getCurrentWorkspaceSessionOrNull();

  if (!session) {
    // An external member is signed in but may not hold a Core workspace session: send them to their own
    // surface, not back to /login (whose signed-in redirect would bring them here again).
    const external = await getCurrentExternalMemberScope();
    redirect(external === null ? await getWorkspaceLoginPath() : externalLandingPath(external));
  }

  return session;
}

/**
 * The external member scope of the membership the current auth session seats on (lib/auth/external-member-scope.ts),
 * or null for a normal member or no session. Read only: no invite activation, no workspace realignment, no audit row.
 */
export async function getCurrentExternalMemberScope(): Promise<ExternalMemberScope | "unknown" | null> {
  const authSession = await getCurrentAuthSessionRecord();
  if (!authSession) return null;
  const cookieStore = await cookies();
  const membership = resolvePreferredMembership(
    filterDeploymentMemberships(authSession.user.memberships),
    authSession.activeWorkspaceId ?? cookieStore.get(ACTIVE_WORKSPACE_COOKIE)?.value,
  );
  return externalScopeOf(membership);
}

export async function getCurrentWorkspaceSessionOrNull() {
  const authSession = await getCurrentAuthSessionRecord();

  if (!authSession) {
    return null;
  }

  const cookieStore = await cookies();
  const legacyWorkspacePreference = cookieStore.get(ACTIVE_WORKSPACE_COOKIE)?.value;
  const deploymentMemberships = filterDeploymentMemberships(
    authSession.user.memberships,
  );
  const membership = resolvePreferredMembership(
    deploymentMemberships,
    authSession.activeWorkspaceId ?? legacyWorkspacePreference,
  );

  if (!membership) {
    return null;
  }

  // EXTERNAL MEMBERS NEVER SEAT A CORE WORKSPACE SESSION (external member prefix lock). Judged on the
  // snapshot before any side effect below, and again on the live re-read, so a scope written while this
  // request runs is honoured too. Every Core page loader, API route and server action resolves its
  // session here, so this one refusal keeps an external member out of all of them.
  if (externalScopeOf(membership) !== null) {
    return null;
  }

  if (membership.status === MembershipStatus.INVITED) {
    const resultingMembership = await activateMembershipIfInvited({
      workspaceId: membership.workspaceId,
      userId: authSession.user.id,
    });
    if (!resultingMembership || resultingMembership.status !== MembershipStatus.ACTIVE) {
      return null;
    }
  }

  await ensureWorkspaceCommercialFoundation(membership.workspaceId);

  if (membership.workspaceId !== authSession.activeWorkspaceId) {
    const realignedAt = new Date();
    const previousWorkspaceId = authSession.activeWorkspaceId;
    await db.authSession.update({
      where: { id: authSession.id },
      data: {
        activeWorkspaceId: membership.workspaceId,
        lastSeenAt: realignedAt,
        lastWorkspaceSwitchAt: realignedAt,
      },
    });

    cookieStore.set(
      ACTIVE_WORKSPACE_COOKIE,
      membership.workspaceId,
      buildCookieOptions(authSession.expiresAt),
    );

    await safeWriteAuditLog({
      workspaceId: membership.workspaceId,
      userId: authSession.user.id,
      actor: authSession.user.name,
      actorType: ActorType.USER,
      actionType: AUTH_SESSION_WORKSPACE_REALIGNED_AUDIT_ACTION,
      targetType: "AuthSession",
      targetId: authSession.id,
      summary: `Realigned active workspace to ${membership.workspace.name}`,
      payload: {
        previousWorkspaceId,
        realignedWorkspaceId: membership.workspaceId,
      },
      sourcePage: "/auth/session",
    });
  }

  const currentMembership = await db.membership.findUnique({
    where: {
      workspaceId_userId: {
        workspaceId: membership.workspaceId,
        userId: authSession.user.id,
      },
    },
    include: {
      user: { omit: { passwordHash: true } },
      workspace: {
        include: {
          billingAccount: true,
          trialState: true,
          workerEntitlements: {
            orderBy: [{ entitlementType: "asc" }, { workerKey: "asc" }],
          },
        },
      },
    },
  });

  // THE RE-READ IS WHERE A CONCURRENT REVOKE BECOMES VISIBLE, so its status has
  // to be judged and not only its existence.
  //
  // `membership` above was resolved from the memberships embedded in the auth
  // session record — a snapshot taken before the activation attempt. This read
  // happens after it. A membership deleted in that window was already refused
  // by the null check; one REVOKED in the same window was not, because an
  // INACTIVE row is still a row, and the session was seated on it.
  //
  // INVITED is never authorization. The activation helper must have changed
  // the member's own row to ACTIVE before this resolver returns a workspace
  // session; this live reread also fails closed on a concurrent revoke.
  if (
    !currentMembership ||
    currentMembership.status !== MembershipStatus.ACTIVE ||
    externalScopeOf(currentMembership) !== null
  ) {
    return null;
  }

  const accessState =
    (await syncWorkspaceAccessState(currentMembership.workspaceId)) ??
    currentMembership.workspace.trialState?.status ??
    currentMembership.workspace.billingAccount?.billingStatus ??
    AccessState.ACTIVE;

  return {
    authSessionId: authSession.id,
    user: currentMembership.user,
    membership: currentMembership,
    workspace: currentMembership.workspace,
    accessState,
  };
}

/**
 * Narrow authenticated context for the CAIO operator surface. This route runs
 * under a dedicated database identity, so it must not load the general
 * workspace shell's full User, billing, trial, or worker-entitlement records.
 */
export async function getCurrentCaioOperatorSessionOrNull() {
  const cookieStore = await cookies();
  const sessionKey = cookieStore.get(SESSION_ID_COOKIE)?.value;
  if (!sessionKey) return null;

  const authSession = await db.authSession.findUnique({
    where: { sessionKeyHash: hashAuthSessionKey(sessionKey) },
    select: {
      id: true,
      userId: true,
      activeWorkspaceId: true,
      providerType: true,
      revokedAt: true,
      expiresAt: true,
    },
  });

  if (
    !authSession ||
    !authSession.activeWorkspaceId ||
    !isSessionUsable(authSession) ||
    !isSessionProviderAllowed(authSession.providerType)
  ) {
    return null;
  }

  const membership = await db.membership.findUnique({
    where: {
      workspaceId_userId: {
        workspaceId: authSession.activeWorkspaceId,
        userId: authSession.userId,
      },
    },
    select: {
      workspaceId: true,
      userId: true,
      role: true,
      status: true,
      accessScope: true,
      user: { select: { id: true, name: true } },
      workspace: {
        select: {
          id: true,
          name: true,
          slug: true,
          systemKey: true,
          status: true,
          defaultLocale: true,
        },
      },
    },
  });

  if (
    !membership ||
    membership.userId !== authSession.userId ||
    membership.status !== MembershipStatus.ACTIVE ||
    // An external member never reaches the CAIO operator surface (external member prefix lock).
    externalScopeOf(membership) !== null ||
    membership.workspace.status !== WorkspaceStatus.ACTIVE ||
    !isWorkspaceAllowedForDeployment(membership.workspace)
  ) {
    return null;
  }

  return {
    authSessionId: authSession.id,
    user: membership.user,
    membership,
    workspace: membership.workspace,
  };
}

export async function getCurrentCaioOperatorSession() {
  const session = await getCurrentCaioOperatorSessionOrNull();
  if (!session) redirect(await getWorkspaceLoginPath());
  return session;
}

export async function getCurrentMembership() {
  const session = await getCurrentWorkspaceSession();
  return session.membership;
}

export async function getCurrentWorkspace() {
  const session = await getCurrentWorkspaceSession();
  return session.workspace;
}

export async function createSession(input: {
  userId: string;
  email: string;
  workspaceId?: string | null;
  sourcePage?: string | null;
  providerType?: AuthSessionProviderType | null;
  expectedPasswordHash?: string;
}) {
  if (!isSessionProviderAllowed(input.providerType)) throw new Error("Session provider unavailable");
  if (input.workspaceId) {
    const deploymentConfig = resolveDeploymentEntryConfig();
    const hasWorkspaceRestriction =
      deploymentConfig.requiresWorkspaceAllowlist ||
      deploymentConfig.allowedWorkspaceSlugs.size > 0 ||
      deploymentConfig.allowedWorkspaceSystemKeys.size > 0 ||
      !deploymentConfig.configurationValid;

    if (hasWorkspaceRestriction) {
      const workspace = await db.workspace.findUnique({
        where: { id: input.workspaceId },
        select: {
          slug: true,
          systemKey: true,
        },
      });

      if (
        !workspace ||
        !isWorkspaceAllowedForDeployment(workspace, deploymentConfig)
      ) {
        throw new Error("Workspace unavailable for this deployment");
      }
    }
  }

  const cookieStore = await cookies();
  const existingSessionKey = cookieStore.get(SESSION_ID_COOKIE)?.value;

  if (existingSessionKey) {
    let currentSession: Awaited<ReturnType<typeof getAuthSessionForReplacementByKey>> = null;
    try {
      currentSession = await getAuthSessionForReplacementByKey(existingSessionKey);
    } catch (error) {
      if (!isAuthSessionMissingUserRelationError(error)) {
        throw error;
      }

      console.warn("[auth-session] found corrupt session relation while creating session", {
        sessionKeyHash: hashAuthSessionKey(existingSessionKey),
      });

      try {
        const now = new Date();
        await db.authSession.updateMany({
          where: {
            sessionKeyHash: hashAuthSessionKey(existingSessionKey),
            revokedAt: null,
          },
          data: {
            revokedAt: now,
            lastSeenAt: now,
          },
        });
      } catch (cleanupError) {
        console.warn("[auth-session] failed to revoke corrupt session during createSession", cleanupError);
      }
    }

    if (currentSession) {
      await revokeAuthSession({
        sessionId: currentSession.id,
        workspaceId: currentSession.activeWorkspaceId,
        userId: currentSession.user.id,
        actor: currentSession.user.name,
        sourcePage: input.sourcePage,
      });
    }
  }

  const sessionKey = randomUUID();
  const createdAt = new Date();
  const expiresAt = buildSessionExpiry(createdAt);
  const headerStore = await headers();
  const create = (
    client: Prisma.TransactionClient | typeof db,
    password?: { verifiedAt: Date; passwordSetAt: Date | null },
  ) => client.authSession.create({
    data: {
      userId: input.userId,
      activeWorkspaceId: input.workspaceId ?? undefined,
      sessionKeyHash: hashAuthSessionKey(sessionKey),
      sourcePage: input.sourcePage ?? undefined,
      providerType: input.providerType ?? undefined,
      userAgent:
        normalizeHeaderValue(headerStore.get("user-agent"), AUTH_SESSION_USER_AGENT_MAX_LENGTH) ??
        undefined,
      ipAddress: resolveIpAddress(headerStore) ?? undefined,
      lastSeenAt: createdAt,
      lastWorkspaceSwitchAt: input.workspaceId ? createdAt : undefined,
      passwordVerifiedAt: password?.verifiedAt,
      passwordSetAt: password?.passwordSetAt ?? undefined,
      expiresAt,
    },
    select: { id: true },
  });
  // A password reset and an in-flight password login must serialize on User.
  // If reset won, the password that was verified before this transaction is stale.
  // Only a password login stamps the session, with the generation read beside the hash it was checked against.
  const authSession = await db.$transaction(async tx => {
    if (await tx.accountHold.findFirst({ where: {userId:input.userId,held:true},select:{userId:true} })) {
      throw new Error("Account unavailable");
    }
    if (input.expectedPasswordHash === undefined) return create(tx);
    const current = await tx.user.findUnique({ where: { id: input.userId }, select: { passwordHash: true, passwordSetAt: true } });
    if (!current || current.passwordHash !== input.expectedPasswordHash) throw new Error("Credential changed; sign in again");
    // The stamp is judged later against the database clock, so it is written on that clock too.
    const stamp = input.providerType === AUTH_SESSION_PROVIDER_TYPES.PASSWORD
      ? { verifiedAt: await databaseClock(tx), passwordSetAt: current.passwordSetAt } : undefined;
    return create(tx, stamp);
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, maxWait: 5000, timeout: 15000 });

  await setAuthSessionCookies({
    sessionKey,
    workspaceId: input.workspaceId,
    expiresAt,
  });

  if (!input.workspaceId) {
    return authSession;
  }

  await safeWriteAuditLog({
    workspaceId: input.workspaceId,
    userId: input.userId,
    actor: input.email,
    actorType: ActorType.USER,
    actionType: "AUTH_SESSION_CREATED",
    targetType: "AuthSession",
    targetId: authSession.id,
    summary: `Created auth session for ${input.email}`,
    payload: {
      sourcePage: input.sourcePage ?? null,
      providerType: input.providerType ?? null,
    },
    sourcePage: input.sourcePage ?? undefined,
  });

  return authSession;
}

export async function clearSession() {
  const authSession = await getCurrentAuthSessionRecord();

  if (authSession) {
    try {
      await revokeAuthSession({
        sessionId: authSession.id,
        workspaceId: authSession.activeWorkspaceId,
        userId: authSession.user.id,
        actor: authSession.user.name,
      });
    } catch (error) {
      if (!isReadonlySqliteWriteError(error)) {
        throw error;
      }
      console.warn("clearSession: sqlite readonly write error while revoking auth session; continuing cookie clear");
    }
  }

  const cookieStore = await cookies();
  cookieStore.delete(LEGACY_SESSION_COOKIE);
  cookieStore.delete(SESSION_ID_COOKIE);
  cookieStore.delete(ACTIVE_WORKSPACE_COOKIE);
  cookieStore.delete(FIRST_LOGIN_IDENTITY_SETUP_COOKIE);
}

/**
 * Verify a password-session cookie forwarded to a trusted server. The digest
 * is derived from this cookie and is for server-side use only. The operation
 * does not realign the active workspace or create workspace state.
 */
export async function readPasswordSessionForService(sessionKey: string, client: Prisma.TransactionClient = db) {
  return readSessionForService(sessionKey, client, AUTH_SESSION_PROVIDER_TYPES.PASSWORD);
}

/** Verify a forwarded browser cookie against the deployment's current provider and workspace policy. */
export async function readBrowserSessionForService(sessionKey: string, client: Prisma.TransactionClient) {
  return readSessionForService(sessionKey, client);
}

async function readSessionForService(sessionKey: string, client: Prisma.TransactionClient, provider?: AuthSessionProviderType) {
  const sessionKeyHash = hashAuthSessionKey(sessionKey);
  const session = usableSession(await client.authSession.findUnique({
    where: { sessionKeyHash },
    select: { id: true, userId: true, activeWorkspaceId: true, providerType: true, expiresAt: true, revokedAt: true },
  }));
  if (!session?.activeWorkspaceId || (provider !== undefined && session.providerType !== provider)) return null;
  const membership = await client.membership.findUnique({
    where: { workspaceId_userId: { workspaceId: session.activeWorkspaceId, userId: session.userId } },
    select: { status: true, role: true, accessScope: true, workspace: { select: { slug: true, systemKey: true, status: true } } },
  });
  if (!membership || membership.status !== MembershipStatus.ACTIVE || membership.workspace.status !== WorkspaceStatus.ACTIVE ||
      externalScopeOf(membership) !== null || !isWorkspaceAllowedForDeployment(membership.workspace)) return null;
  return { sessionId: session.id, sessionKeyHash, workspaceId: session.activeWorkspaceId, userId: session.userId, role: membership.role };
}

/**
 * The current auth session's id, for extensions that authorize the request themselves. An external member's
 * session is returned only to the surface that names the member's scope (`{ externalMemberSurface }`); every
 * other caller sees no session, so an extension route that does not opt in refuses external members by default.
 */
export async function getSessionId(options?: { externalMemberSurface?: ExternalMemberScope }) {
  const authSession = await readCurrentSession(readSessionIdentity);
  if (!authSession) return null;
  const cookieStore = await cookies();
  const membership = resolvePreferredMembership(
    filterDeploymentMemberships(authSession.user.memberships),
    authSession.activeWorkspaceId ?? cookieStore.get(ACTIVE_WORKSPACE_COOKIE)?.value,
  );
  // Judge the membership the session is seated on (activeWorkspaceId), and also any external membership of the
  // user in that workspace: an extension reads activeWorkspaceId itself, so it must not see a session whose
  // active workspace holds an external membership the preferred-membership rule happened not to pick.
  const active = authSession.user.memberships.find((m) => m.workspaceId === authSession.activeWorkspaceId) ?? membership;
  if (!mayUseExternalSurface(membership, options?.externalMemberSurface) || !mayUseExternalSurface(active, options?.externalMemberSurface)) {
    return null;
  }
  return authSession.id;
}

export async function rotateCurrentAuthSession(input?: {
  sourcePage?: string | null;
}) {
  const authSession = await getCurrentAuthSessionRecord();

  if (!authSession) {
    return { ok: false as const, reason: "NOT_FOUND" as const };
  }

  if (!isSessionUsable(authSession)) {
    return { ok: false as const, reason: "UNAVAILABLE" as const };
  }

  const rotatedSession = await rotateAuthSessionRecord({
    authSession,
    actionSourcePage: input?.sourcePage ?? null,
  });

  if (!rotatedSession) {
    return { ok: false as const, reason: "UNAVAILABLE" as const };
  }

  return { ok: true as const, sessionId: rotatedSession.id };
}

/**
 * Ends sessions of the workspace's members who are not above the caller. Both roles, including the role of a member who
 * is inactive, are read by the transaction that writes, so a concurrent role change is waited for and followed.
 * A session whose user has no member record here has no role to compare, and is left to owners.
 */
async function revokeMemberSessions(input: {
  sessions: { id: string; userId: string }[];
  workspaceId: string;
  actorUserId: string;
}) {
  const { workspaceId, actorUserId } = input;
  return runWithWriteConflictRetry(() => db.$transaction(async tx => {
    const members = await tx.membership.findMany({
      where: { workspaceId, userId: { in: [...new Set([actorUserId, ...input.sessions.map(session => session.userId)])] } },
      select: { userId: true, role: true, status: true, accessScope: true },
    });
    const byUser = new Map(members.map(member => [member.userId, member]));
    const me = byUser.get(actorUserId);
    const allowed = input.sessions.filter(({ userId }) =>
      mayManageMember(me, byUser.get(userId) ?? { userId, role: WorkspaceRole.OWNER }));
    const live = await tx.authSession.findMany({
      where: { id: { in: allowed.map(session => session.id) }, activeWorkspaceId: workspaceId, revokedAt: null },
      select: { id: true },
    });
    const revoked = live.map(session => session.id);
    const now = new Date();
    await tx.authSession.updateMany({ where: { id: { in: revoked } }, data: { revokedAt: now, lastSeenAt: now } });
    return { managesMembers: mayManageMember(me, null), revoked, aboveRoleCount: input.sessions.length - allowed.length };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, maxWait: 5000, timeout: 15000 }));
}

export async function revokeWorkspaceAuthSessionById(input: {
  sessionId: string;
  workspaceId: string;
  userId: string;
  actor: string;
  sourcePage?: string | null;
}) {
  const authSession = await db.authSession.findUnique({
    where: {
      id: input.sessionId,
    },
    include: authSessionUserInclude,
  });

  if (!authSession || authSession.activeWorkspaceId !== input.workspaceId) {
    return { ok: false as const, reason: "NOT_FOUND" as const };
  }

  if (!isSessionUsable(authSession)) {
    return { ok: false as const, reason: "UNAVAILABLE" as const };
  }

  const { managesMembers, revoked, aboveRoleCount } = await revokeMemberSessions({
    sessions: [{ id: authSession.id, userId: authSession.userId }],
    workspaceId: input.workspaceId,
    actorUserId: input.userId,
  });
  if (!managesMembers) return { ok: false as const, reason: "NOT_MANAGER" as const };
  if (aboveRoleCount) return { ok: false as const, reason: "ABOVE_ROLE" as const };
  if (!revoked.length) return { ok: false as const, reason: "UNAVAILABLE" as const };

  await auditSessionRevoked({ ...input, sessionId: authSession.id });

  return { ok: true as const };
}

export async function revokeWorkspaceAuthSessionsByScope(input: {
  scope: AuthSessionRevokeScope;
  workspaceId: string;
  userId: string;
  actor: string;
  currentSessionId?: string | null;
  sourcePage?: string | null;
}) {
  const now = new Date();
  const authSessions = await db.authSession.findMany({
    where: {
      activeWorkspaceId: input.workspaceId,
      revokedAt: null,
      expiresAt: { gt: now },
    },
    include: authSessionUserInclude,
  });
  const matchingSessions = authSessions.filter((authSession) =>
    matchesAuthSessionRevokeScope(authSession, input.scope, now),
  );
  const currentSessionProtected = Boolean(
    input.currentSessionId &&
      matchingSessions.some((authSession) => authSession.id === input.currentSessionId),
  );
  const revocableSessions = matchingSessions.filter(
    (authSession) => authSession.id !== input.currentSessionId,
  );
  const previewEligibleSessionCount = revocableSessions.length;

  if (previewEligibleSessionCount === 0) {
    return { ok: true as const, revokedCount: 0, skippedCount: 0 };
  }

  const { managesMembers, revoked, aboveRoleCount } = await revokeMemberSessions({
    sessions: revocableSessions.filter(isSessionUsable),
    workspaceId: input.workspaceId,
    actorUserId: input.userId,
  });
  if (!managesMembers) return { ok: false as const, reason: "NOT_MANAGER" as const };
  const revokedCount = revoked.length;

  for (const sessionId of revoked) {
    await auditSessionRevoked({ ...input, sessionId });
  }

  if (revokedCount > 0) {
    await safeWriteAuditLog({
      workspaceId: input.workspaceId,
      userId: input.userId,
      actor: input.actor,
      actorType: ActorType.USER,
      actionType: AUTH_SESSION_SCOPE_REVOKED_AUDIT_ACTION,
      targetType: "Workspace",
      targetId: input.workspaceId,
      summary: `Revoked ${revokedCount} ${formatAuthSessionRevokeScopeSummary(input.scope)}`,
      payload: {
        scope: input.scope,
        previewEligibleSessionCount,
        revokedCount,
        lastExecutionShortfallCount: previewEligibleSessionCount - revokedCount,
        skippedAboveRoleCount: aboveRoleCount,
        currentSessionProtected,
        sourcePage: input.sourcePage ?? null,
      },
      sourcePage: input.sourcePage ?? undefined,
    });
  }

  return { ok: true as const, revokedCount, skippedCount: aboveRoleCount };
}

async function databaseClock(client: Prisma.TransactionClient) {
  const [clock] = await client.$queryRaw<Array<{ now: Date }>>`SELECT UTC_TIMESTAMP(3) AS now`;
  if (!(clock?.now instanceof Date) || !Number.isFinite(clock.now.getTime())) throw new Error("Database clock unavailable");
  return clock.now;
}
