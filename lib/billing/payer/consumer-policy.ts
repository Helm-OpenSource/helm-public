import "server-only";
import { consumeOwnerPermit, walletKey } from "../prepaid/owner-access";
import type { Prisma } from "@prisma/client";

/** Trusted host only. Lock the workspace and read its authoritative owner marker.
 * null means a verified organization. Missing evidence must throw, never return null. */
export interface ConsumerPolicy {
  /** Optional, independently disabled even for a configured host. Confirm the exact locked balance and debit. */
  supplement?(tx: Prisma.TransactionClient, evidence: Readonly<{ payerAccountId: string; operationRef: string;
    holdRef: string; evidenceRef: string; extraFen: bigint; availableFen: bigint; at: Date;
    refusalAvailableFen: bigint; refusedAt: Date }>): Promise<string | null>;
  owner(tx: Prisma.TransactionClient, workspaceId: string): Promise<string | null>;
  /** Authenticate the current principal and independently check the exact command and evidence. */
  authorize(tx: Prisma.TransactionClient, action: "open" | "bind" | "grant" | "change" | "revoke",
    command: Readonly<object>): Promise<boolean>;
}

// Use the registered owner, never infer ownership from a role or display name.
export async function registeredOwner(tx: Prisma.TransactionClient, workspaceId: string) {
  const [workspace] = await tx.$queryRaw<Array<{ id: string; personalOwnerUserId: string | null; status: string }>>`
    SELECT id, personalOwnerUserId, status FROM Workspace WHERE id=${workspaceId} FOR SHARE`;
  if (workspace?.id !== workspaceId || workspace.status !== "ACTIVE" || workspace.personalOwnerUserId === "") {
    throw new Error("payer_binding_forbidden");
  }
  return workspace.personalOwnerUserId;
}

export function consumerPolicy(): ConsumerPolicy | null {
  return walletKey() ? { owner: registeredOwner, authorize: consumeOwnerPermit } : null;
}
