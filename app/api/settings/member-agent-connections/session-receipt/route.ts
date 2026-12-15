import {
  auditedBusinessActionRead, businessActionNotFound, resolveBusinessActionCaller,
} from "@/lib/ai-device/business-action-caller";
import { readBusinessActionConfig } from "@/lib/ai-device/business-action-contract";
import { db } from "@/lib/db";
import { readOwnBusinessSessionReceipt } from "@/lib/member-mcp/connection-service";

function failure(status: number, code: string) {
  return Response.json({ error: { code } }, { status, headers: { "Cache-Control": "no-store" } });
}

export async function GET(request: Request) {
  if (!request.headers.has("authorization") || !readBusinessActionConfig()) return businessActionNotFound();
  try {
    return await db.$transaction(async (tx) => {
      const caller = await resolveBusinessActionCaller(request, "settings/member-agent-connections/session-receipt:GET", { client: tx });
      if (caller.kind === "browser") return businessActionNotFound();
      if (caller.kind === "refused") return caller.response;
      const query = new URL(request.url).searchParams;
      const receiptRef = query.get("receiptRef");
      if (query.size !== 1 || receiptRef === null || !/^c[a-z0-9]{20,32}$/u.test(receiptRef)) return failure(400, "invalid_input");

      return auditedBusinessActionRead(caller, () => readOwnBusinessSessionReceipt(tx, caller.workspace.id, caller.user.id, receiptRef),
        businessActionNotFound, tx);
    }, { isolationLevel: "RepeatableRead" });
  } catch {
    return failure(503, "temporarily_unavailable");
  }
}
