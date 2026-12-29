import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetPackRegistryForTest,
  readRegisteredBusinessCapabilityDisplay,
  readRegisteredBusinessCapabilityLabel,
  registerPackContributions,
  type BusinessCapabilityLabelContribution,
} from "./registry-contract";
import { __resetExtensionApiRoutesForTest, resolveExtensionApiRoute } from "./api-route-registry";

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

describe("business capability description registration", () => {
  const description = "查看示例记录的数量，不修改数据。";
  const describeIn = (workspaceId = firstWorkspace, id = scope, text = description) => ({
    workspaceIds: [workspaceId], descriptions: [{ id, description: text }],
  });
  const readDisplay = (id: string, workspaceId = firstWorkspace, read = readRegisteredBusinessCapabilityDisplay) => read({
    workspaceId, id: "fixture-membership", userId: "fixture-user", role: "MEMBER", status: "ACTIVE", accessScope: null,
  }, { id: workspaceId, status: "ACTIVE" }, id);
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { warn = vi.spyOn(console, "warn").mockImplementation(() => undefined); });
  afterEach(() => {
    warn.mockRestore();
    __resetExtensionApiRoutesForTest();
  });

  it("is optional and never supplies a missing name", async () => {
    registerPackContributions("fixture-names-only", { businessCapabilityLabels: [makeContribution()] });
    expect(await readDisplay(scope)).toEqual({ label });
    registerPackContributions("fixture-descriptions", { businessCapabilityDescriptions: [describeIn(firstWorkspace, "fixture.other.read")] });
    expect(await readDisplay("fixture.other.read")).toEqual({ description });
    expect(await readLabel("fixture.other.read")).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it("keeps one capability's descriptions apart when two packs serve different workspaces", async () => {
    registerPackContributions("fixture-first", {
      businessCapabilityLabels: [makeContribution()], businessCapabilityDescriptions: [describeIn()],
    });
    registerPackContributions("fixture-second", {
      businessCapabilityLabels: [makeContribution(secondWorkspace)],
      businessCapabilityDescriptions: [describeIn(secondWorkspace, scope, "另一个工作区的说明。")],
    });
    expect(await readDisplay(scope)).toEqual({ label, description });
    expect(await readDisplay(scope, secondWorkspace)).toEqual({ label, description: "另一个工作区的说明。" });
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ["not a list", "text"],
    ["an ID outside the grammar", [describeIn(firstWorkspace, "not an id")]],
    ["a blank description", [describeIn(firstWorkspace, scope, " ")]],
    ["a line break", [describeIn(firstWorkspace, scope, "a\nb")]],
    ["301 characters", [describeIn(firstWorkspace, scope, "长".repeat(301))]],
    ["no workspace", [{ ...describeIn(), workspaceIds: [] }]],
    ["an unknown key", [{ ...describeIn(), label }]],
    ["the entry shape without workspaces", [{ id: scope, description }]],
    ["one capability twice in a workspace", [describeIn(), describeIn()]],
    ["a capability another pack described in this workspace", [describeIn(firstWorkspace, "fixture.taken.read", "另一句。")]],
  ])("drops only the pack's descriptions for %s; its names and API routes still register", async (_name, bad) => {
    registerPackContributions("fixture-first", { businessCapabilityDescriptions: [describeIn(firstWorkspace, "fixture.taken.read")] });
    const handler = async () => new Response(null);
    registerPackContributions("fixture-pack", {
      businessCapabilityLabels: [makeContribution()],
      // A valid entry ahead of the bad one is dropped with it: a pack's descriptions are stored together or not at all.
      businessCapabilityDescriptions: (Array.isArray(bad) ? [describeIn(secondWorkspace), ...bad] : bad) as never,
      apiRoutes: [{ method: "GET", pattern: "fixture/records", authorization: { kind: "handler_owned", evidence: "fixture" }, handler }],
    });
    expect(await readDisplay(scope)).toEqual({ label });
    expect(await readDisplay(scope, secondWorkspace)).toEqual({});
    expect(await readDisplay("fixture.taken.read")).toEqual({ description });
    expect(resolveExtensionApiRoute("GET", ["fixture", "records"])?.handler).toBe(handler);
    expect(warn.mock.calls).toEqual([["business_capability_descriptions_ignored"]]);
  });

  it("initializes on a registry created before descriptions existed", async () => {
    registerPackContributions("fixture-existing", { businessCapabilityLabels: [makeContribution()] });
    const existing = Reflect.get(globalThis, "__helm_pack_registry_store__");
    expect(Reflect.deleteProperty(existing, "businessCapabilityDescriptions")).toBe(true);
    vi.resetModules();
    const reloaded = await import("./registry-contract");
    const read = reloaded.readRegisteredBusinessCapabilityDisplay;
    expect(await readDisplay(scope, firstWorkspace, read)).toEqual({ label });
    reloaded.registerPackContributions("fixture-new", { businessCapabilityDescriptions: [describeIn()] });
    expect(await readDisplay(scope, firstWorkspace, read)).toEqual({ label, description });
  });
});
