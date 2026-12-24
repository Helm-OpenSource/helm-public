import { describe, expect, it } from "vitest";
import { AUTH_SESSION_PASSWORD_FRESHNESS_SECONDS, isAuthSessionPasswordFresh } from "./session-password-freshness";

const verifiedAt = new Date("2026-03-01T08:00:00.000Z");
const setAt = new Date("2026-01-01T00:00:00.000Z");
const session = (overrides: Partial<Parameters<typeof isAuthSessionPasswordFresh>[0]> = {}) => ({
  providerType: "PASSWORD",
  revokedAt: null,
  expiresAt: new Date("2026-03-10T00:00:00.000Z"),
  passwordVerifiedAt: verifiedAt,
  passwordSetAt: setAt,
  ...overrides,
});
const after = (seconds: number) => new Date(verifiedAt.getTime() + seconds * 1000);

describe("isAuthSessionPasswordFresh", () => {
  it("keeps the 600 second window of the device password proof", () => {
    expect(AUTH_SESSION_PASSWORD_FRESHNESS_SECONDS).toBe(600);
  });

  it("accepts up to exactly ten minutes and refuses ten minutes plus one second", () => {
    expect(isAuthSessionPasswordFresh(session(), { passwordSetAt: setAt }, after(0))).toBe(true);
    expect(isAuthSessionPasswordFresh(session(), { passwordSetAt: setAt }, after(600))).toBe(true);
    expect(isAuthSessionPasswordFresh(session(), { passwordSetAt: setAt }, after(601))).toBe(false);
  });

  it("refuses a stamp from the future", () => {
    expect(isAuthSessionPasswordFresh(session(), { passwordSetAt: setAt }, after(-1))).toBe(false);
  });

  it("refuses when the password generation changed, by a single millisecond", () => {
    expect(isAuthSessionPasswordFresh(session(), { passwordSetAt: new Date(setAt.getTime() + 1) }, after(30))).toBe(false);
    expect(isAuthSessionPasswordFresh(session(), { passwordSetAt: null }, after(30))).toBe(false);
    expect(isAuthSessionPasswordFresh(session({ passwordSetAt: null }), { passwordSetAt: setAt }, after(30))).toBe(false);
  });

  it("accepts null equal to null only for an account never stamped with a set time", () => {
    expect(isAuthSessionPasswordFresh(session({ passwordSetAt: null }), { passwordSetAt: null }, after(30))).toBe(true);
  });

  it("refuses unstamped, non-password, revoked and expired sessions", () => {
    expect(isAuthSessionPasswordFresh(session({ passwordVerifiedAt: null }), { passwordSetAt: setAt }, after(30))).toBe(false);
    for (const providerType of [null, "PHONE_CODE", "EMAIL_ENTRY", "VERIFIED_SIGNUP", "DINGTALK_OAUTH"]) {
      expect(isAuthSessionPasswordFresh(session({ providerType }), { passwordSetAt: setAt }, after(30))).toBe(false);
    }
    expect(isAuthSessionPasswordFresh(session({ revokedAt: after(10) }), { passwordSetAt: setAt }, after(30))).toBe(false);
    expect(isAuthSessionPasswordFresh(session({ expiresAt: after(30) }), { passwordSetAt: setAt }, after(30))).toBe(false);
  });

  it("honours a narrower window when the caller passes one", () => {
    expect(isAuthSessionPasswordFresh(session(), { passwordSetAt: setAt }, after(61), 60)).toBe(false);
    expect(isAuthSessionPasswordFresh(session(), { passwordSetAt: setAt }, after(60), 60)).toBe(true);
  });
});
