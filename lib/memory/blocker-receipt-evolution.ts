import "server-only";

import { ActorType, BlockerStatus, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { refreshEvolutionState } from "@/lib/evolution/pattern-detection.service";

/** Invoked by the separately credentialed evolution process; the HTTP route does not import it. */
export async function refreshBlockerReceiptEvolution(receiptId: string) {
  return refreshMemoryReceiptEvolution("blocker", receiptId);
}

export async function refreshMemoryReceiptEvolution(kind: "blocker" | "commitment", receiptId: string) {
  const where = { id: receiptId };
  const select = { id: true, workspaceId: true, actorUserId: true, status: true, evolutionRefreshedAt: true } as const;
  const target = kind === "blocker" ? await db.blockerStatusWriteReceipt.findUnique({ where, select })
    : await db.commitmentStatusWriteReceipt.findUnique({ where, select });
  if (!target) return "not_found";
  if (target.evolutionRefreshedAt) return "complete";
  const table = kind === "blocker" ? Prisma.sql`BlockerStatusWriteReceipt` : Prisma.sql`CommitmentStatusWriteReceipt`;
  const claimed = await db.$executeRaw`
    UPDATE ${table} SET evolutionStartedAt = UTC_TIMESTAMP(3)
    WHERE id = ${target.id} AND evolutionStartedAt IS NULL AND evolutionRefreshedAt IS NULL
  `;
  if (claimed !== 1) return "pending_verification";
  try {
    await refreshEvolutionState({ workspaceId: target.workspaceId, actorId: target.actorUserId,
      actorType: ActorType.USER, sourcePage: "/memory",
      trigger: kind === "commitment" ? "commitment_status_updated"
        : target.status === BlockerStatus.RESOLVED ? "blocker_resolved" : "blocker_status_updated",
      strictCompletion: true });
    const completed = await db.$executeRaw`UPDATE ${table} SET evolutionRefreshedAt = UTC_TIMESTAMP(3)
      WHERE id = ${target.id} AND evolutionStartedAt IS NOT NULL AND evolutionRefreshedAt IS NULL`;
    if (completed === 1) return "complete";
    const completion = { where: { id: target.id }, select: { evolutionRefreshedAt: true } } as const;
    const persisted = kind === "blocker" ? await db.blockerStatusWriteReceipt.findUnique(completion)
      : await db.commitmentStatusWriteReceipt.findUnique(completion);
    return persisted?.evolutionRefreshedAt ? "complete" : "pending_verification";
  } catch {
    return "pending_verification";
  }
}
