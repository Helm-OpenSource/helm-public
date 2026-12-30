import { afterEach, describe, expect, it, vi } from "vitest";
import { isEmailEntryEnabled, isSessionProviderAllowed } from "./email-entry-policy";

afterEach(() => vi.unstubAllEnvs());
describe("email entry policy", () => {
  it("is off when the deployment does not set it", () => {
    expect(isEmailEntryEnabled({})).toBe(false);
    vi.stubEnv("HELM_AUTH_EMAIL_ENTRY_ENABLED", undefined);
    expect(isEmailEntryEnabled()).toBe(false);
    for (const provider of ["EMAIL_ENTRY", "unknown", "", null, undefined]) expect(isSessionProviderAllowed(provider)).toBe(false);
    expect(isSessionProviderAllowed("PASSWORD")).toBe(true);
  });
  it.each(["false", "", " ", "yes", "1", "on", "true1", "invalid"])("is off for %j", value => {
    expect(isEmailEntryEnabled({ HELM_AUTH_EMAIL_ENTRY_ENABLED: value })).toBe(false);
  });
  it("is on only for an explicit true", () => {
    for (const value of ["true", " true ", "TRUE"]) expect(isEmailEntryEnabled({ HELM_AUTH_EMAIL_ENTRY_ENABLED: value })).toBe(true);
    vi.stubEnv("HELM_AUTH_EMAIL_ENTRY_ENABLED", "true");
    expect(isSessionProviderAllowed("EMAIL_ENTRY")).toBe(true);
  });
  it("retains verified providers while rejecting unverified or unknown sessions", () => {
    vi.stubEnv("HELM_AUTH_EMAIL_ENTRY_ENABLED", "false");
    for (const provider of ["PASSWORD", "PHONE_CODE", "VERIFIED_SIGNUP", "PARTICIPANT_PORTAL", "DINGTALK_OAUTH", "WECOM_OAUTH", "FEISHU_OAUTH"]) expect(isSessionProviderAllowed(provider)).toBe(true);
    for (const provider of ["EMAIL_ENTRY", "unknown", "", null, undefined]) expect(isSessionProviderAllowed(provider)).toBe(false);
  });
});
