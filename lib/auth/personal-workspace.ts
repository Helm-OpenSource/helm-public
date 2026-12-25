import "server-only";
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { writeAuditLog } from "@/lib/audit";

// Called only by the authenticated host. It verifies the current declaration
// and writes its immutable registration + seat in the same transaction.
// No password, trial credit, active-session switch or enterprise grant here.
type Binding = { workspaceId: string; userId: string; membershipId: string };
export async function provisionPersonalWorkspace(
  tx: Prisma.TransactionClient,
  actorUserId: string,
  host: {
    verifyDeclaration: (tx: Prisma.TransactionClient, userId: string) => Promise<string | null>;
    bind: (tx: Prisma.TransactionClient, scope: Binding, created: boolean) => Promise<boolean>;
  },
): Promise<Binding> {
  const denied = () => new Error("Personal workspace unavailable");
  if ("$transaction" in tx || !actorUserId) throw denied();
  // Lock before lookup. Use current reads even when the host already started
  // a repeatable-read snapshot. The unique index also covers other writers.
  const users = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM User
    WHERE id=${actorUserId} AND phone IS NOT NULL AND phone<>'' AND phoneVerifiedAt IS NOT NULL FOR UPDATE`;
  if (users.length !== 1 || users[0].id !== actorUserId) throw denied();
  const evidenceRef = await host.verifyDeclaration(tx, actorUserId);
  if (!evidenceRef || !/^[\w.:-]{1,128}$/.test(evidenceRef)) throw denied();
  const rows = await tx.$queryRaw<{ id: string; status: string; personalOwnerUserId: string }[]>`
    SELECT id,status,personalOwnerUserId FROM Workspace WHERE personalOwnerUserId=${actorUserId} FOR UPDATE`;
  const created = rows.length === 0;
  const workspace = rows[0] ?? await tx.workspace.create({
    data: { name: "个人工作区", slug: "personal-" + randomUUID(), personalOwnerUserId: actorUserId,
      llmEnabled: false, pilotMode: false },
  });
  if (workspace.status !== "ACTIVE" || workspace.personalOwnerUserId !== actorUserId) throw denied();
  if (created) await tx.membership.create({ data: { workspaceId: workspace.id, userId: actorUserId, role: "OWNER" } });
  const members = await tx.$queryRaw<{ id: string; userId: string; role: string; status: string; accessScope: string | null }[]>`
    SELECT id,userId,role,status,accessScope FROM Membership WHERE workspaceId=${workspace.id} FOR UPDATE`;
  const member = members[0];
  if (members.length !== 1 || member.userId !== actorUserId || member.role !== "OWNER" ||
      member.status !== "ACTIVE" || member.accessScope !== null) throw denied();
  const scope = Object.freeze({ workspaceId: workspace.id, userId: actorUserId, membershipId: member.id });
  if (await host.bind(tx, scope, created) !== true) throw denied();
  if (created) await writeAuditLog({ workspaceId: workspace.id, userId: actorUserId, actor: "owner",
    actorType: "USER", actionType: "PERSONAL_WORKSPACE_CREATED", targetType: "Workspace",
    targetId: workspace.id, summary: "Created a personal workspace", payload: { evidenceRef } }, { client: tx });
  return scope;
}
