import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";
import {
  isWorkspacePagePathname,
  shouldRedirectMissingWorkspaceSession,
  shouldRedirectWorkspaceToIdentitySetup,
} from "@/lib/auth/workspace-route-guard";

describe("workspace route guard", () => {
  it("carries the AI device page back through login after an anonymous navigation", () => {
    const response = proxy(new NextRequest("https://fixture.example.test/ai-device"));
    const location = response.headers.get("location");
    expect(location).toBe("https://fixture.example.test/login?callback=%2Fai-device");
    expect(response.status).toBe(307);
    expect(shouldRedirectWorkspaceToIdentitySetup({
      pathname: "/ai-device", hasAuthSessionCookie: true, hasPendingIdentitySetupCookie: true,
    })).toBe(true);
  });

  it("carries the operator terminal page back through login after an anonymous navigation", () => {
    const response = proxy(new NextRequest("https://fixture.example.test/operator-device"));
    expect(response.headers.get("location")).toBe("https://fixture.example.test/login?callback=%2Foperator-device");
    expect(response.status).toBe(307);
  });

  it("treats workspace shell pages as protected page navigations", () => {
    expect(isWorkspacePagePathname("/dashboard")).toBe(true);
    expect(isWorkspacePagePathname("/reports")).toBe(true);
    expect(isWorkspacePagePathname("/runtime")).toBe(true);
    expect(isWorkspacePagePathname("/runtime/problem-spaces/cm123/brief")).toBe(true);
    expect(isWorkspacePagePathname("/runtime-review")).toBe(false);
    expect(isWorkspacePagePathname("/approvals/cm123")).toBe(true);
    expect(isWorkspacePagePathname("/settings")).toBe(true);
    expect(isWorkspacePagePathname("/admin/trials")).toBe(true);
    expect(isWorkspacePagePathname("/mobile")).toBe(true);
    expect(isWorkspacePagePathname("/customer-workspace/business-system/readout")).toBe(true);
  });

  it("keeps public entry, demo, program and portal paths outside the workspace guard", () => {
    expect(isWorkspacePagePathname("/billing/topup")).toBe(true); // S2-d3: opened from the seat client's browser, signs in first
    expect(isWorkspacePagePathname("/")).toBe(false);
    expect(isWorkspacePagePathname("/login")).toBe(false);
    expect(isWorkspacePagePathname("/demo")).toBe(false);
    expect(isWorkspacePagePathname("/programs")).toBe(false);
    expect(isWorkspacePagePathname("/portal/access/token")).toBe(false);
  });

  it("only redirects protected page navigations when the auth session cookie is missing", () => {
    expect(
      shouldRedirectMissingWorkspaceSession({
        pathname: "/reports",
        hasAuthSessionCookie: false,
      }),
    ).toBe(true);
    expect(
      shouldRedirectMissingWorkspaceSession({
        pathname: "/reports",
        hasAuthSessionCookie: true,
      }),
    ).toBe(false);
    expect(
      shouldRedirectMissingWorkspaceSession({
        pathname: "/login",
        hasAuthSessionCookie: false,
      }),
    ).toBe(false);
  });

  it("redirects workspace pages to getting-started when identity setup is pending", () => {
    expect(
      shouldRedirectWorkspaceToIdentitySetup({
        pathname: "/dashboard",
        hasAuthSessionCookie: true,
        hasPendingIdentitySetupCookie: true,
      }),
    ).toBe(true);
    expect(
      shouldRedirectWorkspaceToIdentitySetup({
        pathname: "/getting-started",
        hasAuthSessionCookie: true,
        hasPendingIdentitySetupCookie: true,
      }),
    ).toBe(false);
    expect(
      shouldRedirectWorkspaceToIdentitySetup({
        pathname: "/login",
        hasAuthSessionCookie: true,
        hasPendingIdentitySetupCookie: true,
      }),
    ).toBe(false);
  });
});
