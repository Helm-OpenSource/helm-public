import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BUSINESS_ACTION_ROUTES } from "./business-action-caller";

// Every admitted GET must hand an operator terminal caller to code written for
// the terminal before the handler reaches the website's session or answer. A
// handler that only swaps the website session for the terminal's records
// (`caller.kind === "business_action" ? caller.workspace : await getCurrentWorkspace()`)
// and goes on into the website's read sends the website's rows, free text and
// analytics to the terminal; this test fails on it.
//
// Recognised terminal paths, by shape rather than by route key:
// - a terminal-only handler: a browser caller is answered 404, or there is no
//   Authorization header to begin with;
// - a dispatch `if (caller.kind === "business_action") return …` or `{`, or
//   `if (terminal) return …`, ahead of every website session call and answer
//   (a dispatch that only returns refuseBusinessActionRole is a role check, not
//   a terminal read);
// - a browser branch `if (caller.kind === "browser") {` ahead of the website's code;
// - a call to one of the shared terminal handlers below, each checked in its own file.
const root = path.resolve(__dirname, "..", "..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

// Shared handlers a route hands its request to. Each must turn a browser caller away itself.
const DELEGATES: Record<string, { file: string; browser: string }> = {
  workspaceMemoryReferences: { file: "lib/memory/terminal-references.ts", browser: 'if (!request.headers.has("authorization")) return businessActionNotFound();' },
  blockerStatusRead: { file: "lib/memory/terminal-blocker-status.ts", browser: 'if (!request.headers.has("authorization")) return businessActionNotFound();' },
  commitmentStatusRead: { file: "lib/memory/terminal-blocker-status.ts", browser: 'if (!request.headers.has("authorization")) return businessActionNotFound();' },
  workspaceCsvTerminal: { file: "lib/imports/workspace-csv.service.ts", browser: 'if (caller.kind === "browser") return businessActionNotFound();' },
  getMeetingMemoryResult: { file: "lib/memory/meeting-memory-write.ts", browser: 'if (caller.kind === "browser") return new Response(null, { status: 404, headers });' },
  authorizeSupportPackReader: { file: "lib/ai-device/support-pack-reads.ts", browser: 'if (caller.kind === "browser") return businessActionNotFound();' },
  readTerminalRuntimePromotion: { file: "lib/helm-v2/meeting-memory-promotion-operation.ts", browser: 'if (caller.kind === "browser") return new Response(null, { status: 404, headers });' },
};

// Shared read skeletons that terminal readers run inside: each resolves the caller
// again in its own transaction and must turn a browser caller away there, before
// the query is parsed or anything is read. The readers listed with a skeleton must
// all run inside it.
const SKELETONS: Record<string, { file: string; browser: string; readers: string[] }> = {
  readWorkspaceMemoryForTerminal: {
    file: "lib/memory/terminal-references.ts",
    browser: 'if (caller.kind === "browser") return businessActionNotFound();',
    readers: ["lib/memory/terminal-memory-reads.ts", "lib/memory/terminal-memory-timeline.ts"],
  },
};

const TERMINAL_ONLY = [
  /if \(caller\.kind === "browser"\) return (?:businessActionNotFound\(\)|new Response\(null, \{ status: 404)/,
  /if \(!request\.headers\.has\("authorization"\)(?: \|\| !readBusinessActionConfig\(\))?\) return businessActionNotFound\(\);/,
];
const DISPATCH = [
  /if \(caller\.kind === "business_action"\) (?:\{|return (?!refuseBusinessActionRole\())/,
  /if \(terminal\) return /,
  /if \(caller\.kind === "browser"\) \{/,
  new RegExp(`\\b(?:${Object.keys(DELEGATES).join("|")})\\(`),
];
// The terminal's records standing in for the website session's, and a website session read only for a browser caller.
const SESSION_SWAP = /(?:caller\.kind === "business_action"|terminal) \? caller(?:\.\w+)? : await \w+\(\)/g;
const BROWSER_ONLY_SESSION = /if \(caller\.kind === "browser"\) await \w+\(\);/g;
const SESSION = /\b(?:getCurrentWorkspaceSessionOrNull|getCurrentWorkspaceSession|getCurrentWorkspace|requireCurrentUser)\(/;
const WEBSITE_ANSWER = /\bsuccessResponse\(|\bsuccess: true\b/;

function exportedBody(source: string, name: string) {
  const start = source.search(new RegExp(`export (?:async )?function ${name}\\b`));
  if (start === -1) return null;
  const next = source.indexOf("\nexport ", start + 1);
  return source.slice(start, next === -1 ? undefined : next);
}

function handlerBody(source: string, method: string) {
  const start = source.indexOf(`export async function ${method}(`);
  if (start === -1) return null;
  const next = source.indexOf("\nexport ", start + 1);
  return source.slice(start, next === -1 ? undefined : next);
}

function firstIndex(text: string, patterns: RegExp[]) {
  const found = patterns.map((pattern) => text.search(pattern)).filter((index) => index >= 0);
  return found.length ? Math.min(...found) : -1;
}

/** Why the terminal caller of one GET key does not reach a terminal path first, or null when it does. */
function terminalGetProblem(key: string, source: string): string | null {
  const [routePath = "", method = ""] = key.split(":");
  const constant = new RegExp(`export const ${method} = (\\w+)`).exec(source);
  if (constant) {
    return Object.hasOwn(DELEGATES, constant[1]!) ? null
      : `${routePath} hands ${method} to ${constant[1]}, which is not a known terminal handler`;
  }
  const body = handlerBody(source, method);
  if (body === null) return `${routePath} has no ${method} handler`;
  if (TERMINAL_ONLY.some((pattern) => pattern.test(body))) return null;
  const swapped = body.search(SESSION_SWAP) !== -1;
  const text = body.replace(SESSION_SWAP, "").replace(BROWSER_ONLY_SESSION, "");
  const dispatch = firstIndex(text, DISPATCH);
  if (dispatch === -1) return `${key} has no terminal path: the terminal caller runs the website's code`;
  const session = text.search(SESSION);
  if (session !== -1 && session < dispatch) return `${key} reads the website session before its terminal path`;
  const answer = text.search(WEBSITE_ANSWER);
  if (swapped && answer !== -1 && answer < dispatch) return `${key} builds the website's answer before its terminal path`;
  return null;
}

describe("business action GET routes", () => {
  it("hands every admitted GET's terminal caller to a terminal path before the website's code", () => {
    const keys = Object.keys(BUSINESS_ACTION_ROUTES).filter((key) => key.endsWith(":GET"));
    expect(keys.length).toBeGreaterThan(30);
    const problems = keys.flatMap((key) => {
      const problem = terminalGetProblem(key, read(path.join("app/api", key.split(":")[0]!, "route.ts")));
      return problem ? [problem] : [];
    });
    expect(problems).toEqual([]);
  });

  it("has every shared terminal handler turn a browser caller away itself", () => {
    for (const [name, { file, browser }] of Object.entries(DELEGATES)) {
      const source = read(file);
      expect(source, name).toMatch(new RegExp(`(?:function|const) ${name}\\b`));
      expect(source, name).toContain(browser);
    }
  });

  it("has every shared read skeleton turn a browser caller away before it parses or reads", () => {
    for (const [name, { file, browser, readers }] of Object.entries(SKELETONS)) {
      const body = exportedBody(read(file), name);
      expect(body, name).not.toBeNull();
      const refusal = body!.indexOf(browser);
      expect(refusal, `${name} turns a browser caller away`).toBeGreaterThan(body!.indexOf("resolveBusinessActionCaller("));
      for (const step of ["parse(", "auditedBusinessActionRead("]) {
        expect(body!.indexOf(step), `${name} reaches ${step} only after its browser refusal`).toBeGreaterThan(refusal);
      }
      for (const readerFile of readers) {
        const source = read(readerFile);
        const terminalReaders = [...source.matchAll(/export (?:async )?function (\w+ForTerminal)\b/g)].map((match) => match[1]!);
        expect(terminalReaders.length, readerFile).toBeGreaterThan(0);
        for (const reader of terminalReaders) expect(exportedBody(source, reader), reader).toContain(`${name}(`);
      }
    }
  });

  it("recognises a handler that swaps in the terminal's records and runs the website's read", () => {
    const leaking = `export async function GET(request: Request) {
  const caller = await resolveBusinessActionCaller(request, "fixture/records:GET");
  if (caller.kind === "refused") return caller.response;
  const workspace = caller.kind === "business_action" ? caller.workspace : await getCurrentWorkspace();
  return successResponse(await listRecords(workspace.id), "ok");
}`;
    expect(terminalGetProblem("fixture/records:GET", leaking)).toMatch(/no terminal path/);
    // A late dispatch, after the website's answer, still leaks.
    const late = leaking.replace('return successResponse(await listRecords(workspace.id), "ok");', `try {
    return successResponse(await listRecords(workspace.id), "ok");
  } catch {
    if (caller.kind === "business_action") return businessActionNotFound();
    return errorResponse("missing");
  }`);
    expect(terminalGetProblem("fixture/records:GET", late)).toMatch(/website's answer before/);
    // A role refusal alone is not a terminal read.
    const roleOnly = leaking.replace("  return successResponse", '  if (caller.kind === "business_action") return refuseBusinessActionRole(caller);\n  return successResponse');
    expect(terminalGetProblem("fixture/records:GET", roleOnly)).toMatch(/no terminal path/);
    // The website session read ahead of the dispatch is the website's code.
    const sessionFirst = `export async function GET(request: Request) {
  const caller = await resolveBusinessActionCaller(request, "fixture/records:GET");
  if (caller.kind === "refused") return caller.response;
  const workspace = await getCurrentWorkspace();
  if (caller.kind === "business_action") return readRecordsForTerminal(request, caller);
  return successResponse(await listRecords(workspace.id), "ok");
}`;
    expect(terminalGetProblem("fixture/records:GET", sessionFirst)).toMatch(/session before/);
    const dispatched = sessionFirst.replace("  const workspace = await getCurrentWorkspace();\n", "")
      .replace("  return successResponse", "  const workspace = await getCurrentWorkspace();\n  return successResponse");
    expect(terminalGetProblem("fixture/records:GET", dispatched)).toBeNull();
    expect(terminalGetProblem("fixture/records:GET", "export const GET = unknownHandler(\"fixture/records:GET\");")).toMatch(/not a known terminal handler/);
  });
});
