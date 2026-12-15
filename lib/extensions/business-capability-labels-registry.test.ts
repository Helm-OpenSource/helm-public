import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __resetPackRegistryForTest,
  readRegisteredBusinessCapabilityLabel,
  registerPackContributions,
  type BusinessCapabilityLabelContribution,
} from "./registry-contract";

const scope = "fixture.records.read";
const label = "查看示例记录";
const firstWorkspace = "fixture-workspace-one";
const secondWorkspace = "fixture-workspace-two";
const makeContribution = (workspaceId = firstWorkspace, id = scope) => ({
  workspaceIds: [workspaceId], labels: [{ id, label }],
});
const readLabel = (id: string, workspaceId = firstWorkspace, read = readRegisteredBusinessCapabilityLabel) => read({
  workspaceId, id: "fixture-membership", userId: "fixture-user", role: "MEMBER", status: "ACTIVE", accessScope: null,
}, { id: workspaceId, status: "ACTIVE" }, id);

afterEach(() => __resetPackRegistryForTest());

describe("business capability label registration", () => {
  it("initializes labels after reloading a registry created before labels existed", async () => {
    registerPackContributions("fixture-existing", {
      externalMemberSurfaces: [{ scope: "fixture-member", landingPath: "/fixture/member", pathPrefixes: ["/fixture/member"] }],
    });
    const existing = Reflect.get(globalThis, "__helm_pack_registry_store__");
    expect(Reflect.deleteProperty(existing, "businessCapabilityLabels")).toBe(true);
    vi.resetModules();
    const reloaded = await import("./registry-contract");

    expect(await readLabel(scope, firstWorkspace, reloaded.readRegisteredBusinessCapabilityLabel)).toBeUndefined();
    expect(reloaded.getRegisteredExternalMemberSurface("fixture-member")?.landingPath).toBe("/fixture/member");
    reloaded.registerPackContributions("fixture-existing", { businessCapabilityLabels: [makeContribution()] });
    expect(await readLabel(scope, firstWorkspace, reloaded.readRegisteredBusinessCapabilityLabel)).toBeUndefined();
    reloaded.registerPackContributions("fixture-new", { businessCapabilityLabels: [makeContribution()] });
    expect(await readLabel(scope, firstWorkspace, reloaded.readRegisteredBusinessCapabilityLabel)).toBe(label);
    expect(Reflect.get(globalThis, "__helm_pack_registry_store__")).toBe(existing);
  });

  it("preserves current labels and conflict checks across module reloads", async () => {
    registerPackContributions("fixture-first", { businessCapabilityLabels: [makeContribution()] });
    vi.resetModules();
    const reloaded = await import("./registry-contract");

    expect(await readLabel(scope, firstWorkspace, reloaded.readRegisteredBusinessCapabilityLabel)).toBe(label);
    expect(() => reloaded.registerPackContributions("fixture-other", { businessCapabilityLabels: [makeContribution()] }))
      .toThrow("Conflicting business capability label contribution");
    expect(await readLabel(scope, secondWorkspace, reloaded.readRegisteredBusinessCapabilityLabel)).toBeUndefined();
  });

  it.each([
    { workspaceIds: [], labels: [{ id: scope, label }] },
    { workspaceIds: ["*"], labels: [{ id: scope, label }] },
    { workspaceIds: [firstWorkspace], labels: [{ id: "fixture.any", label }] },
    { workspaceIds: [firstWorkspace], labels: [{ id: scope, label: "  " }] },
    { workspaceIds: [firstWorkspace], labels: [{ id: scope, label: "a\nb" }] },
    { workspaceIds: [firstWorkspace], labels: [{ id: scope, label, description: "unexpected" }] },
    { ...makeContribution(), getAccess: true },
    { ...makeContribution(), unknown: true },
  ])("rejects invalid contribution %j before storing any labels", async (invalid) => {
    const valid = makeContribution(firstWorkspace, "fixture.other.read");
    expect(() => registerPackContributions("fixture-pack", {
      businessCapabilityLabels: [valid, invalid as BusinessCapabilityLabelContribution],
    })).toThrow("Invalid business capability label contribution");
    expect(await readLabel(valid.labels[0].id)).toBeUndefined();
    registerPackContributions("fixture-pack", { businessCapabilityLabels: [valid] });
    expect(await readLabel(valid.labels[0].id)).toBe(label);
  });

  it.each([
    [makeContribution(), makeContribution()],
    [{ ...makeContribution(), workspaceIds: [firstWorkspace, firstWorkspace] }],
    [{ ...makeContribution(), labels: [{ id: scope, label }, { id: scope, label }] }],
    [makeContribution(firstWorkspace, "platform.blocker.references")],
  ])("rejects duplicate or Core-owned keys", (...contributions) => {
    expect(() => registerPackContributions("fixture-pack", { businessCapabilityLabels: contributions }))
      .toThrow("Conflicting business capability label contribution");
  });

  it("scopes conflicts to a workspace and preserves earlier registrations", async () => {
    const contribution = makeContribution();
    registerPackContributions("fixture-first", { businessCapabilityLabels: [contribution] });
    contribution.labels[0].label = "改写示例";
    registerPackContributions("fixture-first", { businessCapabilityLabels: [contribution] });
    expect(await readLabel(scope)).toBe(label);
    expect(await readLabel(scope, secondWorkspace)).toBeUndefined();
    expect(() => registerPackContributions("fixture-second", {
      businessCapabilityLabels: [makeContribution(secondWorkspace), contribution],
    })).toThrow("Conflicting business capability label contribution");
    expect(await readLabel(scope, secondWorkspace)).toBeUndefined();
    registerPackContributions("fixture-second", {
      businessCapabilityLabels: [{ ...contribution, workspaceIds: [secondWorkspace] }],
    });
    expect(await readLabel(scope, secondWorkspace)).toBe("改写示例");
    expect(await readLabel(scope)).toBe(label);
  });
});
