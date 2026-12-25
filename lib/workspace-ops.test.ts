import { describe, expect, it } from "vitest";
import {
  resolveWorkspaceDefaultLandingPath,
  normalizeWorkspaceUiConfig,
  mergeWorkspaceFeatureFlags,
  parseWorkspaceFeatureFlags,
} from "@/lib/workspace-ops";

describe("workspace ops", () => {
  it("resolves workspace UI locale through request, workspace and deployment defaults", () => {
    expect(
      normalizeWorkspaceUiConfig({
        requestLocale: "en-US",
        defaultLocale: "zh-CN",
        deploymentProfileDefaultLocale: "zh-CN",
      }).locale,
    ).toBe("en-US");

    expect(
      normalizeWorkspaceUiConfig({
        requestLocale: "fr-FR",
        defaultLocale: "en-US",
        deploymentProfileDefaultLocale: "zh-CN",
      }).locale,
    ).toBe("en-US");

    expect(
      normalizeWorkspaceUiConfig({
        requestLocale: "fr-FR",
        defaultLocale: "unknown",
        deploymentProfileDefaultLocale: "en-US",
      }).locale,
    ).toBe("en-US");
  });

  it("keeps existing workspace UI defaults stable", () => {
    expect(normalizeWorkspaceUiConfig({})).toMatchObject({
      locale: "zh-CN",
      pilotMode: true,
      captureConsentRequired: true,
      dataRetentionDays: 90,
      demoMode: null,
    });
  });

  it("parses feature flag overrides without disabling unspecified defaults", () => {
    expect(
      parseWorkspaceFeatureFlags(
        JSON.stringify({
          multilingualUi: false,
          swarmReadOnlyWorkers: true,
        }),
      ),
    ).toMatchObject({
      multilingualUi: false,
      diagnosticsCenter: true,
      swarmReadOnlyWorkers: true,
    });
  });

  it("controlTowerHome only accepts literal true (rollback invariant)", () => {
    expect(parseWorkspaceFeatureFlags(null).controlTowerHome).toBe(false);
    expect(
      parseWorkspaceFeatureFlags(JSON.stringify({ controlTowerHome: true }))
        .controlTowerHome,
    ).toBe(true);
    for (const bad of ["true", 1, "yes", {}, [], "false", 0, null]) {
      expect(
        parseWorkspaceFeatureFlags(JSON.stringify({ controlTowerHome: bad }))
          .controlTowerHome,
      ).toBe(false);
    }
    expect(parseWorkspaceFeatureFlags("not-json").controlTowerHome).toBe(false);
  });

  it("preserves legacy membership activation unless a workspace explicitly opts out", () => {
    expect(parseWorkspaceFeatureFlags(null).membershipAutoActivation).toBe(true);
    expect(parseWorkspaceFeatureFlags("not-json").membershipAutoActivation).toBe(true);
    expect(parseWorkspaceFeatureFlags(JSON.stringify({ membershipAutoActivation: true })).membershipAutoActivation).toBe(true);
    expect(parseWorkspaceFeatureFlags(JSON.stringify({ membershipAutoActivation: false })).membershipAutoActivation).toBe(false);
    for (const legacy of ["false", 1, "yes", {}, [], 0, null]) {
      expect(parseWorkspaceFeatureFlags(JSON.stringify({ membershipAutoActivation: legacy })).membershipAutoActivation).toBe(true);
    }
  });

  it("preserves hidden settings flags when setup saves only its visible subset", () => {
    const current = JSON.stringify({ membershipAutoActivation: false, controlTowerHome: true });
    const next = mergeWorkspaceFeatureFlags(current, { multilingualUi: false });

    expect(next).toMatchObject({
      membershipAutoActivation: false,
      controlTowerHome: true,
      multilingualUi: false,
    });
  });

  it("carries over keys written by other modules without changing them or their order", () => {
    const current = JSON.stringify({
      memberMcp: true,
      multilingualUi: true,
      businessActionCapabilities: ["fixture.record.read"],
      controlTowerHome: "true",
      fixtureNull: null,
    });
    const next = mergeWorkspaceFeatureFlags(current, { multilingualUi: false });

    expect(JSON.stringify(next)).toBe(
      '{"memberMcp":true,"multilingualUi":false,"businessActionCapabilities":["fixture.record.read"],' +
        // An invalid known value still follows its own rule.
        '"controlTowerHome":false,"fixtureNull":null,"diagnosticsCenter":true,"crmFirstImports":true,' +
        '"captureAudio":true,"llmEnhancement":true,"evolutionSignals":true,"swarmReadOnlyWorkers":false,' +
        '"membershipAutoActivation":true}',
    );
  });

  it("starts from the defaults when nothing is stored", () => {
    for (const empty of [null, undefined, "", " \t\r\n", "null", "{}"]) {
      expect(mergeWorkspaceFeatureFlags(empty, { captureAudio: false })).toEqual({
        ...parseWorkspaceFeatureFlags(null),
        captureAudio: false,
      });
    }
  });

  it("refuses to merge over stored text that is not a JSON object", () => {
    // Behind a byte order mark or a full-width space the keys are off for every reader; a save must not turn them on.
    const hidden = ['\uFEFF{"memberMcp":true}', '\u3000{"memberMcp":true}', "\uFEFF"];
    for (const unreadable of ["not-json", '{"memberMcp":', "[]", '"text"', "1", "0", "true", "false", ...hidden]) {
      expect(mergeWorkspaceFeatureFlags(unreadable, { multilingualUi: false })).toBeNull();
    }
  });
});

describe("resolveWorkspaceDefaultLandingPath", () => {
  it("returns a valid internal path", () => {
    expect(resolveWorkspaceDefaultLandingPath(JSON.stringify({ defaultLandingPath: "/tenant-os/home" }))).toBe("/tenant-os/home");
  });
  it("rejects external / malformed / self-loop targets", () => {
    expect(resolveWorkspaceDefaultLandingPath(JSON.stringify({ defaultLandingPath: "https://evil.example" }))).toBeNull();
    expect(resolveWorkspaceDefaultLandingPath(JSON.stringify({ defaultLandingPath: "//evil.example" }))).toBeNull();
    expect(resolveWorkspaceDefaultLandingPath(JSON.stringify({ defaultLandingPath: "javascript:alert(1)" }))).toBeNull();
    expect(resolveWorkspaceDefaultLandingPath(JSON.stringify({ defaultLandingPath: "/dashboard" }))).toBeNull();
    expect(resolveWorkspaceDefaultLandingPath(JSON.stringify({ defaultLandingPath: 42 }))).toBeNull();
    expect(resolveWorkspaceDefaultLandingPath(null)).toBeNull();
    expect(resolveWorkspaceDefaultLandingPath("not-json")).toBeNull();
  });
});
