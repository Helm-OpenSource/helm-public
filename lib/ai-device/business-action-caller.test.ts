import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Call counters around the real classifier and audit writer: a refusal before
// classification must reach neither. Cases that do classify here answer from a
// stubbed result; the real classifier is exercised in the MySQL suite.
vi.mock("./business-action-device", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./business-action-device")>();
  return { ...actual, classifyBusinessActionAccessToken: vi.fn(actual.classifyBusinessActionAccessToken) };
});
vi.mock("@/lib/audit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/audit")>();
  return { ...actual, writeAuditLog: vi.fn(actual.writeAuditLog) };
});

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { writeAuditLog } from "@/lib/audit";
import { BUSINESS_CAPABILITY_LABELS } from "@/lib/member-mcp/capability-catalog";
import { MEMBER_MCP_TOKEN_PREFIX } from "@/lib/member-mcp/contract";
import { BUSINESS_ACTION_ROUTES, readBusinessActionRoutes, resolveBusinessActionCaller } from "./business-action-caller";
import { isCapabilityId, mintBusinessActionSecret } from "./business-action-contract";
import { classifyBusinessActionAccessToken } from "./business-action-device";
import { mintAiDeviceSecret } from "./device-contract";

const table = { "fixture/records:GET": "fixture.record.read", "fixture/records:POST": "fixture.record-change.submit" };
const route = "fixture/records:GET";
const url = "https://site.example.test/api/fixture/records";
const access = mintBusinessActionSecret("access").value;
const classify = vi.mocked(classifyBusinessActionAccessToken);
const audit = vi.mocked(writeAuditLog);
const root = path.resolve(__dirname, "..", "..");
const routeFiles = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((item) =>
  item.isDirectory() ? routeFiles(path.join(dir, item.name)) : item.name === "route.ts" ? [path.join(dir, item.name)] : []);

function channelOn(routes = route) {
  vi.stubEnv("HELM_MEMBER_MCP_ENABLED", "true");
  vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "true");
  vi.stubEnv("HELM_BUSINESS_ACTION_RESOURCE", "https://site.example.test/business-actions");
  vi.stubEnv("APP_URL", "https://issuer.example.test");
  vi.stubEnv("HELM_BUSINESS_ACTION_ROUTES", routes);
}

const call = (headers: Record<string, string>, key = route) =>
  resolveBusinessActionCaller(new Request(url, { headers }), key, { table });

async function outward(caller: Awaited<ReturnType<typeof resolveBusinessActionCaller>>) {
  if (caller.kind !== "refused") throw new Error(`Expected a refusal, got ${caller.kind}`);
  const { response } = caller;
  return { status: response.status, body: await response.text(), cacheControl: response.headers.get("cache-control") };
}

let warn: ReturnType<typeof vi.spyOn>;
let error: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  classify.mockClear();
  audit.mockClear();
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  error = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  warn.mockRestore();
  error.mockRestore();
});

describe("business action route entry: configuration", () => {
  it("admits the reviewed routes in code, each calling the entry with its own key, and lists none by default", () => {
    expect(BUSINESS_ACTION_ROUTES).toEqual({
      "evolution/delta-events:GET": "platform.evolution-delta-events.list",
      "imports/csv/contacts/preview:POST": "platform.contact-csv.preview",
      "imports/csv/contacts:GET": "platform.contact-csv.result",
      "imports/csv/contacts:POST": "platform.contact-csv.run",
      "imports/csv/opportunities/preview:POST": "platform.opportunity-csv.preview",
      "imports/csv/opportunities:GET": "platform.opportunity-csv.result",
      "imports/csv/opportunities:POST": "platform.opportunity-csv.run",
      "imports/csv/meetings/preview:POST": "platform.meeting-csv.preview",
      "imports/csv/meetings:GET": "platform.meeting-csv.result",
      "imports/csv/meetings:POST": "platform.meeting-csv.run",
      "evolution/insights:GET": "platform.evolution-insights.list",
      "evolution/patterns:GET": "platform.evolution-patterns.list",
      "evolution/skill-suggestions:GET": "platform.skill-suggestion.list",
      "evolution/strategy-suggestions:GET": "platform.strategy-suggestion.list",
      "blockers:GET": "platform.blocker.list",
      "commitments:GET": "platform.commitment.list",
      "blockers/[id]/terminal-status:GET": "platform.blocker.status-read",
      "blockers/[id]/terminal-status:POST": "platform.blocker.change-status",
      "blockers/[id]/terminal-resolve:POST": "platform.blocker.resolve",
      "blockers/references:GET": "platform.blocker.references",
      "commitments/[id]/terminal-status:GET": "platform.commitment.status-read",
      "commitments/[id]/terminal-status:POST": "platform.commitment.change-status",
      "commitments/references:GET": "platform.commitment.references",
      "conversation-capture/[sessionId]:GET": "platform.conversation-capture.get",
      "conversation-capture/[sessionId]/results:GET": "platform.conversation-capture.get",
      "helm-v2/runtime/cache-health:GET": "platform.runtime-cache.health",
      "helm-v2/runtime/consolidation/jobs:GET": "platform.runtime-consolidation-job.list",
      "helm-v2/runtime/memory/promote:POST": "platform.runtime-memory.promote-meeting",
      "helm-v2/runtime/memory/promote:GET": "platform.runtime-memory.promotion-result",
      "helm-v2/runtime/player-coach/queue:GET": "platform.runtime-player-coach.queue",
      "helm-v2/runtime/problem-spaces:GET": "platform.runtime-problem-space.list",
      "helm-v2/runtime/problem-spaces/[id]/brief:GET": "platform.runtime-problem-space.brief",
      "helm-v2/runtime/problem-spaces/[id]/brief/generate:POST": "platform.runtime-problem-space.brief-generate",
      "helm-v2/runtime/problem-spaces/[id]/brief/generate:GET": "platform.runtime-problem-space.brief-generation-result",
      "helm-v2/runtime/reflection/jobs:GET": "platform.runtime-reflection-job.list",
      "helm-v2/runtime/session-trace:GET": "platform.runtime-session.trace",
      "llm/logs:GET": "platform.llm-log.list",
      "meetings/[id]/blockers:POST": "platform.meeting-blocker.create",
      "meetings/[id]/commitments:POST": "platform.meeting-commitment.create",
      "meetings/[id]/memory-result:GET": "platform.meeting-memory.result",
      "memory/facts:GET": "platform.memory-fact.list",
      "memory/timeline:GET": "platform.memory.timeline",
      "settings/member-agent-connections/mine:GET": "platform.ai-access.list",
      "settings/member-agent-connections/session-receipt:GET": "platform.ai-access.session-receipt",
      "recommendations/[id]/explanation:GET": "platform.recommendation.explanation",
      "settings/org-admin/support-pack/guide:GET": "platform.support-pack.export-guide",
      "settings/org-admin/support-pack/receipt:GET": "platform.support-pack.export-receipt",
      "billing/v1/wallet:GET": "money.wallet.query",
      "billing/v1/topup-orders/[id]:GET": "money.topup-order.query",
    });
    const blockerDelegates: Record<string, string> = {
      "commitments/[id]/terminal-status:GET": "commitmentStatusRead",
      "commitments/[id]/terminal-status:POST": "commitmentStatusWrite",
      "blockers/[id]/terminal-status:GET": "blockerStatusRead",
      "blockers/[id]/terminal-status:POST": 'blockerStatusWrite("status")',
      "blockers/[id]/terminal-resolve:POST": 'blockerStatusWrite("resolve")',
    };
    const blockerHandler = readFileSync(path.join(root, "lib/memory/terminal-blocker-status.ts"), "utf8");
    for (const [key, capability] of Object.entries(BUSINESS_ACTION_ROUTES)) {
      expect(isCapabilityId(capability), capability).toBe(true);
      // Every admitted capability has a display name for the access request and approval pages.
      expect(Object.hasOwn(BUSINESS_CAPABILITY_LABELS, capability), capability).toBe(true);
      const [routePath, method] = key.split(":");
      const source = readFileSync(path.join(root, "app/api", routePath ?? "", "route.ts"), "utf8");
      if (Object.hasOwn(blockerDelegates, key)) {
        expect(source).toContain(`export const ${method} = ${blockerDelegates[key]};`);
        expect(blockerHandler).toContain(`"${key}"`);
        continue;
      }
      if (key === "blockers/references:GET" || key === "commitments/references:GET") {
        expect(source, key).toContain('export const GET = workspaceMemoryReferences("' + key + '",');
        const shared = readFileSync(path.join(root, "lib/memory/terminal-references.ts"), "utf8");
        expect(shared).toContain("resolveBusinessActionCaller(request, route, { client })");
        continue;
      }
      expect(source, key).toMatch(new RegExp(`export async function ${method}\\(\\s*request: Request`));
      expect(source, key).toMatch(new RegExp(`resolveBusinessActionCaller\\(request, "${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"[,)]`));
    }
    // And no route passes a key the table does not admit.
    const called = routeFiles(path.join(root, "app/api")).flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(/(?:resolveBusinessActionCaller\(request, |workspaceMemoryReferences\()"([^"]+)"(?:,|\))/g)].map((match) => match[1]));
    expect([...called, ...Object.keys(blockerDelegates)].sort()).toEqual(Object.keys(BUSINESS_ACTION_ROUTES).sort());
    expect(readBusinessActionRoutes({})).toEqual([]);
    expect(readBusinessActionRoutes({ HELM_BUSINESS_ACTION_ROUTES: "evolution/patterns:GET" })).toEqual(["evolution/patterns:GET"]);
    expect(readBusinessActionRoutes({ HELM_BUSINESS_ACTION_ROUTES: "" }, table)).toEqual([]);
    expect(readBusinessActionRoutes({ HELM_BUSINESS_ACTION_ROUTES: " fixture/records:GET , " }, table)).toEqual([route]);
    // A listed key the code does not know misconfigures the whole entry.
    expect(readBusinessActionRoutes({ HELM_BUSINESS_ACTION_ROUTES: "fixture/records:GET,fixture/other:GET" }, table)).toBeNull();
    expect(readBusinessActionRoutes({ HELM_BUSINESS_ACTION_ROUTES: route })).toBeNull();
  });

  it("has every admitted handler that refuses on its own answer a terminal caller through the entry", () => {
    // A handler body with a 403 or a role check must hand a terminal caller to
    // refuseBusinessActionRole, or that caller would get the route's own answer
    // and leave no audit row.
    //
    // Recognised role checks: a 403, a `.role` read, can*(), and require*/assert*/
    // ensure*/is*/has* calls whose name speaks of a role, admin, owner, capability,
    // permission or access. Not recognised: checks made inside services or helpers
    // the handler calls, and differently named predicates. Ownership asserts
    // (assertWorkspaceObjectOwnership) answer "not found", not a role refusal, and
    // are deliberately not matched.
    const roleCheck = new RegExp([
      String.raw`\b403\b`,
      String.raw`\.role\b`,
      String.raw`\bcan[A-Z]\w*\(`,
      String.raw`\b(?:require|assert|ensure)\w*(?:Role|Admin|Owner(?!ship)|Capabilit|Permission|Access)\w*\(`,
      String.raw`\b(?:is|has)[A-Z]\w*(?:Role|Admin|Owner(?!ship)|Capabilit|Permission|Allowed|Permitted)\w*\(`,
    ].join("|"));
    const refusing: string[] = [];
    for (const key of Object.keys(BUSINESS_ACTION_ROUTES)) {
      const [routePath, method] = key.split(":");
      const source = readFileSync(path.join(root, "app/api", routePath ?? "", "route.ts"), "utf8");
      const start = source.indexOf(`export async function ${method}(`);
      const next = source.indexOf("\nexport ", start + 1);
      const body = source.slice(start, next === -1 ? undefined : next);
      if (!roleCheck.test(body)) continue;
      refusing.push(key);
      if (key === "helm-v2/runtime/player-coach/queue:GET") {
        expect(body, key).toContain("return result instanceof Response ? result : refuseBusinessActionRole(result);");
      } else if (key === "helm-v2/runtime/session-trace:GET") {
        expect(body, key).toMatch(/if \(caller\.kind === "browser"\) return businessActionNotFound\(\);/);
        expect(body, key).toMatch(/if \(!canReviewWorkspaceRuntime\(caller\.membership\.role\)\) return refuseBusinessActionRole\(caller, tx\);/);
      } else if (key === "helm-v2/runtime/problem-spaces:GET") {
        expect(body, key).toMatch(/if \(caller\.kind === "business_action"\) \{\s*if \(caller\.membership\.role !== WorkspaceRole\.OWNER && caller\.membership\.role !== WorkspaceRole\.ADMIN\) \{\s*return refuseBusinessActionRole\(caller\);/);
      } else if (body.includes('if (caller.kind === "browser") return new Response(null, { status: 404, headers });')) {
        expect(body, key).toMatch(/if \(!canManageWorkspaceRuntime\(caller\.membership\.role\)\) return refuseBusinessActionRole\(caller, client\);/);
      } else {
        expect(body, key).toMatch(/if \(caller\.kind === "business_action"\) return refuseBusinessActionRole\(caller\);/);
      }
    }
    // The billing reads refuse inside their services (the wallet and top-up order role rule). Their
    // terminal branch maps that refusal to refuseBusinessActionRole in one shared helper.
    const billingTerminal = readFileSync(path.join(root, "lib/billing/terminal-reads.ts"), "utf8");
    expect(billingTerminal).toContain("if (code === codes.role) return refuseBusinessActionRole(caller);");
    for (const [key, call] of [["billing/v1/wallet:GET", "return readWalletForTerminal(caller, request);"],
      ["billing/v1/topup-orders/[id]:GET", "return readTopupOrderForTerminal(caller, request, params);"]] as const) {
      const source = readFileSync(path.join(root, "app/api", key.split(":")[0] ?? "", "route.ts"), "utf8");
      expect(source, key).toContain(`if (caller.kind === "business_action") ${call}`);
      expect(refusing).not.toContain(key);
    }
    // The handlers known to refuse on their own; a key added here is checked above.
    expect(refusing.sort()).toEqual([
      "evolution/delta-events:GET",
      "evolution/insights:GET", "evolution/patterns:GET", "evolution/skill-suggestions:GET", "evolution/strategy-suggestions:GET",
      "helm-v2/runtime/player-coach/queue:GET",
      "helm-v2/runtime/problem-spaces/[id]/brief/generate:GET", "helm-v2/runtime/problem-spaces/[id]/brief/generate:POST",
      "helm-v2/runtime/problem-spaces:GET", "helm-v2/runtime/session-trace:GET", "llm/logs:GET",
    ]);
  });
});

describe("business action route entry: browser callers", () => {
  it("leaves every request to the browser session while the channel is off", async () => {
    vi.stubEnv("HELM_BUSINESS_ACTION_ROUTES", route);
    expect(await call({ authorization: `Bearer ${access}` })).toEqual({ kind: "browser" });
    channelOn();
    vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "false");
    expect(await call({ authorization: `Bearer ${access}` })).toEqual({ kind: "browser" });
    expect(classify).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("leaves a request without an Authorization header to the browser session", async () => {
    channelOn();
    expect(await call({ cookie: "fixture=1", origin: "https://site.example.test", "sec-fetch-site": "same-origin" }))
      .toEqual({ kind: "browser" });
    // Also with a list the code does not know: the browser path never reads it.
    channelOn("fixture/other:GET");
    expect(await call({})).toEqual({ kind: "browser" });
    expect(classify).not.toHaveBeenCalled();
  });
});

describe("business action route entry: refusals before classification", () => {
  const signIn = { status: 401, body: JSON.stringify({ error: { code: "sign_in_required" } }), cacheControl: "no-store" };
  const notAllowed = { status: 403, body: JSON.stringify({ error: { code: "route_not_allowed" } }), cacheControl: "no-store" };
  const cases: Array<{ name: string; reason: string; routes?: string; key?: string; headers: Record<string, string>; answer: object }> = [
    { name: "a list with a key the code does not know", reason: "misconfigured", routes: `${route},fixture/other:GET`,
      headers: { authorization: `Bearer ${access}` },
      answer: { status: 503, body: JSON.stringify({ error: { code: "cli_channel_misconfigured" } }), cacheControl: "no-store" } },
    { name: "a key the code does not know", reason: "route_unknown", key: "fixture/other:GET",
      headers: { authorization: `Bearer ${access}` }, answer: notAllowed },
    { name: "a key the deployment does not list", reason: "route_not_listed", key: "fixture/records:POST",
      headers: { authorization: `Bearer ${access}` }, answer: { status: 404, body: "", cacheControl: "no-store" } },
    { name: "a Cookie", reason: "browser_context", headers: { authorization: `Bearer ${access}`, cookie: "fixture=1" }, answer: notAllowed },
    { name: "an Origin", reason: "browser_context", headers: { authorization: `Bearer ${access}`, origin: "https://site.example.test" }, answer: notAllowed },
    ...["same-origin", "same-site", "cross-site"].map((site) => ({
      name: `sec-fetch-site ${site}`, reason: "browser_context",
      headers: { authorization: `Bearer ${access}`, "sec-fetch-site": site }, answer: notAllowed,
    })),
    { name: "another scheme", reason: "malformed", headers: { authorization: "Basic Zml4dHVyZTpmaXh0dXJl" }, answer: signIn },
    { name: "a lowercase scheme", reason: "malformed", headers: { authorization: `bearer ${access}` }, answer: signIn },
    { name: "an empty business credential", reason: "malformed", headers: { authorization: "Bearer hba_" }, answer: signIn },
    { name: "a member AI client credential", reason: "malformed",
      headers: { authorization: `Bearer ${MEMBER_MCP_TOKEN_PREFIX}${"A".repeat(43)}` }, answer: signIn },
    { name: "a read-only AI device credential", reason: "malformed",
      headers: { authorization: `Bearer ${mintAiDeviceSecret("access").value}` }, answer: signIn },
    { name: "a business refresh credential", reason: "malformed",
      headers: { authorization: `Bearer ${mintBusinessActionSecret("refresh").value}` }, answer: signIn },
  ];

  it.each(cases)("refuses $name with a closed answer, one log line and no audit row", async ({ reason, routes, key, headers, answer }) => {
    channelOn(routes);
    expect(await outward(await call(headers, key))).toEqual(answer);
    expect(classify).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("[business-action]", JSON.stringify({ event: "call_refused", reason, route: key ?? route }));
  });

  it("does not take sec-fetch-site none for a browser context", async () => {
    channelOn();
    classify.mockResolvedValueOnce({ ok: false, code: "token_invalid" });
    expect((await outward(await call({ authorization: `Bearer ${access}`, "sec-fetch-site": "none" }))).status).toBe(401);
    expect(classify).toHaveBeenCalledWith(access);
  });
});

describe("business action route entry: unidentified and failed classification", () => {
  type Code = "channel_disabled" | "token_invalid" | "token_expired" | "credential_revoked" | "standing_lost";
  const unidentified: Array<{ code: Code; status: number; body: string }> = [
    { code: "channel_disabled", status: 404, body: "" },
    ...(["token_invalid", "token_expired", "credential_revoked", "standing_lost"] as const)
      .map((code) => ({ code, status: 401, body: JSON.stringify({ error: { code: "sign_in_required" } }) })),
  ];

  it.each(unidentified)("answers the classifier's $code without an audit row", async ({ code, status, body }) => {
    channelOn();
    classify.mockResolvedValueOnce({ ok: false, code });
    expect(await outward(await call({ authorization: `Bearer ${access}` }))).toEqual({ status, body, cacheControl: "no-store" });
    expect(audit).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith("[business-action]", JSON.stringify({ event: "call_refused", reason: code, route }));
  });

  it("answers a classifier failure 503 with a fixed log line and nothing from the error", async () => {
    channelOn();
    classify.mockRejectedValueOnce(Object.assign(new Error(`fixture failure ${access}`), { code: "P2024" }));
    expect(await outward(await call({ authorization: `Bearer ${access}` }))).toEqual({
      status: 503, body: JSON.stringify({ error: { code: "temporarily_unavailable" } }), cacheControl: "no-store",
    });
    expect(audit).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith("[business-action]", JSON.stringify({ event: "call_failed", route, error: "Error:P2024" }));
    expect(JSON.stringify([...warn.mock.calls, ...error.mock.calls])).not.toContain(access);
  });
});
