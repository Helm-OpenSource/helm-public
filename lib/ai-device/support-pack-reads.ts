import "server-only";

import { ActorType } from "@prisma/client";
import { ORGANIZATION_SUPPORT_PACK_EXPORTED } from "@/lib/auth/org-admin-governance";
import { canExportWorkspaceAdminSupportPack, canReadWorkspaceAdminAudit } from "@/lib/auth/settings-governance";
import { db } from "@/lib/db";
import { businessActionNotFound, refuseBusinessActionRole, type BusinessActionRouteCaller } from "./business-action-caller";

export async function authorizeSupportPackReader(caller: BusinessActionRouteCaller) {
  if (caller.kind === "refused") return caller.response;
  if (caller.kind === "browser") return businessActionNotFound();
  const role = caller.membership.role;
  if (!canReadWorkspaceAdminAudit(role) || !canExportWorkspaceAdminSupportPack(role)) {
    return refuseBusinessActionRole(caller);
  }
  return caller;
}

export async function findSupportPackReceipt(workspaceId: string, userId: string, id: string) {
  const scope = {
    id,
    workspaceId,
    userId,
    actorType: ActorType.USER,
    actionType: ORGANIZATION_SUPPORT_PACK_EXPORTED,
    targetType: "Workspace",
    targetId: workspaceId,
  } as const;
  const row = await db.auditLog.findUnique({
    where: scope,
    select: {
      id: true,
      workspaceId: true,
      userId: true,
      actorType: true,
      actionType: true,
      targetType: true,
      targetId: true,
      createdAt: true,
    },
  });
  // MySQL's default collation can equate distinct IDs and action/target strings.
  if (!row || Object.entries(scope).some(([field, value]) => row[field as keyof typeof scope] !== value)) {
    return null;
  }
  return { receiptRef: row.id, registered: true as const, registeredAt: row.createdAt.toISOString() };
}
