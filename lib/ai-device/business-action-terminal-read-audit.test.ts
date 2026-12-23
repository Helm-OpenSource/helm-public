import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BUSINESS_ACTION_ROUTES } from "./business-action-caller";

// Every admitted GET must record a successful terminal read before it answers.
// The one way to do that is auditedBusinessActionRead, which writes the fixed
// read audit row first and answers the closed 503 without data when it cannot.
// A GET handler passes when it calls auditedBusinessActionRead itself or hands
// the request to one of the shared terminal handlers below, each checked in its
// own file. The check is by shape: it shows a handler reaches the audited read,
// not that every branch of it does.
const root = path.resolve(__dirname, "..", "..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");
const AUDITED = "auditedBusinessActionRead(";

// Shared terminal handlers and the file that defines each one.
const DELEGATES: Record<string, string> = {
  workspaceMemoryReferences: "lib/memory/terminal-references.ts",
  readWorkspaceMemoryForTerminal: "lib/memory/terminal-references.ts",
  readBlockersForTerminal: "lib/memory/terminal-memory-reads.ts",
  readCommitmentsForTerminal: "lib/memory/terminal-memory-reads.ts",
  readMemoryFactsForTerminal: "lib/memory/terminal-memory-reads.ts",
  readRecommendationExplanationForTerminal: "lib/memory/terminal-memory-reads.ts",
  readMemoryTimelineForTerminal: "lib/memory/terminal-memory-timeline.ts",
  blockerStatusRead: "lib/memory/terminal-blocker-status.ts",
  commitmentStatusRead: "lib/memory/terminal-blocker-status.ts",
  readWalletForTerminal: "lib/billing/terminal-reads.ts",
  readTopupOrderForTerminal: "lib/billing/terminal-reads.ts",
  workspaceCsvTerminal: "lib/imports/workspace-csv.service.ts",
  getMeetingMemoryResult: "lib/memory/meeting-memory-write.ts",
  readTerminalRuntimePromotion: "lib/helm-v2/meeting-memory-promotion-operation.ts",
};
const callsDelegate = (text: string) => Object.keys(DELEGATES).some((name) => new RegExp(`\\b${name}\\(`).test(text));

function functionBody(source: string, name: string) {
  const at = source.search(new RegExp(`(?:^|\\n)(?:export )?(?:async )?function ${name}\\b`));
  if (at === -1) return null;
  const end = source.slice(at + 1).search(/\n(?:export )?(?:async )?function |\nexport /);
  return source.slice(at, end === -1 ? undefined : at + 1 + end);
}

/** The body of an exported handler; for `export const name = factory(...)`, the factory's body. */
function definition(source: string, name: string) {
  const start = source.search(new RegExp(`export (?:async )?function ${name}\\b`));
  if (start !== -1) {
    const next = source.indexOf("\nexport ", start + 1);
    return source.slice(start, next === -1 ? undefined : next);
  }
  // `export const name = factory(...)`: the factory's own body is the handler.
  const factory = new RegExp(`export const ${name} = (\\w+)\\(`).exec(source)?.[1];
  return factory ? functionBody(source, factory) : null;
}

/** Whether a handler body reaches the audited read itself, through another shared handler, or through a helper in its own file. */
function reachesAudit(source: string, body: string, self: string) {
  if (body.includes(AUDITED)) return true;
  if (Object.keys(DELEGATES).some((other) => other !== self && body.includes(`${other}(`))) return true;
  return [...body.matchAll(/\b(\w+)\(/g)].some(([, helper]) => helper !== self && !!functionBody(source, helper!)?.includes(AUDITED));
}

/** Why one GET key's terminal success is not audited, or null when the handler reaches the audited read. */
function unauditedGet(key: string, source: string): string | null {
  const [routePath = "", method = ""] = key.split(":");
  const constant = new RegExp(`export const ${method} = (\\w+)`).exec(source);
  if (constant) {
    return Object.hasOwn(DELEGATES, constant[1]!) ? null
      : `${routePath} hands ${method} to ${constant[1]}, which is not a known audited terminal handler`;
  }
  const start = source.indexOf(`export async function ${method}(`);
  if (start === -1) return `${routePath} has no ${method} handler`;
  const next = source.indexOf("\nexport ", start + 1);
  const body = source.slice(start, next === -1 ? undefined : next);
  return body.includes(AUDITED) || callsDelegate(body) ? null
    : `${key} answers a terminal read without ${AUDITED.slice(0, -1)}`;
}

describe("business action GET routes", () => {
  it("records every admitted GET's successful terminal read through the audited read", () => {
    const keys = Object.keys(BUSINESS_ACTION_ROUTES).filter((key) => key.endsWith(":GET"));
    expect(keys.length).toBeGreaterThan(30);
    const problems = keys.flatMap((key) => {
      const problem = unauditedGet(key, read(path.join("app/api", key.split(":")[0]!, "route.ts")));
      return problem ? [problem] : [];
    });
    expect(problems).toEqual([]);
  });

  it("has every shared terminal handler reach the audited read itself", () => {
    for (const [name, file] of Object.entries(DELEGATES)) {
      const source = read(file);
      const body = definition(source, name);
      expect(body, name).not.toBeNull();
      expect(reachesAudit(source, body!, name), name).toBe(true);
    }
  });

  it("recognises a terminal read that answers without its audit row", () => {
    const unaudited = `export async function GET(request: Request) {
  const caller = await resolveBusinessActionCaller(request, "fixture/records:GET");
  if (caller.kind === "refused") return caller.response;
  if (caller.kind === "business_action") return Response.json({ success: true, data: await listRecords(caller.workspace.id) });
  return Response.json(await listWebsiteRecords());
}`;
    expect(unauditedGet("fixture/records:GET", unaudited)).toMatch(/without auditedBusinessActionRead/);
    const audited = unaudited.replace("return Response.json({ success: true, data: await listRecords(caller.workspace.id) })",
      "return auditedBusinessActionRead(caller, () => listRecords(caller.workspace.id))");
    expect(unauditedGet("fixture/records:GET", audited)).toBeNull();
    const delegated = unaudited.replace("return Response.json({ success: true, data: await listRecords(caller.workspace.id) })",
      "return readBlockersForTerminal(request, caller)");
    expect(unauditedGet("fixture/records:GET", delegated)).toBeNull();
    expect(unauditedGet("fixture/records:GET", "export const GET = unknownHandler(\"fixture/records:GET\");"))
      .toMatch(/not a known audited terminal handler/);
  });
});
