import { auditedBusinessActionRead, businessActionNotFound, resolveBusinessActionCaller } from "@/lib/ai-device/business-action-caller";
import { BUSINESS_ACTION_RESOURCE, readBusinessActionConfig } from "@/lib/ai-device/business-action-contract";
import { aiDeviceNow } from "@/lib/ai-device/device-clock";
import { db } from "@/lib/db";
import { OPERATOR_CLI_CLIENT_TYPE } from "@/lib/member-mcp/client-types";
import { businessActionApprovalState } from "@/lib/member-mcp/connection-service";

const limit = 50;

function failure(status: number, code: string) {
  return Response.json({ error: { code } }, { status, headers: { "Cache-Control": "no-store" } });
}

export async function GET(request: Request) {
  if (!request.headers.has("authorization") || !readBusinessActionConfig()) return businessActionNotFound();
  try {
    return await db.$transaction(async (tx) => {
      const caller = await resolveBusinessActionCaller(request, "settings/member-agent-connections/mine:GET", { client: tx });
      if (caller.kind === "browser") return businessActionNotFound();
      if (caller.kind === "refused") return caller.response;
      if (new URL(request.url).searchParams.size > 0) return failure(400, "invalid_input");

      return auditedBusinessActionRead(caller, async () => {
        const now = await aiDeviceNow(tx);
        const rows = await tx.memberAgentConnection.findMany({
          where: {
            workspaceId: caller.workspace.id, userId: caller.user.id, membershipId: caller.membership.id,
            clientType: OPERATOR_CLI_CLIENT_TYPE, resourceType: BUSINESS_ACTION_RESOURCE,
          },
          select: { id: true, status: true, requestedAt: true, decidedAt: true, claimDeadlineAt: true },
          orderBy: [{ requestedAt: "desc" }, { id: "desc" }],
          take: limit + 1,
        });
        return {
          rows: rows.slice(0, limit).map((row) => {
            const approvalState = businessActionApprovalState(row, now);
            if (approvalState === null) throw new Error("Unknown business action approval state");
            return {
              connectionRef: row.id, approvalState, requestedAt: row.requestedAt.toISOString(),
              decidedAt: row.decidedAt?.toISOString() ?? null,
              claimDeadlineAt: row.claimDeadlineAt?.toISOString() ?? null,
            };
          }),
          hasMore: rows.length > limit,
        };
      }, undefined, tx);
    }, { isolationLevel: "RepeatableRead" });
  } catch {
    return failure(503, "temporarily_unavailable");
  }
}
