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

/**
 * One operator terminal read of workspace memory. The caller, its standing and
 * its role (OWNER or ADMIN) are read again inside the read's transaction, and
 * the query string is checked only after that. A null read answers the closed
 * set's bodiless 404; data leaves only after its audit row is written.
 */
export async function readWorkspaceMemoryForTerminal<Input>(
  request: Request, route: string,
  parse: (params: URLSearchParams) => Input | null,
  read: (client: Prisma.TransactionClient, workspaceId: string, input: Input) => Promise<unknown>,
): Promise<Response> {
  try {
    return await db.$transaction(async (client) => {
      const caller = await resolveBusinessActionCaller(request, route, { client });
      if (caller.kind === "browser") return businessActionNotFound();
      if (caller.kind === "refused") return caller.response;
      if (caller.membership.role !== WorkspaceRole.OWNER && caller.membership.role !== WorkspaceRole.ADMIN) {
        return refuseBusinessActionRole(caller, client);
      }
      const input = parse(new URL(request.url).searchParams);
      if (input === null) {
        return Response.json({ error: { code: "invalid_input" } }, { status: 400, headers: { "Cache-Control": "no-store" } });
      }
      return auditedBusinessActionRead(caller, () => read(client, caller.workspace.id, input), businessActionNotFound, client);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  } catch {
    return businessActionUnavailable();
  }
}

export function workspaceMemoryReferences(route: string, read: ReferencePage) {
  return async (request: Request) => {
    if (!request.headers.has("authorization")) return businessActionNotFound();
    return readWorkspaceMemoryForTerminal(request, route, (params) => {
      const cursor = params.get("cursor");
      if (params.size !== (cursor === null ? 0 : 1) || (cursor !== null && !/^[A-Za-z0-9_-]{1,191}$/u.test(cursor))) return null;
      return { cursor };
    }, (client, workspaceId, { cursor }) => read(client, workspaceId, cursor, pageSize));
  };
}
