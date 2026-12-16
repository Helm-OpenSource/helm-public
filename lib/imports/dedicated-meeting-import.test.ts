import { afterEach, expect, it, vi } from "vitest";
import { registerDedicatedMeetingImport, requiresDedicatedMeetingImport, submitDedicatedMeetingImport } from "./dedicated-meeting-import";

const input = new Request("https://example.test/import", { method: "POST" });

afterEach(() => {
  vi.unstubAllEnvs();
  delete globalThis.__helmDedicatedMeetingImport;
});

it("keeps native deployments compatible and refuses a missing or unknown dedicated binding", async () => {
  vi.stubEnv("HELM_MEETING_CSV_EXECUTION", undefined);
  expect(requiresDedicatedMeetingImport()).toBe(false);
  vi.stubEnv("HELM_MEETING_CSV_EXECUTION", "native");
  expect(requiresDedicatedMeetingImport()).toBe(false);
  for (const mode of ["dedicated", "", "unexpected"]) {
    vi.stubEnv("HELM_MEETING_CSV_EXECUTION", mode);
    expect(requiresDedicatedMeetingImport()).toBe(true);
    expect((await submitDedicatedMeetingImport(input, "web")).status).toBe(503);
  }
});

it("admits only the registered callback in dedicated mode", async () => {
  const installed = vi.fn(async (_request: Request, _channel: "web" | "cli") => new Response(null, { status: 200 }));
  registerDedicatedMeetingImport(installed);
  registerDedicatedMeetingImport(installed);
  expect(() => registerDedicatedMeetingImport(vi.fn())).toThrow("dedicated_meeting_import_already_registered");
  vi.stubEnv("HELM_MEETING_CSV_EXECUTION", "native");
  expect((await submitDedicatedMeetingImport(input, "web")).status).toBe(503);
  expect(installed).not.toHaveBeenCalled();
  vi.stubEnv("HELM_MEETING_CSV_EXECUTION", "dedicated");
  expect((await submitDedicatedMeetingImport(input, "web")).status).toBe(200);
  expect((await submitDedicatedMeetingImport(input, "cli")).status).toBe(200);
  expect(installed.mock.calls).toEqual([[input, "web"], [input, "cli"]]);
});
