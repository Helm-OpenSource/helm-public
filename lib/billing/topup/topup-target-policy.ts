import "server-only";
import type { Prisma } from "@prisma/client";

/** Deployment-wide. A missing marker or signing key in a controlled deployment must never select legacy mode. */
export type TopupTargetPolicy = "legacy" | {
  key: Buffer | null;
  /** Check ownership in this transaction. Resolve the two markers independently, returning null if unknown. */
  readOwnership(tx: Prisma.TransactionClient, subject: {
    actorUserId: string; workspaceId: string; payerAccountId: string;
  }): Promise<{ workspacePersonal: boolean; payerPersonal: boolean } | null>;
};

export function topupTargetPolicy(): TopupTargetPolicy {
  // No live issuer until the authoritative identity lookup and every link producer are ready together.
  // Only the isolated tests supply a key and synthetic identity lookup.
  return "legacy";
}
