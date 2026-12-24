import { afterEach, describe, expect, it, vi } from "vitest";

// The real lock and counting of verifyDeviceConfirmationPassword are covered against MySQL in
// lib/ai-device/business-action-confirmation.mysql.test.ts; this pins how the page binds and maps it.
const state = vi.hoisted(() => ({
  workspaceSession: null as null | object,
  passwordSession: null as null | { authSessionId: string; userId: string; workspaceId: string },
  verify: vi.fn(),
  matches: vi.fn(() => true),
  passwordSetAt: new Date("2030-01-01T00:00:00.000Z") as Date | null,
}));
vi.mock("@/lib/auth/session", () => ({
  getCurrentWorkspaceSessionOrNull: async () => state.workspaceSession,
  getCurrentBusinessActionConfirmationSessionOrNull: async () => state.passwordSession,
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/db", () => ({ db: { user: { findUnique: async () => (state.passwordSetAt === undefined ? null : { passwordSetAt: state.passwordSetAt }) } } }));
vi.mock("@/lib/workspace-reserved", () => ({
  isOperationalHelmReservedWorkspace: (ws: { systemKey?: string; status?: string }) => ws.systemKey === "helm_reserved_primary" && ws.status !== "CANCELED",
}));
vi.mock("@/lib/seat-device/store-authorize", async () => {
  class SeatDeviceAuthError extends Error {
    constructor(readonly code: string, readonly retryAfterSeconds: number | null = null) { super(code); }
  }
  return { SeatDeviceAuthError, verifyDeviceConfirmationPassword: state.verify, devicePasswordProofMatches: state.matches };
});
import { SeatDeviceAuthError } from "@/lib/seat-device/store-authorize";
import { pricePageMetadata, pricePageReauthenticator, pricePageViewer, resolvePricePageSession } from "./price-page-runtime";

const session = { authSessionId: "as-1", userId: "u-checker", workspaceId: "ws-reserved", reserved: true };
afterEach(() => {
  state.verify.mockReset(); state.matches.mockReset(); state.matches.mockReturnValue(true);
  Object.assign(state, { workspaceSession: null, passwordSession: { ...session }, passwordSetAt: new Date("2030-01-01T00:00:00.000Z") });
});

describe("approved-price page session", () => {
  it("marks only an operational reserved workspace as reserved", async () => {
    expect(await resolvePricePageSession()).toBeNull();
    for (const [workspace, reserved] of [[{ id: "w", systemKey: "helm_reserved_primary", status: "ACTIVE" }, true],
      [{ id: "w", systemKey: "helm_reserved_primary", status: "CANCELED" }, false], [{ id: "w", systemKey: null, status: "ACTIVE" }, false]] as const) {
      state.workspaceSession = { authSessionId: "as-1", user: { id: "u-1" }, workspace };
      expect(await resolvePricePageSession()).toEqual({ authSessionId: "as-1", userId: "u-1", workspaceId: "w", reserved });
    }
  });
});

describe("approved-price page viewer", () => {
  it("needs both gates and the reserved workspace, and names the feature in the title only for such a viewer", async () => {
    const reserved = { authSessionId: "as-1", user: { id: "u-1" }, workspace: { id: "w", systemKey: "helm_reserved_primary", status: "ACTIVE" } };
    const customer = { ...reserved, workspace: { id: "c", systemKey: null, status: "ACTIVE" } };
    const cases = [["true", "true", reserved, true], ["false", "true", reserved, false], ["true", "false", reserved, false],
      ["true", "true", customer, false], ["true", "true", null, false]] as const;
    for (const [page, financial, workspaceSession, allowed] of cases) {
      vi.stubEnv("HELM_BILLING_PLATFORM_PRICE_PAGE_ENABLED", page); vi.stubEnv("HELM_FINANCIAL_ACTIONS_ENABLED", financial);
      state.workspaceSession = workspaceSession;
      expect(!!(await pricePageViewer())).toBe(allowed);
      const metadata = await pricePageMetadata(() => "Synthetic title");
      expect(metadata).toMatchObject({ robots: { index: false, follow: false } });
      expect("title" in metadata).toBe(allowed);
    }
    vi.unstubAllEnvs();
  });
});

describe("approved-price page reauthentication", () => {
  it("verifies the session user's password once and checks the proof against a fresh password timestamp", async () => {
    state.passwordSession = { ...session };
    state.verify.mockResolvedValue({ proof: true });
    expect(await pricePageReauthenticator(session, "synthetic-pass", () => {})()).toBe("verified");
    expect(state.verify).toHaveBeenCalledTimes(1);
    expect(state.verify).toHaveBeenCalledWith({ userId: "u-checker", authSessionId: "as-1", password: "synthetic-pass", stampSession: false });
    expect(state.matches).toHaveBeenCalledWith({ proof: true }, "u-checker", state.passwordSetAt, expect.any(Date));
    state.matches.mockReturnValue(false);
    expect(await pricePageReauthenticator(session, "synthetic-pass", () => {})()).toBe("reauthentication_required");
  });

  it("refuses without verifying when there is no password, no password session, or another session, user or workspace", async () => {
    expect(await pricePageReauthenticator(session, null, () => {})()).toBe("reauthentication_required");
    for (const other of [null, { ...session, authSessionId: "as-2" }, { ...session, userId: "u-other" }, { ...session, workspaceId: "ws-c" }]) {
      state.passwordSession = other;
      expect(await pricePageReauthenticator(session, "synthetic-pass", () => {})()).toBe("reauthentication_required");
    }
    expect(state.verify).not.toHaveBeenCalled();
  });

  it("maps a wrong password and the login lock, carrying the lock's remaining seconds", async () => {
    state.passwordSession = { ...session };
    state.verify.mockRejectedValueOnce(new SeatDeviceAuthError("password_invalid" as never));
    expect(await pricePageReauthenticator(session, "wrong", () => {})()).toBe("password_invalid");
    const retry = vi.fn();
    state.verify.mockRejectedValueOnce(new SeatDeviceAuthError("rate_limited" as never, 840));
    expect(await pricePageReauthenticator(session, "any", retry)()).toBe("rate_limited");
    expect(retry).toHaveBeenCalledWith(840);
    expect(state.matches).not.toHaveBeenCalled();
  });

  it("lets any other failure through instead of calling it a wrong password", async () => {
    state.passwordSession = { ...session };
    state.verify.mockRejectedValueOnce(new Error("database unavailable"));
    await expect(pricePageReauthenticator(session, "any", () => {})()).rejects.toThrow("database unavailable");
    state.verify.mockRejectedValueOnce(new SeatDeviceAuthError("temporarily_unavailable" as never));
    await expect(pricePageReauthenticator(session, "any", () => {})()).rejects.toThrow("temporarily_unavailable");
  });
});
