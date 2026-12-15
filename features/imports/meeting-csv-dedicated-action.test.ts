import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runCsvImportAction } from "./actions";
import { registerDedicatedMeetingImport } from "@/lib/imports/dedicated-meeting-import";

const fixture = vi.hoisted(() => ({
  scope: "b".repeat(64), role: "ADMIN", headers: new Headers(), sessionKey: "synthetic",
  native: vi.fn(async () => ({ importedCount: 0, failedCount: 0, errors: [], stats: {} })),
  ensureProcessing: vi.fn(), usage: vi.fn(), forward: vi.fn(async (_request: Request, _channel: string) => new Response(null, { status: 503 })),
}));
vi.mock("next/headers", () => ({
  headers: async () => fixture.headers,
  cookies: async () => ({ get: () => fixture.sessionKey ? { value: fixture.sessionKey } : undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth/session", async (load) => ({
  ...await load<object>(),
  getCurrentWorkspaceSession: async () => ({
    authSessionId: "session", user: { id: "user", name: "Fixture" },
    workspace: { id: "workspace", defaultLocale: "en-US" }, membership: { role: fixture.role },
  }),
}));
vi.mock("@/lib/imports", async (load) => ({ ...await load<object>(), runCsvImport: fixture.native }));
vi.mock("@/lib/billing/foundation", async (load) => ({
  ...await load<object>(), ensureWorkspaceProcessingAllowed: fixture.ensureProcessing, recordUsageLedgerEntry: fixture.usage,
}));
vi.mock("@/lib/imports/workspace-csv.service", async (load) => ({
  ...await load<object>(),
  workspaceCsvBrowserBinding: async () => ({
    actor: { channel: "browser", workspaceId: "workspace", userId: "user", sessionId: "session" }, scope: fixture.scope,
  }),
}));
vi.mock("@/lib/db", () => ({ db: new Proxy({}, { get() { throw new Error("database_access_refused"); } }) }));

const origin = "https://fixture.invalid";
const submission = {
  type: "meetings" as const, csvText: "Title,Notes\nSynthetic,Notes",
  mapping: { title: "Title", notes: "Notes" }, operationKey: "meeting-csv:00000000-0000-4000-8000-000000000001",
  expectedHash: "a".repeat(64), expectedScope: "b".repeat(64),
};
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("APP_URL", origin);
  vi.stubEnv("HELM_MEETING_CSV_EXECUTION", "dedicated");
  vi.stubEnv("HELM_MEETING_CSV_WEB_IMPORT", "1");
  fixture.role = "ADMIN";
  fixture.sessionKey = "synthetic";
  fixture.headers = new Headers({ origin, "sec-fetch-site": "same-origin" });
});
afterEach(() => {
  delete globalThis.__helmDedicatedMeetingImport;
  vi.unstubAllEnvs();
});

it("dispatches same-origin durable web submissions only through the dedicated binding", async () => {
  registerDedicatedMeetingImport(fixture.forward);
  expect(await runCsvImportAction(submission)).toMatchObject({ ok: false });
  expect(fixture.native).not.toHaveBeenCalled();
  expect(fixture.ensureProcessing).not.toHaveBeenCalled();
  expect(fixture.usage).not.toHaveBeenCalled();
  expect(fixture.forward).toHaveBeenCalledOnce();
  const [request, channel] = fixture.forward.mock.calls[0];
  expect(channel).toBe("web");
  expect(request.url).toBe(origin + "/api/imports/csv/meetings");
  expect(await request.json()).toEqual({
    csvText: submission.csvText, mapping: submission.mapping, operationKey: submission.operationKey,
    expectedHash: submission.expectedHash, expectedScope: submission.expectedScope,
  });
});

it("refuses wrong scope, missing holder, wrong origin, mixed credentials and unauthorized role before dispatch", async () => {
  registerDedicatedMeetingImport(fixture.forward);
  expect(await runCsvImportAction({ ...submission, expectedScope: "c".repeat(64) })).toMatchObject({ ok: false });
  fixture.sessionKey = "";
  expect(await runCsvImportAction(submission)).toMatchObject({ ok: false });
  fixture.sessionKey = "synthetic";
  fixture.headers.set("origin", "https://another.invalid");
  expect(await runCsvImportAction(submission)).toMatchObject({ ok: false });
  fixture.headers.set("origin", origin);
  fixture.headers.set("authorization", "Bearer synthetic");
  expect(await runCsvImportAction(submission)).toMatchObject({ ok: false });
  fixture.headers.delete("authorization");
  fixture.role = "MEMBER";
  expect(await runCsvImportAction(submission)).toMatchObject({ ok: false });
  expect(fixture.forward).not.toHaveBeenCalled();
  expect(fixture.native).not.toHaveBeenCalled();
  expect(fixture.ensureProcessing).not.toHaveBeenCalled();
  expect(fixture.usage).not.toHaveBeenCalled();
});

it("keeps dedicated deployments closed with a missing binding or disabled web switch, preserving native compatibility elsewhere", async () => {
  expect(await runCsvImportAction(submission)).toMatchObject({ ok: false, error: "Import result unavailable. Reload to check this operation." });
  vi.stubEnv("HELM_MEETING_CSV_WEB_IMPORT", "0");
  const legacy = { type: submission.type, csvText: submission.csvText, mapping: submission.mapping };
  expect(await runCsvImportAction(legacy)).toMatchObject({ ok: false });
  expect(fixture.native).not.toHaveBeenCalled();
  expect(fixture.ensureProcessing).not.toHaveBeenCalled();
  expect(fixture.usage).not.toHaveBeenCalled();
  vi.stubEnv("HELM_MEETING_CSV_EXECUTION", undefined);
  expect(await runCsvImportAction(legacy)).toMatchObject({ ok: true });
  expect(fixture.native).toHaveBeenCalledOnce();
});
