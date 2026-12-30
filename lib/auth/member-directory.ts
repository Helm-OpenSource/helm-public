import { Prisma, type WorkspaceRole, type MembershipStatus } from "@prisma/client";
import { canManageWorkspaceMembers } from "./settings-governance";

export type DirectoryActor = { workspaceId: string; userId: string };
type Target = { memberRef: string; role: WorkspaceRole; status: MembershipStatus;
  name: string; phone: string | null; email: string; groupTag: string | null;
  title: string | null; rolePresetKey: string | null };

// Deterministic, workspace-bound lookup. A reference conveys no authority.
// Callers must recheck their own channel and workspace in the same transaction.
export const directoryRefSql = Prisma.sql`CONCAT('mem:', SHA2(CONCAT('team:v1:', HEX(m.workspaceId), ':', HEX(m.id)),256))`;

export function directoryProjection(row: Target) {
  const initial = row.name.trim().match(/^[\p{L}]/u)?.[0] ?? "";
  return {
    memberRef: row.memberRef, status: row.status, role: row.role,
    nameHint: initial + "***", phoneHint: row.phone?.match(/[0-9]{2}$/)?.[0] ?? null,
    hasEmail: Boolean(row.email) && !row.email.endsWith("@placeholder.helm.local"), hasTitle: Boolean(row.title),
    hasGroup: Boolean(row.groupTag), hasRolePreset: Boolean(row.rolePresetKey),
  };
}

export async function readMemberDirectory(tx: Prisma.TransactionClient, actor: DirectoryActor,
  input: { memberRef?: string; cursor?: string }) {
  const { workspaceId, userId } = actor;
  const managers = await tx.$queryRaw<{ role: WorkspaceRole }[]>`
    SELECT role FROM Membership WHERE workspaceId=${workspaceId} AND userId=${userId}
    AND status='ACTIVE' AND accessScope IS NULL FOR SHARE`;
  if (managers.length !== 1 || !canManageWorkspaceMembers(managers[0].role)) return null;

  if (input.memberRef !== undefined && input.cursor !== undefined) return { missing:true };
  for (const selector of [input.memberRef,input.cursor]) {
    if (selector !== undefined && (typeof selector !== "string" || !/^mem:[a-f0-9]{64}$/.test(selector))) return { missing:true };
  }
  const scope = Prisma.sql`m.workspaceId=${workspaceId} AND m.accessScope IS NULL AND NOT EXISTS (SELECT 1 FROM AccountHold h WHERE h.userId=m.userId AND h.deleted=1)`;
  let filter = Prisma.empty;
  if (input.memberRef) filter = Prisma.sql`AND ${directoryRefSql}=${input.memberRef}`;
  if (input.cursor) {
    const position = await tx.$queryRaw<{status: MembershipStatus}[]>`
      SELECT m.status FROM Membership m WHERE ${scope} AND ${directoryRefSql}=${input.cursor}`;
    if (position.length !== 1) return { missing: true };
    filter = Prisma.sql`AND ((m.status='INACTIVE'), ${directoryRefSql}) >
      (${position[0].status === "INACTIVE" ? 1 : 0}, ${input.cursor})`;
  }
  const rows = await tx.$queryRaw<Target[]>`
    SELECT ${directoryRefSql} AS memberRef, m.role, m.status, m.groupTag, m.title, m.rolePresetKey,
      u.name, u.phone, u.email FROM Membership m JOIN User u ON u.id=m.userId
    WHERE ${scope} ${filter}
    ORDER BY (m.status='INACTIVE'), memberRef LIMIT 31`;
  if (input.memberRef) return rows.length === 1 ? { member: directoryProjection(rows[0]) } : { missing: true };
  const members = rows.slice(0, 30).map(directoryProjection);
  return { members, nextCursor: rows.length > 30 ? members[29].memberRef : null };
}
