import {
  auditedBusinessActionRead,
  refuseBusinessActionRole,
  resolveBusinessActionCaller,
} from "@/lib/ai-device/business-action-caller";
import { canManageWorkspaceRuntime } from "@/lib/auth/capture-runtime-governance";
import { readBoundedRequestBytes } from "@/lib/http/bounded-request-bytes";
import {
  generateProblemSpaceBrief,
  problemSpaceBriefGenerationInput,
  problemSpaceBriefOperationKey,
  readProblemSpaceBriefGenerationResult,
  transactProblemSpaceBriefGeneration,
} from "@/lib/helm-v2/problem-space-brief-generation";

const headers = { "Cache-Control": "no-store" };
const unavailable = () => Response.json({ error: { code: "temporarily_unavailable" } }, { status: 503, headers });
function refuse(code: string, status: number) {
  return Response.json({ error: { code } }, { status, headers });
}

async function readInput(request: Request) {
  const body = await readBoundedRequestBytes(request.body, { maxBytes: 1024, timeoutMs: 3000 });
  if (!body.ok) return null;
  try {
    const input = problemSpaceBriefGenerationInput.safeParse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.bytes)));
    return input.success ? input.data : null;
  } catch { return null; }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const input = await readInput(request);
  const { id } = await params;
  try {
    return await transactProblemSpaceBriefGeneration(async (client) => {
      const caller = await resolveBusinessActionCaller(request, "helm-v2/runtime/problem-spaces/[id]/brief/generate:POST", { client });
      if (caller.kind === "refused") return caller.response;
      if (caller.kind === "browser") return new Response(null, { status: 404, headers });
      if (!canManageWorkspaceRuntime(caller.membership.role)) return refuseBusinessActionRole(caller, client);
      if (!input) return refuse("invalid_input", 400);
      const result = await generateProblemSpaceBrief(client,
        { workspaceId: caller.workspace.id, userId: caller.user.id, connectionId: caller.connectionId }, id, input);
      if (result.state === "committed") return Response.json({ success: true, data: result.data }, { headers });
      return refuse(result.state, result.state === "problem_space_not_found" ? 404 : 409);
    });
  } catch {
    return unavailable();
  }
}

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const operation = problemSpaceBriefOperationKey.safeParse(new URL(request.url).searchParams.get("operationKey"));
  const { id } = await params;
  try {
    return await transactProblemSpaceBriefGeneration(async (client) => {
      const caller = await resolveBusinessActionCaller(request, "helm-v2/runtime/problem-spaces/[id]/brief/generate:GET", { client });
      if (caller.kind === "refused") return caller.response;
      if (caller.kind === "browser") return new Response(null, { status: 404, headers });
      if (!canManageWorkspaceRuntime(caller.membership.role)) return refuseBusinessActionRole(caller, client);
      if (!operation.success) return refuse("invalid_input", 400);
      return auditedBusinessActionRead(caller, () => readProblemSpaceBriefGenerationResult(client,
        { workspaceId: caller.workspace.id, userId: caller.user.id, connectionId: caller.connectionId }, id, operation.data),
      () => refuse("operation_not_found", 404), client);
    });
  } catch {
    return unavailable();
  }
}
