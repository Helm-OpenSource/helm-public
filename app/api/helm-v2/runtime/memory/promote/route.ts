import { resolveBusinessActionCaller } from "@/lib/ai-device/business-action-caller";
import { getRuntimeReviewDeniedMessage } from "@/lib/auth/capture-runtime-governance";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import { readBoundedRequestBytes } from "@/lib/http/bounded-request-bytes";
import { isEnglishWorkspaceDefaultLocale, resolveApiValidationIssueMessage } from "@/lib/i18n/api-message-locale";
import {
  readBrowserRuntimePromotion,
  readTerminalRuntimePromotion,
  runBrowserRuntimePromotion,
  runTerminalRuntimePromotion,
  runtimePromotionInput,
  runtimePromotionResultInput,
} from "@/lib/helm-v2/meeting-memory-promotion-operation";

const headers = { "Cache-Control": "no-store" };
const invalid = () => Response.json({ error: { code: "invalid_input" } }, { status: 400, headers });

async function readPayload(request: Request) {
  const body = await readBoundedRequestBytes(request.body, { maxBytes: 1024, timeoutMs: 3000 });
  if (body.ok) {
    try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.bytes)) as unknown; }
    catch { return null; }
  }
  return null;
}

async function promoteFromBrowser(request: Request) {
  const site = request.headers.get("sec-fetch-site");
  if ((site && site !== "same-origin") || request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return invalid();

  const session = await getCurrentWorkspaceSession();
  const { workspace } = session;
  const payload = runtimePromotionInput.safeParse(await readPayload(request));
  if (!payload.success) return Response.json({ success: false,
    message: resolveApiValidationIssueMessage(workspace.defaultLocale, payload.error.issues[0]?.message) }, { status: 400, headers });
  const response = await runBrowserRuntimePromotion(payload.data, session);
  if (!payload.data.operationKey && response.status === 403) return Response.json({ success: false,
    message: getRuntimeReviewDeniedMessage(isEnglishWorkspaceDefaultLocale(workspace.defaultLocale)) }, { status: 403, headers });
  if (!payload.data.operationKey && response.ok) {
    const result = await response.json() as { success: true; data: { pending: number; metricsState: string } };
    if (result.data.pending || result.data.metricsState === "PENDING") return Response.json(
      { success: false, message: "Memory promotion is incomplete.", data: result.data },
      { status: 503, headers });
    return Response.json(result, { headers });
  }
  return response;
}

export async function POST(request: Request) {
  if (request.headers.has("authorization")) {
    const payload = runtimePromotionInput.safeParse(await readPayload(request));
    if (!payload.success || !payload.data.operationKey) return invalid();
    return runTerminalRuntimePromotion({ meetingId: payload.data.meetingId, operationKey: payload.data.operationKey },
      client => resolveBusinessActionCaller(request, "helm-v2/runtime/memory/promote:POST", { client }));
  }

  return promoteFromBrowser(request);
}

export async function GET(request: Request) {
  const query = new URL(request.url).searchParams;
  const input = runtimePromotionResultInput.safeParse({ meetingId: query.get("meetingId"), operationKey: query.get("operationKey"), cursor: query.get("cursor") });
  if (!input.success || [...query.keys()].some(key => !["meetingId", "operationKey", "cursor"].includes(key) || query.getAll(key).length !== 1)) return invalid();
  if (request.headers.has("authorization")) {
    return readTerminalRuntimePromotion(input.data, input.data.cursor,
      client => resolveBusinessActionCaller(request, "helm-v2/runtime/memory/promote:GET", { client }));
  }
  return readBrowserRuntimePromotion(input.data, input.data.cursor);
}
