import { Prisma, WorkspaceRole } from "@prisma/client";
import {
  auditedBusinessActionRead,
  businessActionNotFound,
  businessActionUnavailable,
  refuseBusinessActionRole,
  resolveBusinessActionCaller,
} from "@/lib/ai-device/business-action-caller";
import { db } from "@/lib/db";

type ReferencePage = (
  client: Prisma.TransactionClient, workspaceId: string, cursor: string | null, pageSize: number,
) => Promise<{ rows: unknown[]; nextCursor: string | null } | null>;

const pageSize = 50;

export function workspaceMemoryReferences(route: string, read: ReferencePage) {
  return async (request: Request) => {
    if (!request.headers.has("authorization")) return businessActionNotFound();
    try {
      return await db.$transaction(async (client) => {
        const caller = await resolveBusinessActionCaller(request, route, { client });
        if (caller.kind === "browser") return businessActionNotFound();
        if (caller.kind === "refused") return caller.response;
        if (caller.membership.role !== WorkspaceRole.OWNER && caller.membership.role !== WorkspaceRole.ADMIN) {
          return refuseBusinessActionRole(caller, client);
        }
        const params = new URL(request.url).searchParams;
        const cursor = params.get("cursor");
        if (params.size !== (cursor === null ? 0 : 1) || (cursor !== null && !/^[A-Za-z0-9_-]{1,191}$/u.test(cursor))) {
          return Response.json({ error: { code: "invalid_input" } }, { status: 400, headers: { "Cache-Control": "no-store" } });
        }
        return auditedBusinessActionRead(caller, () => read(client, caller.workspace.id, cursor, pageSize), businessActionNotFound, client);
      }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    } catch {
      return businessActionUnavailable();
    }
  };
}
