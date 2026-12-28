import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MembershipStatus, WorkspaceRole, WorkspaceStatus } from "@prisma/client";
import { AUTH_SESSION_PROVIDER_TYPES } from "@/lib/auth/provider-seam";

const {
  cookiesMock,
  headersMock,
  redirectMock,
  writeAuditLogMock,
  ensureWorkspaceCommercialFoundationMock,
  syncWorkspaceAccessStateMock,
  dbMock,
} = vi.hoisted(() => ({
  cookiesMock: vi.fn(),
  headersMock: vi.fn(),
  redirectMock: vi.fn(),
  writeAuditLogMock: vi.fn(),
  ensureWorkspaceCommercialFoundationMock: vi.fn(),
  syncWorkspaceAccessStateMock: vi.fn(),
  dbMock: {
    $executeRaw: vi.fn(),
    $transaction: vi.fn(),
    accountHold: {findFirst: vi.fn(async () => null)},
    authSession: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    membership: {
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    workspace: {
      findUnique: vi.fn(),
    },
  },
}));

vi.mock("next/headers", () => ({
  cookies: cookiesMock,
  headers: headersMock,
}));

vi.mock("next/navigation", () => ({
  redirect: redirectMock,
}));

vi.mock("@/lib/db", () => ({
  db: dbMock,
}));

vi.mock("@/lib/audit", () => ({
  writeAuditLog: writeAuditLogMock,
  safeWriteAuditLog: writeAuditLogMock,
  recordAuditWriteFailure: vi.fn(),
}));

vi.mock("@/lib/billing/foundation", () => ({
  ensureWorkspaceCommercialFoundation: ensureWorkspaceCommercialFoundationMock,
  syncWorkspaceAccessState: syncWorkspaceAccessStateMock,
}));

import {
  ACTIVE_WORKSPACE_COOKIE,
  MEMBERSHIP_AUTO_ACTIVATED_AUDIT_ACTION,
  AUTH_SESSION_REVOKE_SCOPES,
  AUTH_SESSION_SCOPE_REVOKED_AUDIT_ACTION,
  AUTH_SESSION_WORKSPACE_REALIGNED_AUDIT_ACTION,
  buildAuthSessionRevokeConsistencySummary,
  SESSION_ID_COOKIE,
  activateMembershipIfInvited,
  buildAuthSessionRevokePreviewVsExecutedDelta,
  buildAuthSessionRevokeScopePreview,
  clearSession,
  createSession,
  getCurrentWorkspaceSession,
  getCurrentWorkspaceSessionOrNull,
  getCurrentCaioOperatorSessionOrNull,
  getCurrentExternalMemberScope,
  getCurrentUser,
  getSessionId,
  readPasswordSessionForService,
  rotateCurrentAuthSession,
  revokeWorkspaceAuthSessionsByScope,
  revokeWorkspaceAuthSessionById,
  resolvePreferredMembership,
  setActiveWorkspace,
} from "@/lib/auth/session";
import { buildAuthSessionAnomalyInventorySummary } from "@/lib/auth/session-governance";
import { __resetPackRegistryForTest, registerPackContributions } from "@/lib/extensions/registry-contract";

const ACTIVE_SESSION_EXPIRES_AT = new Date("2099-04-20T00:00:00Z");

function createCookieStore(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));

  return {
    get: vi.fn((name: string) => {
      const value = values.get(name);
      return value ? { name, value } : undefined;
    }),
    set: vi.fn((name: string, value: string) => {
      values.set(name, value);
    }),
    delete: vi.fn((name: string) => {
      values.delete(name);
    }),
    values,
  };
}

function createHeaderStore(initial: Record<string, string> = {}) {
  const values = new Map(
    Object.entries(initial).map(([key, value]) => [key.toLowerCase(), value] as const),
  );

  return {
    get(name: string) {
      return values.get(name.toLowerCase()) ?? null;
    },
  };
}

function buildMembership(workspaceId: string, status: MembershipStatus) {
  return {
    workspaceId,
    status,
    workspace: {
      id: workspaceId,
      name: `Workspace ${workspaceId}`,
      slug: workspaceId,
      systemKey: null,
    },
  };
}

function buildAuthSessionRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: "auth-session-1",
    userId: "user-1",
    activeWorkspaceId: "workspace-1",
    sessionKeyHash: "session-hash-1",
    sourcePage: "/login",
    providerType: AUTH_SESSION_PROVIDER_TYPES.PASSWORD,
    userAgent: "Vitest",
    ipAddress: "127.0.0.1",
    lastSeenAt: new Date("2026-04-05T00:00:00Z"),
    lastWorkspaceSwitchAt: new Date("2026-04-05T00:00:00Z"),
    expiresAt: ACTIVE_SESSION_EXPIRES_AT,
    revokedAt: null,
    user: {
      id: "user-1",
      name: "Owner",
      email: "owner@example.com",
      memberships: [
        buildMembership("workspace-1", MembershipStatus.ACTIVE),
        buildMembership("workspace-2", MembershipStatus.INVITED),
      ],
    },
    ...overrides,
  };
}

describe("getCurrentWorkspaceSessionOrNull", () => {
  // THIS FUNCTION HAD NO TEST, which is worth stating: it decides which
  // workspace a session may act in, and every guarded page reaches it.
  beforeEach(() => {
    vi.clearAllMocks();
    cookiesMock.mockResolvedValue(createCookieStore({ [SESSION_ID_COOKIE]: "session-key-1" }));
    headersMock.mockResolvedValue(createHeaderStore());
    writeAuditLogMock.mockResolvedValue(undefined);
    ensureWorkspaceCommercialFoundationMock.mockResolvedValue(undefined);
    syncWorkspaceAccessStateMock.mockResolvedValue(null);
    dbMock.authSession.updateMany.mockResolvedValue({ count: 0 });
    dbMock.authSession.update.mockResolvedValue({});
    dbMock.membership.updateMany.mockResolvedValue({ count: 0 });
  });

  // The SAME db.membership.findUnique mock serves two call sites: the flat read
  // inside activateMembershipIfInvited, and the rich re-read that builds the
  // session. One shape has to satisfy both.
  function membershipRow(status: MembershipStatus) {
    return {
      workspaceId: "workspace-1",
      userId: "user-1",
      status,
      user: { id: "user-1", name: "Owner", email: "owner@example.com" },
      workspace: {
        id: "workspace-1",
        name: "Workspace workspace-1",
        slug: "workspace-1",
        systemKey: null,
        billingAccount: null,
        trialState: null,
        workerEntitlements: [],
      },
    };
  }

  function seatOn(status: MembershipStatus) {
    dbMock.authSession.findUnique.mockResolvedValue(
      buildAuthSessionRecord({
        activeWorkspaceId: "workspace-1",
        user: {
          id: "user-1",
          name: "Owner",
          email: "owner@example.com",
          memberships: [buildMembership("workspace-1", status)],
        },
      }),
    );
  }

  it("seats a session on a live membership", async () => {
    // CONTROL. Without it, every refusal below would also hold for a function
    // that had stopped returning sessions at all.
    seatOn(MembershipStatus.ACTIVE);
    dbMock.$executeRaw.mockResolvedValue(0);
    dbMock.$transaction.mockImplementation(async (callback: (client: typeof dbMock) => unknown) => callback(dbMock));
    dbMock.workspace.findUnique.mockResolvedValue({ featureFlagsJson: JSON.stringify({ membershipAutoActivation: true }) });
    dbMock.membership.findUnique.mockResolvedValue(membershipRow(MembershipStatus.ACTIVE));

    const session = await getCurrentWorkspaceSessionOrNull();
    expect(session).not.toBeNull();
    expect(session?.workspace.id).toBe("workspace-1");
  });

  // THE MEMBERSHIP IS READ BEFORE THE ACTIVATION ATTEMPT, AND THE ATTEMPT'S
  // ANSWER WAS DISCARDED.
  //
  // activateMembershipIfInvited returns the membership as it stands AFTER the
  // attempt — which is where a concurrent revoke or delete becomes visible. The
  // caller awaited it for its side effect and then carried on with the value it
  // had read beforehand, so a membership revoked during the window still seated
  // a session.
  it("refuses when the membership is revoked during activation", async () => {
    seatOn(MembershipStatus.INVITED);
    // The conditional UPDATE matched nothing: someone else moved the row.
    dbMock.$executeRaw.mockResolvedValue(0);
    // And this is what it moved to.
    dbMock.membership.findUnique.mockResolvedValue(membershipRow(MembershipStatus.INACTIVE));

    await expect(getCurrentWorkspaceSessionOrNull()).resolves.toBeNull();
  });

  it("refuses when the membership is deleted during activation", async () => {
    seatOn(MembershipStatus.INVITED);
    dbMock.$executeRaw.mockResolvedValue(0);
    // The row is gone entirely.
    dbMock.membership.findUnique.mockResolvedValue(null);

    await expect(getCurrentWorkspaceSessionOrNull()).resolves.toBeNull();
  });

  it("refuses an opted-out invited workspace without realigning the auth session", async () => {
    seatOn(MembershipStatus.INVITED);
    dbMock.workspace.findUnique.mockResolvedValue({ featureFlagsJson: JSON.stringify({ membershipAutoActivation: false }) });
    dbMock.membership.findUnique.mockResolvedValue(membershipRow(MembershipStatus.INVITED));

    await expect(getCurrentWorkspaceSessionOrNull()).resolves.toBeNull();

    expect(dbMock.authSession.update).not.toHaveBeenCalled();
    expect(ensureWorkspaceCommercialFoundationMock).not.toHaveBeenCalled();
  });

  it("still seats the session when activation genuinely succeeds", async () => {
    // The invited-to-active path must keep working: this is the case the
    // discarded return value was there to serve.
    seatOn(MembershipStatus.INVITED);
    dbMock.$executeRaw.mockResolvedValue(1);
    dbMock.membership.findUnique.mockResolvedValue(membershipRow(MembershipStatus.ACTIVE));

    const session = await getCurrentWorkspaceSessionOrNull();
    expect(session).not.toBeNull();
    expect(session?.workspace.id).toBe("workspace-1");
  });
});

describe("resolvePreferredMembership", () => {
  const memberships = [
    {
      workspaceId: "inactive-workspace",
      status: MembershipStatus.INACTIVE,
    },
    {
      workspaceId: "invited-workspace",
      status: MembershipStatus.INVITED,
    },
    {
      workspaceId: "active-workspace",
      status: MembershipStatus.ACTIVE,
    },
  ] as const;

  it("prefers the active workspace cookie when it matches an active membership", () => {
    expect(resolvePreferredMembership([...memberships], "active-workspace")).toEqual(memberships[2]);
  });

  it("falls back to the invited workspace cookie when it has not been activated yet", () => {
    expect(resolvePreferredMembership([...memberships], "invited-workspace")).toEqual(memberships[1]);
  });

  it("falls back to the first active membership when the cookie is missing or stale", () => {
    expect(resolvePreferredMembership([...memberships], undefined)).toEqual(memberships[2]);
    expect(resolvePreferredMembership([...memberships], "missing-workspace")).toEqual(memberships[2]);
  });

  it("ignores inactive memberships when choosing the workspace session", () => {
    expect(
      resolvePreferredMembership(
        [
          {
            workspaceId: "only-inactive",
            status: MembershipStatus.INACTIVE,
          },
          {
            workspaceId: "only-invited",
            status: MembershipStatus.INVITED,
          },
        ],
        "only-inactive",
      ),
    ).toEqual({
      workspaceId: "only-invited",
      status: MembershipStatus.INVITED,
    });
  });
  // THE CASE THE TEST ABOVE CANNOT REACH.
  //
  // That fixture carries an INVITED membership alongside the INACTIVE one, so
  // the INVITED arm answers and the INACTIVE filter is never load-bearing. A
  // user whose memberships are ALL inactive takes a different path: both
  // filtered arms come back empty, and the final fallback reads the UNFILTERED
  // list.
  //
  // An inactive membership is a revoked or deactivated one. Returning it is not
  // a cosmetic preference — every caller treats the answer as the workspace
  // this session may act in.
  it("refuses to seat a session on an inactive membership when nothing else remains", () => {
    const allInactive = [
      { workspaceId: "revoked-a", status: MembershipStatus.INACTIVE },
      { workspaceId: "revoked-b", status: MembershipStatus.INACTIVE },
    ];
    expect(resolvePreferredMembership([...allInactive], undefined)).toBeNull();
    // Naming the workspace in the cookie must not change the answer: the cookie
    // is client-supplied, and an inactive membership is inactive whether or not
    // the client asks for it by name.
    expect(resolvePreferredMembership([...allInactive], "revoked-a")).toBeNull();
    // CONTROL: the same call with one ACTIVE membership still resolves, so this
    // is about the INACTIVE status and not about the function having stopped
    // answering.
    expect(
      resolvePreferredMembership(
        [...allInactive, { workspaceId: "live", status: MembershipStatus.ACTIVE }],
        undefined,
      ),
    ).toEqual({ workspaceId: "live", status: MembershipStatus.ACTIVE });
  });

  it("returns null for an empty membership list", () => {
    // This held by accident before, because the fallback chain ended in
    // `?? null`. Asserted so that removing the inactive fallback cannot break
    // it on the way past.
    expect(resolvePreferredMembership([], undefined)).toBeNull();
    expect(resolvePreferredMembership([], "any-workspace")).toBeNull();
  });
});

describe("auth session substrate", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    cookiesMock.mockResolvedValue(createCookieStore());
    headersMock.mockResolvedValue(createHeaderStore());
    writeAuditLogMock.mockResolvedValue(undefined);
    ensureWorkspaceCommercialFoundationMock.mockResolvedValue(undefined);
    syncWorkspaceAccessStateMock.mockResolvedValue(null);
    dbMock.$executeRaw.mockResolvedValue(0);
    dbMock.$transaction.mockImplementation(async (callback: (client: typeof dbMock) => unknown) => callback(dbMock));
    dbMock.workspace.findUnique.mockResolvedValue({ featureFlagsJson: JSON.stringify({ membershipAutoActivation: true }) });
    dbMock.membership.updateMany.mockResolvedValue({ count: 0 });
    dbMock.authSession.updateMany.mockResolvedValue({ count: 0 });
  });

  it("activates only an opted-in member and writes transition audit in the CAS transaction", async () => {
    dbMock.$executeRaw.mockResolvedValue(1);
    dbMock.membership.findUnique.mockResolvedValue({
      workspaceId: "workspace-1",
      userId: "user-1",
      status: MembershipStatus.ACTIVE,
    });

    const membership = await activateMembershipIfInvited({
      workspaceId: "workspace-1",
      userId: "user-1",
    });

    expect(dbMock.membership.updateMany).not.toHaveBeenCalled();
    expect(dbMock.$transaction).toHaveBeenCalledTimes(1);
    expect(dbMock.$executeRaw).toHaveBeenCalledTimes(1);
    const [query, ...values] = dbMock.$executeRaw.mock.calls[0] ?? [];
    expect(Array.from(query as TemplateStringsArray).join("?")).toContain(
      "UPDATE `Membership`",
    );
    expect(Array.from(query as TemplateStringsArray).join("?")).toContain(
      "AND `status` = ?",
    );
    expect(values).toEqual([
      MembershipStatus.ACTIVE,
      "workspace-1",
      "user-1",
      MembershipStatus.INVITED,
    ]);
    expect(writeAuditLogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        actionType: MEMBERSHIP_AUTO_ACTIVATED_AUDIT_ACTION,
        actor: "user-1",
        actorType: "USER",
      }),
      { client: dbMock },
    );
    expect(membership).toEqual(
      expect.objectContaining({ status: MembershipStatus.ACTIVE }),
    );
  });

  it("keeps legacy workspaces with a missing key on the enabled activation behavior", async () => {
    dbMock.workspace.findUnique.mockResolvedValue({ featureFlagsJson: null });
    dbMock.$executeRaw.mockResolvedValue(1);
    dbMock.membership.findUnique.mockResolvedValue({ status: MembershipStatus.ACTIVE });

    const membership = await activateMembershipIfInvited({ workspaceId: "workspace-1", userId: "user-1" });

    expect(membership?.status).toBe(MembershipStatus.ACTIVE);
    expect(dbMock.$transaction).toHaveBeenCalledTimes(1);
    expect(writeAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({
      actionType: MEMBERSHIP_AUTO_ACTIVATED_AUDIT_ACTION,
      actorType: "USER",
    }), { client: dbMock });
  });

  it("keeps invited memberships inactive when the workspace explicitly opts out", async () => {
    dbMock.workspace.findUnique.mockResolvedValue({ featureFlagsJson: JSON.stringify({ membershipAutoActivation: false }) });
    dbMock.membership.findUnique.mockResolvedValue({ status: MembershipStatus.INVITED });

    const membership = await activateMembershipIfInvited({ workspaceId: "workspace-1", userId: "user-1" });

    expect(membership?.status).toBe(MembershipStatus.INVITED);
    expect(dbMock.$transaction).not.toHaveBeenCalled();
    expect(writeAuditLogMock).not.toHaveBeenCalled();
  });

  it("uses the DB-backed auth session as the current user truth and ignores the legacy email cookie", async () => {
    cookiesMock.mockResolvedValue(
      createCookieStore({
        "helm-demo-session": "legacy@example.com",
      }),
    );

    expect(await getCurrentUser()).toBeNull();
    expect(dbMock.authSession.findUnique).not.toHaveBeenCalled();
  });

  it("returns only memberships allowed by a private deployment", async () => {
    vi.stubEnv("HELM_DEPLOYMENT_ENTRY_PROFILE", "tenant");
    vi.stubEnv("HELM_DEPLOYMENT_ENTRY_HOME_PATH", "/tenant/home");
    vi.stubEnv("HELM_DEPLOYMENT_ALLOWED_WORKSPACE_SLUGS", "workspace-2");
    const cookieStore = createCookieStore({
      [SESSION_ID_COOKIE]: "current-session",
    });
    cookiesMock.mockResolvedValue(cookieStore);
    dbMock.authSession.findUnique.mockResolvedValue(buildAuthSessionRecord());

    const user = await getCurrentUser();

    expect(user?.memberships.map((membership) => membership.workspaceId)).toEqual([
      "workspace-2",
    ]);
  });

  it("clears cookies and revokes the session when authSession points to a missing user", async () => {
    const cookieStore = createCookieStore({
      [SESSION_ID_COOKIE]: "corrupt-session-token",
      [ACTIVE_WORKSPACE_COOKIE]: "workspace-1",
    });
    cookiesMock.mockResolvedValue(cookieStore);
    dbMock.authSession.findUnique.mockRejectedValueOnce(
      new Error(
        "Invalid `prisma.authSession.findUnique()` invocation:\n\nInconsistent query result: Field user is required to return data, got `null` instead.",
      ),
    );

    expect(await getCurrentUser()).toBeNull();
    expect(dbMock.authSession.updateMany).toHaveBeenCalledWith({
      where: {
        sessionKeyHash: expect.any(String),
        revokedAt: null,
      },
      data: {
        revokedAt: expect.any(Date),
        lastSeenAt: expect.any(Date),
      },
    });
    expect(cookieStore.delete).toHaveBeenCalledWith(SESSION_ID_COOKIE);
    expect(cookieStore.delete).toHaveBeenCalledWith(ACTIVE_WORKSPACE_COOKIE);
  });

  it("does not throw when clearing corrupt session cookies in readonly cookie context", async () => {
    const cookieStore = createCookieStore({
      [SESSION_ID_COOKIE]: "corrupt-session-token",
      [ACTIVE_WORKSPACE_COOKIE]: "workspace-1",
    });
    cookieStore.delete.mockImplementation(() => {
      throw new Error(
        "Cookies can only be modified in a Server Action or Route Handler. Read more: https://nextjs.org/docs/app/api-reference/functions/cookies#options",
      );
    });
    cookiesMock.mockResolvedValue(cookieStore);
    dbMock.authSession.findUnique.mockRejectedValueOnce(
      new Error(
        "Invalid `prisma.authSession.findUnique()` invocation:\n\nInconsistent query result: Field user is required to return data, got `null` instead.",
      ),
    );

    await expect(getCurrentUser()).resolves.toBeNull();
    expect(dbMock.authSession.updateMany).toHaveBeenCalled();
  });

  // The storage double enforces the MySQL baseline's VARCHAR(191), rather
  // than accepting the oversized metadata that used to abort valid logins.
  it.each([190, 191, 192, 512, 1024])(
    "creates a usable session with a %i-character user agent",
    async (length) => {
      const cookieStore = createCookieStore();
      cookiesMock.mockResolvedValue(cookieStore);
      headersMock.mockResolvedValue(createHeaderStore({ "user-agent": `  ${"a".repeat(length)}  ` }));
      dbMock.authSession.create.mockImplementationOnce(async ({ data }) => {
        if (data.userAgent.length > 191) throw new Error("P2000: AuthSession.userAgent");
        return { id: "bounded-session" };
      });

      await expect(createSession({ userId: "user-1", email: "owner@example.com" }))
        .resolves.toEqual({ id: "bounded-session" });

      expect(dbMock.authSession.create.mock.calls[0][0].data.userAgent)
        .toBe("a".repeat(Math.min(length, 191)));
      expect(cookieStore.values.get(SESSION_ID_COOKIE)).toEqual(expect.any(String));
    },
  );

  it.each([
    ["a".repeat(191), "previous", "a".repeat(191)],
    ["a".repeat(192), "previous", "a".repeat(191)],
    ["a".repeat(1024), "previous", "a".repeat(191)],
    [undefined, "b".repeat(512), "b".repeat(191)],
    ["  ", "b".repeat(512), "b".repeat(191)],
    [undefined, null, undefined],
  ])("rotates a session with bounded current or fallback user-agent metadata (%#)", async (current, previous, expected) => {
    const cookieStore = createCookieStore({ [SESSION_ID_COOKIE]: "current-session" });
    cookiesMock.mockResolvedValue(cookieStore);
    headersMock.mockResolvedValue(createHeaderStore(current ? { "user-agent": current } : {}));
    dbMock.authSession.findUnique.mockResolvedValueOnce(buildAuthSessionRecord({ userAgent: previous }));
    dbMock.authSession.create.mockImplementationOnce(async ({ data }) => {
      if (data.userAgent && data.userAgent.length > 191) throw new Error("P2000: AuthSession.userAgent");
      return buildAuthSessionRecord({ ...data, id: "bounded-rotation" });
    });
    dbMock.authSession.update.mockResolvedValue({});

    await expect(rotateCurrentAuthSession()).resolves.toEqual({ ok: true, sessionId: "bounded-rotation" });

    expect(dbMock.authSession.create.mock.calls[0][0].data.userAgent).toBe(expected);
    expect(cookieStore.values.get(SESSION_ID_COOKIE)).not.toBe("current-session");
    expect(dbMock.authSession.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ revokedAt: expect.any(Date) }),
    }));
  });

  it.each([undefined, "  "])("creates a session without user-agent metadata (%#)", async (current) => {
    cookiesMock.mockResolvedValue(createCookieStore());
    headersMock.mockResolvedValue(createHeaderStore(current ? { "user-agent": current } : {}));
    dbMock.authSession.create.mockResolvedValueOnce({ id: "no-agent-session" });
    await expect(createSession({ userId: "user-1", email: "owner@example.com" }))
      .resolves.toEqual({ id: "no-agent-session" });
    expect(dbMock.authSession.create.mock.calls[0][0].data.userAgent).toBeUndefined();
  });

  it("creates a session record, revokes the previous session, and stores only opaque cookies", async () => {
    const cookieStore = createCookieStore({
      [SESSION_ID_COOKIE]: "stale-session",
    });
    cookiesMock.mockResolvedValue(cookieStore);
    headersMock.mockResolvedValue(
      createHeaderStore({
        "user-agent": "Vitest Browser",
        "x-forwarded-for": "203.0.113.1, 203.0.113.2",
      }),
    );
    dbMock.authSession.findUnique.mockResolvedValueOnce(buildAuthSessionRecord());
    dbMock.authSession.update.mockResolvedValue({});
    dbMock.authSession.create.mockResolvedValue({
      id: "auth-session-2",
      expiresAt: ACTIVE_SESSION_EXPIRES_AT,
    });

    await createSession({
      userId: "user-2",
      email: "alice@example.com",
      workspaceId: "workspace-2",
      sourcePage: "/login",
      providerType: AUTH_SESSION_PROVIDER_TYPES.PASSWORD,
    });

    expect(dbMock.authSession.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "auth-session-1" },
        data: expect.objectContaining({
          revokedAt: expect.any(Date),
        }),
      }),
    );
    expect(dbMock.authSession.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: "user-2",
          activeWorkspaceId: "workspace-2",
          sessionKeyHash: expect.any(String),
          sourcePage: "/login",
          providerType: AUTH_SESSION_PROVIDER_TYPES.PASSWORD,
          userAgent: "Vitest Browser",
          ipAddress: "203.0.113.1",
        }),
      }),
    );
    expect(cookieStore.set).toHaveBeenCalledWith(
      SESSION_ID_COOKIE,
      expect.any(String),
      expect.objectContaining({
        httpOnly: true,
      }),
    );
    expect(cookieStore.set).toHaveBeenCalledWith(
      ACTIVE_WORKSPACE_COOKIE,
      "workspace-2",
      expect.objectContaining({
        httpOnly: true,
      }),
    );
    expect(cookieStore.delete).toHaveBeenCalledWith("helm-demo-session");
    expect(writeAuditLogMock).toHaveBeenCalled();
  });

  it("still creates a new session when existing session cookie points to a missing user relation", async () => {
    const cookieStore = createCookieStore({
      [SESSION_ID_COOKIE]: "corrupt-session-token",
    });
    cookiesMock.mockResolvedValue(cookieStore);
    headersMock.mockResolvedValue(
      createHeaderStore({
        "user-agent": "Signup Browser",
        "x-forwarded-for": "203.0.113.11",
      }),
    );
    dbMock.authSession.findUnique.mockRejectedValueOnce(
      new Error(
        "Invalid `prisma.authSession.findUnique()` invocation:\n\nInconsistent query result: Field user is required to return data, got `null` instead.",
      ),
    );
    dbMock.authSession.create.mockResolvedValue({
      id: "auth-session-new",
      expiresAt: ACTIVE_SESSION_EXPIRES_AT,
    });

    await createSession({
      userId: "user-2",
      email: "alice@example.com",
      workspaceId: "workspace-2",
      sourcePage: "/api/auth/dingtalk/callback",
      providerType: AUTH_SESSION_PROVIDER_TYPES.DINGTALK_OAUTH,
    });

    expect(dbMock.authSession.updateMany).toHaveBeenCalledWith({
      where: {
        sessionKeyHash: expect.any(String),
        revokedAt: null,
      },
      data: {
        revokedAt: expect.any(Date),
        lastSeenAt: expect.any(Date),
      },
    });
    expect(dbMock.authSession.create).toHaveBeenCalled();
  });

  it("rejects session creation for a workspace outside a private deployment", async () => {
    vi.stubEnv("HELM_DEPLOYMENT_ENTRY_PROFILE", "tenant");
    vi.stubEnv("HELM_DEPLOYMENT_ENTRY_HOME_PATH", "/tenant/home");
    vi.stubEnv("HELM_DEPLOYMENT_ALLOWED_WORKSPACE_SLUGS", "workspace-1");
    dbMock.workspace.findUnique.mockResolvedValue({
      slug: "workspace-2",
      systemKey: null,
    });

    await expect(
      createSession({
        userId: "user-2",
        email: "alice@example.com",
        workspaceId: "workspace-2",
        sourcePage: "/api/auth/dingtalk/callback",
        providerType: AUTH_SESSION_PROVIDER_TYPES.DINGTALK_OAUTH,
      }),
    ).rejects.toThrow("Workspace unavailable for this deployment");

    expect(dbMock.authSession.create).not.toHaveBeenCalled();
  });

  it("rotates the current auth session explicitly and records rotation audit", async () => {
    const cookieStore = createCookieStore({
      [SESSION_ID_COOKIE]: "current-session",
      [ACTIVE_WORKSPACE_COOKIE]: "workspace-1",
    });
    cookiesMock.mockResolvedValue(cookieStore);
    headersMock.mockResolvedValue(
      createHeaderStore({
        "user-agent": "Rotated Browser",
        "x-forwarded-for": "203.0.113.9",
      }),
    );
    dbMock.authSession.findUnique.mockResolvedValueOnce(
      buildAuthSessionRecord({
        expiresAt: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000),
      }),
    );
    dbMock.authSession.create.mockResolvedValueOnce(
      buildAuthSessionRecord({
        id: "auth-session-rotated",
        sessionKeyHash: "session-hash-rotated",
        expiresAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
        userAgent: "Rotated Browser",
        ipAddress: "203.0.113.9",
      }),
    );
    dbMock.authSession.update.mockResolvedValue({});
    const result = await rotateCurrentAuthSession({ sourcePage: "/settings" });

    expect(result).toEqual({
      ok: true,
      sessionId: "auth-session-rotated",
    });
    expect(dbMock.authSession.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: "user-1",
          activeWorkspaceId: "workspace-1",
          providerType: AUTH_SESSION_PROVIDER_TYPES.PASSWORD,
          sourcePage: "/login",
        }),
      }),
    );
    expect(writeAuditLogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        actionType: "AUTH_SESSION_ROTATED",
        targetId: "auth-session-rotated",
        payload: expect.objectContaining({
          entrySourcePage: "/login",
          actionSourcePage: "/settings",
        }),
        sourcePage: "/settings",
      }),
    );
    expect(cookieStore.set).toHaveBeenCalledWith(
      SESSION_ID_COOKIE,
      expect.any(String),
      expect.objectContaining({
        httpOnly: true,
      }),
    );
  });

  it("updates the active workspace on the session record instead of trusting the cookie alone", async () => {
    const cookieStore = createCookieStore({
      [SESSION_ID_COOKIE]: "current-session",
    });
    cookiesMock.mockResolvedValue(cookieStore);
    dbMock.authSession.findUnique.mockResolvedValue(buildAuthSessionRecord());
    dbMock.membership.findUnique.mockResolvedValue({
      workspaceId: "workspace-2",
      status: MembershipStatus.ACTIVE,
      workspace: {
        id: "workspace-2",
        name: "Ops Workspace",
        slug: "workspace-2",
        systemKey: null,
      },
    });
    dbMock.authSession.update.mockResolvedValue({});

    await setActiveWorkspace("workspace-2");

    expect(dbMock.authSession.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "auth-session-1" },
        data: expect.objectContaining({
          activeWorkspaceId: "workspace-2",
          lastWorkspaceSwitchAt: expect.any(Date),
        }),
      }),
    );
    expect(cookieStore.set).toHaveBeenCalledWith(
      ACTIVE_WORKSPACE_COOKIE,
      "workspace-2",
      expect.objectContaining({
        httpOnly: true,
      }),
    );
    expect(writeAuditLogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        actionType: "AUTH_SESSION_WORKSPACE_SWITCHED",
        targetId: "auth-session-1",
      }),
    );
  });

  it("rejects a workspace switch outside the private deployment allowlist", async () => {
    vi.stubEnv("HELM_DEPLOYMENT_ENTRY_PROFILE", "tenant");
    vi.stubEnv("HELM_DEPLOYMENT_ENTRY_HOME_PATH", "/tenant/home");
    vi.stubEnv("HELM_DEPLOYMENT_ALLOWED_WORKSPACE_SLUGS", "workspace-1");
    const cookieStore = createCookieStore({
      [SESSION_ID_COOKIE]: "current-session",
    });
    cookiesMock.mockResolvedValue(cookieStore);
    dbMock.authSession.findUnique.mockResolvedValue(buildAuthSessionRecord());
    dbMock.membership.findUnique.mockResolvedValue({
      workspaceId: "workspace-2",
      status: MembershipStatus.ACTIVE,
      workspace: {
        id: "workspace-2",
        name: "Other workspace",
        slug: "workspace-2",
        systemKey: null,
      },
    });

    await expect(setActiveWorkspace("workspace-2")).rejects.toThrow(
      "Workspace unavailable for this deployment",
    );
    expect(dbMock.authSession.update).not.toHaveBeenCalled();
  });

  it("adds a workspace-switch marker when the current workspace is realigned from memberships", async () => {
    const cookieStore = createCookieStore({
      [SESSION_ID_COOKIE]: "current-session",
      [ACTIVE_WORKSPACE_COOKIE]: "workspace-1",
    });
    cookiesMock.mockResolvedValue(cookieStore);
    dbMock.authSession.findUnique.mockResolvedValue(
      buildAuthSessionRecord({
        activeWorkspaceId: "workspace-2",
        user: {
          id: "user-1",
          name: "Owner",
          email: "owner@example.com",
          memberships: [
            buildMembership("workspace-1", MembershipStatus.ACTIVE),
            buildMembership("workspace-2", MembershipStatus.INACTIVE),
          ],
        },
      }),
    );
    dbMock.membership.findUnique.mockResolvedValue({
      workspaceId: "workspace-1",
      userId: "user-1",
      status: MembershipStatus.ACTIVE,
      user: {
        id: "user-1",
        name: "Owner",
        email: "owner@example.com",
      },
      workspace: {
        id: "workspace-1",
        name: "Workspace workspace-1",
        billingAccount: null,
        trialState: null,
        workerEntitlements: [],
      },
    });
    dbMock.authSession.update.mockResolvedValue({});

    const session = await getCurrentWorkspaceSession();

    expect(session.workspace.id).toBe("workspace-1");
    expect(dbMock.authSession.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "auth-session-1" },
        data: expect.objectContaining({
          activeWorkspaceId: "workspace-1",
          lastSeenAt: expect.any(Date),
          lastWorkspaceSwitchAt: expect.any(Date),
        }),
      }),
    );
    expect(cookieStore.set).toHaveBeenCalledWith(
      ACTIVE_WORKSPACE_COOKIE,
      "workspace-1",
      expect.objectContaining({
        httpOnly: true,
      }),
    );
    expect(writeAuditLogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "workspace-1",
        userId: "user-1",
        actionType: AUTH_SESSION_WORKSPACE_REALIGNED_AUDIT_ACTION,
        targetId: "auth-session-1",
        sourcePage: "/auth/session",
        payload: expect.objectContaining({
          previousWorkspaceId: "workspace-2",
          realignedWorkspaceId: "workspace-1",
        }),
      }),
    );
  });

  it("revokes the current auth session when logging out", async () => {
    const cookieStore = createCookieStore({
      [SESSION_ID_COOKIE]: "current-session",
      [ACTIVE_WORKSPACE_COOKIE]: "workspace-1",
    });
    cookiesMock.mockResolvedValue(cookieStore);
    dbMock.authSession.findUnique.mockResolvedValue(buildAuthSessionRecord());
    dbMock.authSession.update.mockResolvedValue({});

    await clearSession();

    expect(dbMock.authSession.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "auth-session-1" },
        data: expect.objectContaining({
          revokedAt: expect.any(Date),
        }),
      }),
    );
    expect(cookieStore.delete).toHaveBeenCalledWith(SESSION_ID_COOKIE);
    expect(cookieStore.delete).toHaveBeenCalledWith(ACTIVE_WORKSPACE_COOKIE);
    expect(cookieStore.delete).toHaveBeenCalledWith("helm-demo-session");
    expect(writeAuditLogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        actionType: "AUTH_SESSION_REVOKED",
        targetId: "auth-session-1",
      }),
    );
  });

  it("cannot authorize through a stale workspace cookie after its auth session is cleared", async () => {
    const cookieStore = createCookieStore({
      [SESSION_ID_COOKIE]: "current-session",
      [ACTIVE_WORKSPACE_COOKIE]: "workspace-1",
    });
    cookiesMock.mockResolvedValue(cookieStore);
    dbMock.authSession.findUnique.mockResolvedValue(buildAuthSessionRecord());
    dbMock.authSession.update.mockResolvedValue({});

    await clearSession();

    await expect(getCurrentWorkspaceSessionOrNull()).resolves.toBeNull();
    expect(cookieStore.get(SESSION_ID_COOKIE)).toBeUndefined();
    expect(dbMock.authSession.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "auth-session-1" },
      data: expect.objectContaining({ revokedAt: expect.any(Date) }),
    }));
  });

  it("still clears auth cookies when sqlite revocation write hits readonly mode", async () => {
    const cookieStore = createCookieStore({
      [SESSION_ID_COOKIE]: "current-session",
      [ACTIVE_WORKSPACE_COOKIE]: "workspace-1",
    });
    cookiesMock.mockResolvedValue(cookieStore);
    dbMock.authSession.findUnique.mockResolvedValue(buildAuthSessionRecord());
    dbMock.authSession.update.mockRejectedValue(new Error("attempt to write a readonly database"));

    await expect(clearSession()).resolves.toBeUndefined();

    expect(cookieStore.delete).toHaveBeenCalledWith(SESSION_ID_COOKIE);
    expect(cookieStore.delete).toHaveBeenCalledWith(ACTIVE_WORKSPACE_COOKIE);
    expect(cookieStore.delete).toHaveBeenCalledWith("helm-demo-session");
  });

  it("revokes another workspace auth session through the org-admin helper", async () => {
    dbMock.authSession.findUnique.mockResolvedValue(buildAuthSessionRecord());
    dbMock.authSession.update.mockResolvedValue({});

    const result = await revokeWorkspaceAuthSessionById({
      sessionId: "auth-session-1",
      workspaceId: "workspace-1",
      userId: "user-9",
      actor: "Admin",
      sourcePage: "/settings",
    });

    expect(result).toEqual({ ok: true });
    expect(dbMock.authSession.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "auth-session-1" },
      }),
    );
    expect(writeAuditLogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        actionType: "AUTH_SESSION_REVOKED",
        targetId: "auth-session-1",
      }),
    );
  });

  it("revokes only stale active sessions for the workspace scope", async () => {
    dbMock.authSession.findMany.mockResolvedValue([
      buildAuthSessionRecord({
        id: "stale-session-1",
        lastSeenAt: new Date("2026-03-20T00:00:00Z"),
      }),
    ]);
    dbMock.authSession.update.mockResolvedValue({});

    const result = await revokeWorkspaceAuthSessionsByScope({
      scope: AUTH_SESSION_REVOKE_SCOPES.STALE_ACTIVE,
      workspaceId: "workspace-1",
      userId: "user-1",
      actor: "Owner",
      currentSessionId: "current-session",
      sourcePage: "/settings",
    });

    expect(result).toEqual({ ok: true, revokedCount: 1 });
    expect(dbMock.authSession.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          activeWorkspaceId: "workspace-1",
        }),
      }),
    );
    expect(dbMock.authSession.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "stale-session-1" },
      }),
    );
    expect(writeAuditLogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        actionType: AUTH_SESSION_SCOPE_REVOKED_AUDIT_ACTION,
        targetId: "workspace-1",
        payload: expect.objectContaining({
          scope: AUTH_SESSION_REVOKE_SCOPES.STALE_ACTIVE,
          previewEligibleSessionCount: 1,
          revokedCount: 1,
          lastExecutionShortfallCount: 0,
          currentSessionProtected: false,
        }),
      }),
    );
  });

  it("protects the current session when it matches the revoke scope", async () => {
    dbMock.authSession.findMany.mockResolvedValue([
      buildAuthSessionRecord({
        id: "current-session",
        lastSeenAt: new Date("2026-03-18T00:00:00Z"),
      }),
      buildAuthSessionRecord({
        id: "stale-session-2",
        lastSeenAt: new Date("2026-03-20T00:00:00Z"),
      }),
    ]);
    dbMock.authSession.update.mockResolvedValue({});

    const result = await revokeWorkspaceAuthSessionsByScope({
      scope: AUTH_SESSION_REVOKE_SCOPES.STALE_ACTIVE,
      workspaceId: "workspace-1",
      userId: "user-1",
      actor: "Owner",
      currentSessionId: "current-session",
      sourcePage: "/settings",
    });

    expect(result).toEqual({ ok: true, revokedCount: 1 });
    expect(dbMock.authSession.update).toHaveBeenCalledTimes(1);
    expect(dbMock.authSession.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "stale-session-2" },
      }),
    );
    expect(writeAuditLogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          scope: AUTH_SESSION_REVOKE_SCOPES.STALE_ACTIVE,
          previewEligibleSessionCount: 1,
          revokedCount: 1,
          lastExecutionShortfallCount: 0,
          currentSessionProtected: true,
        }),
      }),
    );
  });

  it("revokes only legacy-provider sessions for the legacy scope", async () => {
    dbMock.authSession.findMany.mockResolvedValue([
      buildAuthSessionRecord({
        id: "legacy-session-1",
        providerType: null,
      }),
    ]);
    dbMock.authSession.update.mockResolvedValue({});

    const result = await revokeWorkspaceAuthSessionsByScope({
      scope: AUTH_SESSION_REVOKE_SCOPES.LEGACY_PROVIDER,
      workspaceId: "workspace-1",
      userId: "user-1",
      actor: "Owner",
      sourcePage: "/settings",
    });

    expect(result).toEqual({ ok: true, revokedCount: 1 });
    expect(dbMock.authSession.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          activeWorkspaceId: "workspace-1",
        }),
      }),
    );
    expect(dbMock.authSession.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "legacy-session-1" },
      }),
    );
  });

  it("revokes other active sessions without adding stale or legacy-only filters", async () => {
    dbMock.authSession.findMany.mockResolvedValue([
      buildAuthSessionRecord({
        id: "other-session-1",
      }),
      buildAuthSessionRecord({
        id: "other-session-2",
      }),
    ]);
    dbMock.authSession.update.mockResolvedValue({});

    const result = await revokeWorkspaceAuthSessionsByScope({
      scope: AUTH_SESSION_REVOKE_SCOPES.OTHER_ACTIVE,
      workspaceId: "workspace-1",
      userId: "user-1",
      actor: "Owner",
      currentSessionId: "current-session",
      sourcePage: "/settings",
    });

    expect(result).toEqual({ ok: true, revokedCount: 2 });
    expect(dbMock.authSession.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          activeWorkspaceId: "workspace-1",
        }),
      }),
    );
    const where = dbMock.authSession.findMany.mock.calls.at(-1)?.[0]?.where;
    expect(where).not.toHaveProperty("providerType");
    expect(where).not.toHaveProperty("lastSeenAt");
    expect(dbMock.authSession.update).toHaveBeenCalledTimes(2);
  });

  it("builds live revoke preview and current-session review scopes from active sessions", () => {
    const preview = buildAuthSessionRevokeScopePreview({
      authSessions: [
        buildAuthSessionRecord({
          id: "current-session",
          providerType: null,
          sourcePage: null,
          activeWorkspaceId: "workspace-1",
          lastSeenAt: new Date("2026-03-18T00:00:00Z"),
          lastWorkspaceSwitchAt: null,
          user: {
            id: "user-1",
            name: "Owner",
            email: "owner@example.com",
            memberships: [buildMembership("workspace-2", MembershipStatus.ACTIVE)],
          },
        }),
        buildAuthSessionRecord({
          id: "mismatch-session",
          providerType: AUTH_SESSION_PROVIDER_TYPES.PARTICIPANT_PORTAL,
          sourcePage: "/login",
        }),
      ],
      currentSessionId: "current-session",
      now: new Date("2026-04-06T00:00:00Z"),
    });

    expect(preview.liveRevokeScopeSummary).toEqual([
      { scope: "STALE_ACTIVE", eligibleSessionCount: 0, currentSessionProtected: true },
      { scope: "LEGACY_PROVIDER", eligibleSessionCount: 0, currentSessionProtected: true },
      { scope: "MISSING_SOURCE_PAGE", eligibleSessionCount: 0, currentSessionProtected: true },
      {
        scope: "MISSING_WORKSPACE_SWITCH_MARKER",
        eligibleSessionCount: 0,
        currentSessionProtected: true,
      },
      {
        scope: "PROVIDER_SOURCE_MISMATCH",
        eligibleSessionCount: 1,
        currentSessionProtected: false,
      },
      {
        scope: "WORKSPACE_MEMBERSHIP_MISMATCH",
        eligibleSessionCount: 0,
        currentSessionProtected: true,
      },
      { scope: "OTHER_ACTIVE", eligibleSessionCount: 1, currentSessionProtected: true },
    ]);
    expect(preview.currentSessionReviewScopeSummary).toEqual([
      "STALE_ACTIVE",
      "LEGACY_PROVIDER",
      "MISSING_SOURCE_PAGE",
      "MISSING_WORKSPACE_SWITCH_MARKER",
      "WORKSPACE_MEMBERSHIP_MISMATCH",
    ]);
  });

  it("builds preview-vs-executed revoke delta truth by scope", () => {
    const delta = buildAuthSessionRevokePreviewVsExecutedDelta({
      liveRevokeScopeSummary: [
        {
          scope: AUTH_SESSION_REVOKE_SCOPES.STALE_ACTIVE,
          eligibleSessionCount: 1,
          currentSessionProtected: true,
        },
        {
          scope: AUTH_SESSION_REVOKE_SCOPES.LEGACY_PROVIDER,
          eligibleSessionCount: 0,
          currentSessionProtected: true,
        },
        {
          scope: AUTH_SESSION_REVOKE_SCOPES.MISSING_SOURCE_PAGE,
          eligibleSessionCount: 0,
          currentSessionProtected: false,
        },
      ],
      scopedSessionRevokeAudits: [
        {
          createdAt: new Date("2026-04-05T01:45:00Z"),
          payload: JSON.stringify({
            scope: AUTH_SESSION_REVOKE_SCOPES.STALE_ACTIVE,
            previewEligibleSessionCount: 2,
            revokedCount: 1,
          }),
        },
        {
          createdAt: new Date("2026-04-05T01:44:00Z"),
          payload: JSON.stringify({
            scope: AUTH_SESSION_REVOKE_SCOPES.LEGACY_PROVIDER,
            previewEligibleSessionCount: 1,
            revokedCount: 1,
          }),
        },
      ],
    });

    expect(delta.find((item) => item.scope === AUTH_SESSION_REVOKE_SCOPES.STALE_ACTIVE)).toEqual({
      scope: AUTH_SESSION_REVOKE_SCOPES.STALE_ACTIVE,
      liveEligibleSessionCount: 1,
      currentSessionProtected: true,
      lastExecutedAt: new Date("2026-04-05T01:45:00Z"),
      lastExecutedEligibleSessionCount: 2,
      lastExecutedRevokedSessionCount: 1,
      lastExecutionShortfallCount: 1,
      previewEligibleDeltaCount: -1,
    });
    expect(delta.find((item) => item.scope === AUTH_SESSION_REVOKE_SCOPES.LEGACY_PROVIDER)).toEqual({
      scope: AUTH_SESSION_REVOKE_SCOPES.LEGACY_PROVIDER,
      liveEligibleSessionCount: 0,
      currentSessionProtected: true,
      lastExecutedAt: new Date("2026-04-05T01:44:00Z"),
      lastExecutedEligibleSessionCount: 1,
      lastExecutedRevokedSessionCount: 1,
      lastExecutionShortfallCount: 0,
      previewEligibleDeltaCount: -1,
    });
    expect(
      delta.find((item) => item.scope === AUTH_SESSION_REVOKE_SCOPES.MISSING_SOURCE_PAGE),
    ).toEqual({
      scope: AUTH_SESSION_REVOKE_SCOPES.MISSING_SOURCE_PAGE,
      liveEligibleSessionCount: 0,
      currentSessionProtected: false,
      lastExecutedAt: null,
      lastExecutedEligibleSessionCount: null,
      lastExecutedRevokedSessionCount: null,
      lastExecutionShortfallCount: null,
      previewEligibleDeltaCount: null,
    });
  });

  it("builds live auth-session anomaly inventory truth", () => {
    const inventory = buildAuthSessionAnomalyInventorySummary({
      authSessions: [
        buildAuthSessionRecord({
          id: "current-session",
          providerType: null,
          sourcePage: null,
          activeWorkspaceId: "workspace-1",
          lastSeenAt: new Date("2026-03-18T00:00:00Z"),
          lastWorkspaceSwitchAt: null,
          expiresAt: new Date("2026-04-07T00:00:00Z"),
          user: {
            id: "user-1",
            name: "Owner",
            email: "owner@example.com",
            memberships: [buildMembership("workspace-2", MembershipStatus.ACTIVE)],
          },
        }),
        buildAuthSessionRecord({
          id: "mismatch-session",
          providerType: AUTH_SESSION_PROVIDER_TYPES.PARTICIPANT_PORTAL,
          sourcePage: "/login",
          lastSeenAt: new Date("2026-04-05T22:00:00Z"),
        }),
      ],
      currentSessionId: "current-session",
      now: new Date("2026-04-06T00:00:00Z"),
    });

    expect(inventory).toEqual([
      {
        scope: "EXPIRING_SOON",
        activeSessionCount: 1,
        managementMode: "REVIEW_ONLY",
        revocableSessionCount: 0,
        currentSessionProtected: true,
        latestDetectedAt: new Date("2026-03-18T00:00:00Z"),
      },
      {
        scope: "STALE_ACTIVE",
        activeSessionCount: 1,
        managementMode: "BULK_REVOKE",
        revocableSessionCount: 0,
        currentSessionProtected: true,
        latestDetectedAt: new Date("2026-03-18T00:00:00Z"),
      },
      {
        scope: "LEGACY_PROVIDER",
        activeSessionCount: 1,
        managementMode: "BULK_REVOKE",
        revocableSessionCount: 0,
        currentSessionProtected: true,
        latestDetectedAt: new Date("2026-03-18T00:00:00Z"),
      },
      {
        scope: "MISSING_SOURCE_PAGE",
        activeSessionCount: 1,
        managementMode: "BULK_REVOKE",
        revocableSessionCount: 0,
        currentSessionProtected: true,
        latestDetectedAt: new Date("2026-03-18T00:00:00Z"),
      },
      {
        scope: "MISSING_WORKSPACE_SWITCH_MARKER",
        activeSessionCount: 1,
        managementMode: "BULK_REVOKE",
        revocableSessionCount: 0,
        currentSessionProtected: true,
        latestDetectedAt: new Date("2026-03-18T00:00:00Z"),
      },
      {
        scope: "PROVIDER_SOURCE_MISMATCH",
        activeSessionCount: 1,
        managementMode: "BULK_REVOKE",
        revocableSessionCount: 1,
        currentSessionProtected: false,
        latestDetectedAt: new Date("2026-04-05T22:00:00Z"),
      },
      {
        scope: "WORKSPACE_MEMBERSHIP_MISMATCH",
        activeSessionCount: 1,
        managementMode: "BULK_REVOKE",
        revocableSessionCount: 0,
        currentSessionProtected: true,
        latestDetectedAt: new Date("2026-03-18T00:00:00Z"),
      },
    ]);
  });

  it("builds revoke consistency summary from preview-vs-executed truth", () => {
    const consistency = buildAuthSessionRevokeConsistencySummary({
      previewVsExecutedScopeSummary: [
        {
          scope: AUTH_SESSION_REVOKE_SCOPES.STALE_ACTIVE,
          liveEligibleSessionCount: 0,
          currentSessionProtected: true,
          lastExecutedAt: new Date("2026-04-05T01:45:00Z"),
          lastExecutedEligibleSessionCount: 2,
          lastExecutedRevokedSessionCount: 2,
          lastExecutionShortfallCount: 0,
          previewEligibleDeltaCount: -2,
        },
        {
          scope: AUTH_SESSION_REVOKE_SCOPES.PROVIDER_SOURCE_MISMATCH,
          liveEligibleSessionCount: 1,
          currentSessionProtected: false,
          lastExecutedAt: null,
          lastExecutedEligibleSessionCount: null,
          lastExecutedRevokedSessionCount: null,
          lastExecutionShortfallCount: null,
          previewEligibleDeltaCount: null,
        },
        {
          scope: AUTH_SESSION_REVOKE_SCOPES.MISSING_SOURCE_PAGE,
          liveEligibleSessionCount: 0,
          currentSessionProtected: true,
          lastExecutedAt: null,
          lastExecutedEligibleSessionCount: null,
          lastExecutedRevokedSessionCount: null,
          lastExecutionShortfallCount: null,
          previewEligibleDeltaCount: null,
        },
      ],
    });

    expect(consistency).toEqual([
      {
        scope: AUTH_SESSION_REVOKE_SCOPES.STALE_ACTIVE,
        status: "DRIFT",
        liveEligibleSessionCount: 0,
        currentSessionProtected: true,
        lastExecutedAt: new Date("2026-04-05T01:45:00Z"),
        previewEligibleDeltaCount: -2,
        lastExecutionShortfallCount: 0,
      },
      {
        scope: AUTH_SESSION_REVOKE_SCOPES.PROVIDER_SOURCE_MISMATCH,
        status: "REVOCABLE",
        liveEligibleSessionCount: 1,
        currentSessionProtected: false,
        lastExecutedAt: null,
        previewEligibleDeltaCount: null,
        lastExecutionShortfallCount: null,
      },
      {
        scope: AUTH_SESSION_REVOKE_SCOPES.MISSING_SOURCE_PAGE,
        status: "REVIEW_ONLY",
        liveEligibleSessionCount: 0,
        currentSessionProtected: true,
        lastExecutedAt: null,
        previewEligibleDeltaCount: null,
        lastExecutionShortfallCount: null,
      },
    ]);
  });

  it("revokes only sessions missing source-page data for the anomaly scope", async () => {
    dbMock.authSession.findMany.mockResolvedValue([
      buildAuthSessionRecord({
        id: "missing-source",
        sourcePage: null,
      }),
      buildAuthSessionRecord({
        id: "has-source",
        sourcePage: "/login",
      }),
    ]);
    dbMock.authSession.update.mockResolvedValue({});

    const result = await revokeWorkspaceAuthSessionsByScope({
      scope: AUTH_SESSION_REVOKE_SCOPES.MISSING_SOURCE_PAGE,
      workspaceId: "workspace-1",
      userId: "user-1",
      actor: "Owner",
      sourcePage: "/settings",
    });

    expect(result).toEqual({ ok: true, revokedCount: 1 });
    expect(dbMock.authSession.update).toHaveBeenCalledTimes(1);
    expect(dbMock.authSession.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "missing-source" },
      }),
    );
  });

  it("revokes only sessions missing workspace-switch markers for the anomaly scope", async () => {
    dbMock.authSession.findMany.mockResolvedValue([
      buildAuthSessionRecord({
        id: "missing-switch-marker",
        activeWorkspaceId: "workspace-1",
        lastWorkspaceSwitchAt: null,
      }),
      buildAuthSessionRecord({
        id: "has-switch-marker",
        activeWorkspaceId: "workspace-1",
        lastWorkspaceSwitchAt: new Date("2026-04-05T00:00:00Z"),
      }),
      buildAuthSessionRecord({
        id: "no-active-workspace",
        activeWorkspaceId: null,
        lastWorkspaceSwitchAt: null,
      }),
    ]);
    dbMock.authSession.update.mockResolvedValue({});

    const result = await revokeWorkspaceAuthSessionsByScope({
      scope: AUTH_SESSION_REVOKE_SCOPES.MISSING_WORKSPACE_SWITCH_MARKER,
      workspaceId: "workspace-1",
      userId: "user-1",
      actor: "Owner",
      sourcePage: "/settings",
    });

    expect(result).toEqual({ ok: true, revokedCount: 1 });
    expect(dbMock.authSession.update).toHaveBeenCalledTimes(1);
    expect(dbMock.authSession.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "missing-switch-marker" },
      }),
    );
  });

  it("revokes only provider/source mismatch sessions for the anomaly scope", async () => {
    dbMock.authSession.findMany.mockResolvedValue([
      buildAuthSessionRecord({
        id: "portal-valid",
        providerType: AUTH_SESSION_PROVIDER_TYPES.PARTICIPANT_PORTAL,
        sourcePage: "/portal/access",
      }),
      buildAuthSessionRecord({
        id: "portal-mismatch",
        providerType: AUTH_SESSION_PROVIDER_TYPES.PARTICIPANT_PORTAL,
        sourcePage: "/login",
      }),
    ]);
    dbMock.authSession.update.mockResolvedValue({});

    const result = await revokeWorkspaceAuthSessionsByScope({
      scope: AUTH_SESSION_REVOKE_SCOPES.PROVIDER_SOURCE_MISMATCH,
      workspaceId: "workspace-1",
      userId: "user-1",
      actor: "Owner",
      sourcePage: "/settings",
    });

    expect(result).toEqual({ ok: true, revokedCount: 1 });
    expect(dbMock.authSession.update).toHaveBeenCalledTimes(1);
    expect(dbMock.authSession.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "portal-mismatch" },
      }),
    );
  });

  it("revokes only sessions whose active workspace lacks a live membership", async () => {
    dbMock.authSession.findMany.mockResolvedValue([
      buildAuthSessionRecord({
        id: "workspace-membership-ok",
        activeWorkspaceId: "workspace-1",
        user: {
          id: "user-1",
          name: "Owner",
          email: "owner@example.com",
          memberships: [buildMembership("workspace-1", MembershipStatus.ACTIVE)],
        },
      }),
      buildAuthSessionRecord({
        id: "workspace-membership-mismatch",
        activeWorkspaceId: "workspace-1",
        user: {
          id: "user-2",
          name: "Mismatch",
          email: "mismatch@example.com",
          memberships: [buildMembership("workspace-2", MembershipStatus.ACTIVE)],
        },
      }),
    ]);
    dbMock.authSession.update.mockResolvedValue({});

    const result = await revokeWorkspaceAuthSessionsByScope({
      scope: AUTH_SESSION_REVOKE_SCOPES.WORKSPACE_MEMBERSHIP_MISMATCH,
      workspaceId: "workspace-1",
      userId: "user-1",
      actor: "Owner",
      sourcePage: "/settings",
    });

    expect(result).toEqual({ ok: true, revokedCount: 1 });
    expect(dbMock.authSession.update).toHaveBeenCalledTimes(1);
    expect(dbMock.authSession.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "workspace-membership-mismatch" },
      }),
    );
  });

  it("returns zero when no sessions match the revoke scope", async () => {
    dbMock.authSession.findMany.mockResolvedValue([]);

    const result = await revokeWorkspaceAuthSessionsByScope({
      scope: AUTH_SESSION_REVOKE_SCOPES.STALE_ACTIVE,
      workspaceId: "workspace-1",
      userId: "user-1",
      actor: "Owner",
      sourcePage: "/settings",
    });

    expect(result).toEqual({ ok: true, revokedCount: 0 });
    expect(dbMock.authSession.update).not.toHaveBeenCalled();
    expect(writeAuditLogMock).not.toHaveBeenCalled();
  });
});

describe("deployment email-entry session policy", () => {
  it.each([AUTH_SESSION_PROVIDER_TYPES.EMAIL_ENTRY, null, "UNKNOWN"]) ("rejects existing unverified provider %s before membership activation", async (providerType) => {
    vi.clearAllMocks();
    vi.stubEnv("HELM_AUTH_EMAIL_ENTRY_ENABLED", "false");
    cookiesMock.mockResolvedValue(createCookieStore({ [SESSION_ID_COOKIE]: "existing-key" }));
    dbMock.authSession.findUnique.mockResolvedValue(buildAuthSessionRecord({ providerType }));
    try {
      expect(await getCurrentUser()).toBeNull();
      expect(dbMock.membership.updateMany).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });
  it.each([AUTH_SESSION_PROVIDER_TYPES.PASSWORD, AUTH_SESSION_PROVIDER_TYPES.PHONE_CODE])("keeps verified %s sessions usable", async (providerType) => {
    vi.clearAllMocks();
    vi.stubEnv("HELM_AUTH_EMAIL_ENTRY_ENABLED", "false");
    cookiesMock.mockResolvedValue(createCookieStore({ [SESSION_ID_COOKIE]: "verified-key" }));
    dbMock.authSession.findUnique.mockResolvedValue(buildAuthSessionRecord({ providerType }));
    try { expect(await getCurrentUser()).not.toBeNull(); }
    finally { vi.unstubAllEnvs(); }
  });
  it("refuses minting an email-entry session when disabled", async () => {
    vi.clearAllMocks();
    vi.stubEnv("HELM_AUTH_EMAIL_ENTRY_ENABLED", "false");
    try {
      await expect(createSession({ userId: "user-1", email: "user@example.com", providerType: AUTH_SESSION_PROVIDER_TYPES.EMAIL_ENTRY })).rejects.toThrow("Session provider unavailable");
      expect(dbMock.authSession.create).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });
});

describe("CAIO operator session projection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("HELM_DEPLOYMENT_ENTRY_PROFILE", "cloud");
    vi.stubEnv("HELM_DEPLOYMENT_ENTRY_HOME_PATH", "/caio/operator");
    cookiesMock.mockResolvedValue(createCookieStore({ [SESSION_ID_COOKIE]: "caio-session-key" }));
    dbMock.authSession.findUnique.mockResolvedValue({
      id: "session-1",
      userId: "user-1",
      activeWorkspaceId: "workspace-1",
      providerType: AUTH_SESSION_PROVIDER_TYPES.PASSWORD,
      revokedAt: null,
      expiresAt: ACTIVE_SESSION_EXPIRES_AT,
    });
    dbMock.membership.findUnique.mockResolvedValue({
      workspaceId: "workspace-1",
      userId: "user-1",
      role: WorkspaceRole.OWNER,
      status: MembershipStatus.ACTIVE,
      user: { id: "user-1", name: "Owner" },
      workspace: {
        id: "workspace-1",
        name: "Astra workspace",
        slug: "astra-workspace",
        systemKey: "astra-workspace",
        status: WorkspaceStatus.ACTIVE,
        defaultLocale: "zh-CN",
      },
    });
  });
  afterEach(() => vi.unstubAllEnvs());

  it("loads only the current session, membership, and operator identity fields", async () => {
    const result = await getCurrentCaioOperatorSessionOrNull();

    expect(dbMock.authSession.findUnique).toHaveBeenCalledWith({
      where: { sessionKeyHash: expect.any(String) },
      select: {
        id: true,
        userId: true,
        activeWorkspaceId: true,
        providerType: true,
        revokedAt: true,
        expiresAt: true,
      },
    });
    expect(dbMock.membership.findUnique).toHaveBeenCalledWith({
      where: { workspaceId_userId: { workspaceId: "workspace-1", userId: "user-1" } },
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
    expect(result).toMatchObject({
      authSessionId: "session-1",
      user: { id: "user-1", name: "Owner" },
      membership: { workspaceId: "workspace-1", role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE },
      workspace: { id: "workspace-1", status: WorkspaceStatus.ACTIVE, defaultLocale: "zh-CN" },
    });
    expect(ensureWorkspaceCommercialFoundationMock).not.toHaveBeenCalled();
    expect(syncWorkspaceAccessStateMock).not.toHaveBeenCalled();
  });

  it.each([
    ["invited membership", MembershipStatus.INVITED, WorkspaceStatus.ACTIVE],
    ["inactive workspace", MembershipStatus.ACTIVE, WorkspaceStatus.SUSPENDED],
  ])("rejects an %s", async (_label, membershipStatus, workspaceStatus) => {
    dbMock.membership.findUnique.mockResolvedValue({
      workspaceId: "workspace-1",
      userId: "user-1",
      role: WorkspaceRole.OWNER,
      status: membershipStatus,
      user: { id: "user-1", name: "Owner" },
      workspace: {
        id: "workspace-1",
        name: "Astra workspace",
        slug: "astra-workspace",
        systemKey: "astra-workspace",
        status: workspaceStatus,
        defaultLocale: "zh-CN",
      },
    });

    await expect(getCurrentCaioOperatorSessionOrNull()).resolves.toBeNull();
  });

  it("rejects an external member (prefix lock)", async () => {
    dbMock.membership.findUnique.mockResolvedValue({
      workspaceId: "workspace-1",
      userId: "user-1",
      role: WorkspaceRole.MEMBER,
      status: MembershipStatus.ACTIVE,
      accessScope: "partner-portal",
      user: { id: "user-1", name: "Firm staff" },
      workspace: {
        id: "workspace-1",
        name: "Demo workspace",
        slug: "demo-workspace",
        systemKey: "demo-workspace",
        status: WorkspaceStatus.ACTIVE,
        defaultLocale: "zh-CN",
      },
    });

    await expect(getCurrentCaioOperatorSessionOrNull()).resolves.toBeNull();
  });
});

describe("external member prefix lock", () => {
  afterEach(() => __resetPackRegistryForTest());
  // A membership with accessScope set belongs to someone outside the workspace's own team (a partner firm's staff on an
  // extension surface). Core never seats a workspace session on it; only the surface its scope names sees the session.
  beforeEach(() => {
    vi.clearAllMocks();
    cookiesMock.mockResolvedValue(createCookieStore({ [SESSION_ID_COOKIE]: "session-key-1" }));
    headersMock.mockResolvedValue(createHeaderStore());
    writeAuditLogMock.mockResolvedValue(undefined);
    ensureWorkspaceCommercialFoundationMock.mockResolvedValue(undefined);
    syncWorkspaceAccessStateMock.mockResolvedValue(null);
    dbMock.authSession.updateMany.mockResolvedValue({ count: 0 });
    dbMock.authSession.update.mockResolvedValue({});
    dbMock.membership.updateMany.mockResolvedValue({ count: 0 });
    dbMock.$executeRaw.mockResolvedValue(0);
    __resetPackRegistryForTest();
    registerPackContributions("demo-pack", {
      externalMemberSurfaces: [{ scope: "partner-portal", landingPath: "/ext-demo/portal", pathPrefixes: ["/ext-demo/portal", "/api/ext-demo/portal"] }],
    });
  });

  function seatOn(accessScope: string | null, activeWorkspaceId = "workspace-1") {
    dbMock.authSession.findUnique.mockResolvedValue(
      buildAuthSessionRecord({
        activeWorkspaceId,
        user: {
          id: "user-1",
          name: "Firm staff",
          email: "staff@example.com",
          memberships: [{ ...buildMembership("workspace-1", MembershipStatus.ACTIVE), accessScope }],
        },
      }),
    );
  }
  it("reads the session id once with only the existing policy inputs", async () => {
    seatOn(null);
    await expect(getSessionId()).resolves.toBe("auth-session-1");
    expect(dbMock.authSession.findUnique).toHaveBeenCalledTimes(1);
    expect(dbMock.authSession.findUnique).toHaveBeenCalledWith({
      where: { sessionKeyHash: expect.any(String) },
      select: {
        id: true, activeWorkspaceId: true, providerType: true, expiresAt: true, revokedAt: true,
        user: { select: { memberships: {
          orderBy: { createdAt: "asc" },
          select: { workspaceId: true, status: true, accessScope: true,
            workspace: { select: { slug: true, systemKey: true } } },
        } } },
      },
    });
  });

  it("propagates a temporary read failure without revoking the session", async () => {
    const failure = Object.assign(new Error("synthetic"), { code: "P2023" });
    dbMock.authSession.findUnique.mockRejectedValueOnce(failure);
    await expect(getSessionId()).rejects.toBe(failure);
    expect(dbMock.authSession.updateMany).not.toHaveBeenCalled();
  });

  function liveRow(accessScope: string | null) {
    return {
      workspaceId: "workspace-1",
      userId: "user-1",
      status: MembershipStatus.ACTIVE,
      accessScope,
      user: { id: "user-1", name: "Firm staff", email: "staff@example.com" },
      workspace: { id: "workspace-1", name: "Workspace workspace-1", slug: "workspace-1", systemKey: null, billingAccount: null, trialState: null, workerEntitlements: [] },
    };
  }

  it("seats a normal member (control)", async () => {
    seatOn(null);
    dbMock.membership.findUnique.mockResolvedValue(liveRow(null));
    expect(await getCurrentWorkspaceSessionOrNull()).not.toBeNull();
    expect(await getCurrentExternalMemberScope()).toBeNull();
  });

  it("refuses an external member before any side effect", async () => {
    seatOn("partner-portal");
    dbMock.membership.findUnique.mockResolvedValue(liveRow("partner-portal"));
    await expect(getCurrentWorkspaceSessionOrNull()).resolves.toBeNull();
    expect(ensureWorkspaceCommercialFoundationMock).not.toHaveBeenCalled();
    expect(dbMock.membership.findUnique).not.toHaveBeenCalled();
    expect(dbMock.authSession.update).not.toHaveBeenCalled();
    expect(writeAuditLogMock).not.toHaveBeenCalled();
  });

  it("refuses when the scope is written while the request runs (live re-read)", async () => {
    seatOn(null);
    dbMock.membership.findUnique.mockResolvedValue(liveRow("partner-portal"));
    await expect(getCurrentWorkspaceSessionOrNull()).resolves.toBeNull();
  });

  it("refuses a scope this build does not know, as an external member with no surface", async () => {
    seatOn("some-future-scope");
    await expect(getCurrentWorkspaceSessionOrNull()).resolves.toBeNull();
    expect(await getCurrentExternalMemberScope()).toBe("unknown");
    await expect(getSessionId({ externalMemberSurface: "partner-portal" })).resolves.toBeNull();
  });

  it("sends an external member to their surface, everyone else to /login", async () => {
    seatOn("partner-portal");
    await getCurrentWorkspaceSession();
    expect(redirectMock).toHaveBeenLastCalledWith("/ext-demo/portal");

    seatOn("some-future-scope");
    await getCurrentWorkspaceSession();
    expect(redirectMock).toHaveBeenLastCalledWith("/login");

    dbMock.authSession.findUnique.mockResolvedValue(null);
    await getCurrentWorkspaceSession();
    expect(redirectMock).toHaveBeenLastCalledWith("/login");
  });

  it("gives the session id only to the surface the scope names", async () => {
    seatOn("partner-portal");
    await expect(getSessionId()).resolves.toBeNull();
    await expect(getSessionId({ externalMemberSurface: "partner-portal" })).resolves.toBe("auth-session-1");

    seatOn(null);
    await expect(getSessionId()).resolves.toBe("auth-session-1");
    await expect(getSessionId({ externalMemberSurface: "partner-portal" })).resolves.toBe("auth-session-1");

    dbMock.authSession.findUnique.mockResolvedValue(null);
    await expect(getSessionId({ externalMemberSurface: "partner-portal" })).resolves.toBeNull();
  });

  it("judges the active workspace's membership too, not only the preferred one", async () => {
    // The session's activeWorkspaceId names a workspace whose membership is external, while another (normal) membership
    // would be preferred: an extension reads activeWorkspaceId itself, so it must still see no session.
    dbMock.authSession.findUnique.mockResolvedValue(
      buildAuthSessionRecord({
        activeWorkspaceId: "workspace-2",
        user: {
          id: "user-1",
          name: "Firm staff",
          email: "staff@example.com",
          memberships: [
            { ...buildMembership("workspace-1", MembershipStatus.ACTIVE), accessScope: null },
            { ...buildMembership("workspace-2", MembershipStatus.INACTIVE), accessScope: "partner-portal" },
          ],
        },
      }),
    );
    await expect(getSessionId()).resolves.toBeNull();
  });
});


describe("trusted service password-session proof", () => {
  const session = {
    id: "session-active", userId: "user-a", activeWorkspaceId: "workspace-a",
    providerType: AUTH_SESSION_PROVIDER_TYPES.PASSWORD, revokedAt: null, expiresAt: ACTIVE_SESSION_EXPIRES_AT,
  };
  const membership = {
    role: WorkspaceRole.OPERATOR, status: MembershipStatus.ACTIVE, accessScope: null,
    workspace: { slug: "workspace-a", systemKey: null, status: WorkspaceStatus.ACTIVE },
  };
  beforeEach(() => {
    vi.clearAllMocks();
    dbMock.authSession.findUnique.mockResolvedValue(session);
    dbMock.membership.findUnique.mockResolvedValue(membership);
  });

  it("derives a proof from the cookie and uses only the existing active workspace", async () => {
    const key = "synthetic-service-cookie";
    const digest = createHash("sha256").update(key).digest("hex");
    expect(await readPasswordSessionForService(key)).toEqual({
      sessionId: session.id, sessionKeyHash: digest, workspaceId: session.activeWorkspaceId, userId: session.userId,
      role: membership.role,
    });
    expect(dbMock.authSession.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { sessionKeyHash: digest } }));
    expect(dbMock.membership.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { workspaceId_userId: { workspaceId: session.activeWorkspaceId, userId: session.userId } },
    }));
    expect(cookiesMock).not.toHaveBeenCalled();
    expect(ensureWorkspaceCommercialFoundationMock).not.toHaveBeenCalled();
    expect(dbMock.authSession.update).not.toHaveBeenCalled();
  });

  it.each([
    { providerType: AUTH_SESSION_PROVIDER_TYPES.PHONE_CODE },
    { activeWorkspaceId: null }, { expiresAt: new Date(0) }, { revokedAt: new Date(0) },
  ])("returns no proof for an unusable session %o", async patch => {
    dbMock.authSession.findUnique.mockResolvedValue({ ...session, ...patch });
    expect(await readPasswordSessionForService("synthetic")).toBeNull();
    expect(dbMock.membership.findUnique).not.toHaveBeenCalled();
  });

  it.each([
    { status: MembershipStatus.INACTIVE }, { accessScope: "external-fixture" },
    { workspace: { ...membership.workspace, status: WorkspaceStatus.SUSPENDED } },
  ])("refuses a disallowed active workspace membership %o", async patch => {
    dbMock.membership.findUnique.mockResolvedValue({ ...membership, ...patch });
    expect(await readPasswordSessionForService("synthetic")).toBeNull();
  });
});
