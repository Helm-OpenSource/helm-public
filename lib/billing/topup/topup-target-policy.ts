import "server-only";
import { lockOwner, walletKey } from "../prepaid/owner-access";
import { registeredOwner } from "../payer/consumer-policy";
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
  if (process.env.HELM_PERSONAL_WALLET_ENABLED !== "true") return "legacy";
  return { key: walletKey(), async readOwnership(tx, { actorUserId, workspaceId, payerAccountId }) {
    const marker = await registeredOwner(tx, workspaceId);
    const account = await tx.payerAccount.findUnique({ where: { id: payerAccountId } });
    if (!account || account.id !== payerAccountId) return null;
    if (marker !== null) {
      if (marker !== actorUserId) return null;
      try { await lockOwner(tx, async () => ({ userId: actorUserId, workspaceId })); }
      catch (error) {
        if (error instanceof Error && error.message === "wallet_forbidden") return null;
        throw error;
      }
    }
    return { workspacePersonal: marker !== null, payerPersonal: account.kind === "consumer" };
  } };
}
