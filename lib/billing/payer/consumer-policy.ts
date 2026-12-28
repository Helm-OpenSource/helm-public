import "server-only";
import type { Prisma } from "@prisma/client";

/** Trusted host only. Lock the workspace and read its authoritative owner marker.
 * null means a verified organization. Missing evidence must throw, never return null. */
export interface ConsumerPolicy {
  owner(tx: Prisma.TransactionClient, workspaceId: string): Promise<string | null>;
  /** Authenticate the current principal and independently check the exact command and evidence. */
  authorize(tx: Prisma.TransactionClient, action: "open" | "bind" | "grant" | "change" | "revoke",
    command: Readonly<object>): Promise<boolean>;
}

// No environment switch. Keep disconnected until identity, multi-hold resolution and recovery ship together.
export function consumerPolicy(): ConsumerPolicy | null { return null; }
