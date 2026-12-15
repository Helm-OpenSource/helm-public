import { type Prisma } from "@prisma/client";

export async function lockWorkspaceMeeting(tx: Prisma.TransactionClient, workspaceId: string, meetingId: string) {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM Meeting WHERE id = ${meetingId} AND workspaceId = ${workspaceId} FOR UPDATE
  `;
  return rows.length === 1;
}
