import "server-only";

export type DedicatedMeetingImport = (request: Request, channel: "web" | "cli") => Promise<Response>;

declare global {
  var __helmDedicatedMeetingImport: DedicatedMeetingImport | undefined;
}

export function registerDedicatedMeetingImport(handler: DedicatedMeetingImport) {
  if (globalThis.__helmDedicatedMeetingImport && globalThis.__helmDedicatedMeetingImport !== handler) {
    throw new Error("dedicated_meeting_import_already_registered");
  }
  globalThis.__helmDedicatedMeetingImport = handler;
}

export function requiresDedicatedMeetingImport() {
  return process.env.HELM_MEETING_CSV_EXECUTION !== undefined &&
    process.env.HELM_MEETING_CSV_EXECUTION !== "native";
}

export function submitDedicatedMeetingImport(request: Request, channel: "web" | "cli") {
  if (process.env.HELM_MEETING_CSV_EXECUTION !== "dedicated" || !globalThis.__helmDedicatedMeetingImport) {
    return Promise.resolve(new Response(null, { status: 503 }));
  }
  return globalThis.__helmDedicatedMeetingImport(request, channel);
}
