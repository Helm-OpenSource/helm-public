import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { __isReservedSurfaceSegmentForTest, __resetPackRegistryForTest, getRegisteredExternalMemberSurface, registerPackContributions } from "@/lib/extensions/registry-contract";
import {
  EXTERNAL_MEMBER_FALLBACK_PATH,
  externalLandingPath,
  externalMemberPostLoginPath,
  externalScopeOf,
  isPathInExternalScope,
  mayUseExternalSurface,
} from "@/lib/auth/external-member-scope";

describe("external member scope", () => {
  beforeEach(() => {
    __resetPackRegistryForTest();
    registerPackContributions("demo-pack", {
      externalMemberSurfaces: [{ scope: "partner-portal", landingPath: "/ext-demo/portal", pathPrefixes: ["/ext-demo/portal", "/api/ext-demo/portal"] }],
    });
  });
  afterEach(() => __resetPackRegistryForTest());

  it("reads a membership's scope: empty is a normal member, a registered value its scope, anything else unknown", () => {
    expect(externalScopeOf(null)).toBeNull();
    expect(externalScopeOf({})).toBeNull();
    expect(externalScopeOf({ accessScope: null })).toBeNull();
    expect(externalScopeOf({ accessScope: "" })).toBeNull();
    expect(externalScopeOf({ accessScope: "partner-portal" })).toBe("partner-portal");
    expect(externalScopeOf({ accessScope: "PARTNER-PORTAL" })).toBe("unknown");
    expect(externalScopeOf({ accessScope: "constructor" })).toBe("unknown");
  });

  it("refuses every scope when no extension registered one (the public build)", () => {
    __resetPackRegistryForTest();
    expect(externalScopeOf({ accessScope: "partner-portal" })).toBe("unknown");
    expect(externalLandingPath("partner-portal")).toBe(EXTERNAL_MEMBER_FALLBACK_PATH);
    expect(mayUseExternalSurface({ accessScope: "partner-portal" }, "partner-portal")).toBe(false);
  });

  it("lands a registered scope on its surface and an unknown one on the sign-in page", () => {
    expect(externalLandingPath("partner-portal")).toBe("/ext-demo/portal");
    expect(externalLandingPath("unknown")).toBe(EXTERNAL_MEMBER_FALLBACK_PATH);
  });

  it("prioritizes the registered surface over deployment home, profile completion and workspace selection", () => {
    for (const fallback of ["/tenant/home", "/getting-started?mode=identity-completion", "/login/workspaces"]) {
      expect(externalMemberPostLoginPath({ accessScope: "partner-portal" }, fallback)).toBe("/ext-demo/portal");
      expect(externalMemberPostLoginPath({ accessScope: "unknown-scope" }, fallback)).toBe("/login");
      expect(externalMemberPostLoginPath({ accessScope: null }, fallback)).toBe(fallback);
    }
  });

  it("matches the surface on segment boundaries only", () => {
    expect(isPathInExternalScope("partner-portal", "/ext-demo/portal")).toBe(true);
    expect(isPathInExternalScope("partner-portal", "/api/ext-demo/portal/orders")).toBe(true);
    expect(isPathInExternalScope("partner-portal", "/api/ext-demo/portal-x")).toBe(false);
    expect(isPathInExternalScope("partner-portal", "/ext-demo/other")).toBe(false);
    expect(isPathInExternalScope("partner-portal", "demo/portal")).toBe(false);
    expect(isPathInExternalScope("unknown", "/ext-demo/portal")).toBe(false);
  });

  it("lets a normal member use any surface and an external member only its own", () => {
    expect(mayUseExternalSurface({ accessScope: null }, undefined)).toBe(true);
    expect(mayUseExternalSurface({ accessScope: null }, "partner-portal")).toBe(true);
    expect(mayUseExternalSurface({ accessScope: "partner-portal" }, undefined)).toBe(false);
    expect(mayUseExternalSurface({ accessScope: "partner-portal" }, "partner-portal")).toBe(true);
    expect(mayUseExternalSurface({ accessScope: "x" }, "partner-portal")).toBe(false);
  });

  it("ignores a malformed surface and keeps the first registration of a scope", () => {
    __resetPackRegistryForTest();
    registerPackContributions("bad-pack", {
      externalMemberSurfaces: [
        { scope: "Bad Scope", landingPath: "/a", pathPrefixes: ["/a"] },
        { scope: "outside-landing", landingPath: "/elsewhere", pathPrefixes: ["/a"] },
        { scope: "relative-prefix", landingPath: "/a", pathPrefixes: ["a"] },
        { scope: "trailing-slash", landingPath: "/a/", pathPrefixes: ["/a/"] },
        { scope: "no-prefixes", landingPath: "/a", pathPrefixes: [] },
      ],
    });
    registerPackContributions("first", { externalMemberSurfaces: [{ scope: "partner-portal", landingPath: "/ext-demo/one", pathPrefixes: ["/ext-demo/one"] }] });
    registerPackContributions("second", { externalMemberSurfaces: [{ scope: "partner-portal", landingPath: "/ext-demo/two", pathPrefixes: ["/ext-demo/two"] }] });
    for (const scope of ["Bad Scope", "outside-landing", "relative-prefix", "trailing-slash", "no-prefixes"]) {
      expect(externalScopeOf({ accessScope: scope })).toBe("unknown");
    }
    expect(externalLandingPath("partner-portal")).toBe("/ext-demo/one");
    expect(isPathInExternalScope("partner-portal", "/ext-demo/two")).toBe(false);
  });

  it("validates and copies a closed business-action list independently of the website surface", () => {
    const source = ["fixture.record.read"];
    registerPackContributions("fixture-operator", { externalMemberSurfaces: [{
      scope: "operator-fixture", landingPath: "/ext-demo/operator", pathPrefixes: ["/ext-demo/operator"],
      businessActionCapabilities: source,
    }] });
    source.push("fixture.record.update");
    const enabled = getRegisteredExternalMemberSurface("operator-fixture");
    expect(enabled?.businessActionCapabilities).toEqual(["fixture.record.read"]);
    expect(Object.isFrozen(enabled?.businessActionCapabilities)).toBe(true);

    const denied = [[], ["fixture.*"], ["fixture.record.read", "fixture.record.read"], ["fixture.all"]];
    denied.forEach((list, i) => {
      const scope = `disabled-fixture-${i}`;
      registerPackContributions(scope, { externalMemberSurfaces: [{
        scope, landingPath: "/ext-demo/disabled", pathPrefixes: ["/ext-demo/disabled"], businessActionCapabilities: list,
      }] });
      expect(externalScopeOf({ accessScope: scope })).toBe(scope);
      expect(getRegisteredExternalMemberSurface(scope)).not.toHaveProperty("businessActionCapabilities");
    });
  });

  it("refuses a surface that would claim Core's own pages or a whole API namespace", () => {
    __resetPackRegistryForTest();
    const cases: Array<[string, string, string[]]> = [
      ["single-segment", "/portal", ["/portal"]],
      ["core-dashboard", "/dashboard/x", ["/dashboard/x"]],
      ["core-login", "/login/x", ["/login/x"]],
      ["core-settings", "/settings/x", ["/settings/x"]],
      ["core-runtime", "/runtime/partner-portal", ["/runtime/partner-portal"]],
      ["core-runtime-prefix", "/ext-demo/portal", ["/ext-demo/portal", "/runtime/problem-spaces"]],
      ["api-namespace", "/ext-demo/portal", ["/ext-demo/portal", "/api/ext-demo"]],
      ["dot-segment", "/ext-demo/../dashboard", ["/ext-demo/../dashboard"]],
      ["api-landing", "/api/ext-demo/portal", ["/api/ext-demo/portal"]],
    ];
    for (const [scope, landingPath, pathPrefixes] of cases) registerPackContributions("pack-" + scope, { externalMemberSurfaces: [{ scope, landingPath, pathPrefixes }] });
    for (const [scope] of cases) expect(externalScopeOf({ accessScope: scope })).toBe("unknown");
  });

  it("rejects extension landings under the personal signup page", () => {
    registerPackContributions("fixture", { externalMemberSurfaces: [{
      scope: "signup-shadow", landingPath: "/personal-signup/start", pathPrefixes: ["/personal-signup/start"],
    }] });
    expect(getRegisteredExternalMemberSurface("signup-shadow")).toBeNull();
  });

  it("reserves every top-level Core page directory, so no landing can loop with a Core page", () => {
    for (const group of ["(workspace)", "(auth)"]) {
      const dirs = readdirSync(join(process.cwd(), "app", group), { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith("(") && !d.name.startsWith("["));
      for (const d of dirs) expect(__isReservedSurfaceSegmentForTest(d.name), `${group}/${d.name}`).toBe(true);
    }
  });
});
