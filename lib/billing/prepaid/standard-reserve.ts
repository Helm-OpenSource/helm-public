import "server-only";
import { Prisma, type PrismaClient } from "@prisma/client";
import { BillingReject, reserve, type ReserveRequest, type ServiceActor } from "../reservations/reservations";

/**
 * reserve owns a callback transaction and its inner function is private. Supply only that runner,
 * bound to the real READ COMMITTED transaction which already holds the payer lock. No connection,
 * second commit or global client fallback. Replace with a direct call if the inner API is exported.
 */
export async function reserveStandard(tx: Prisma.TransactionClient, actor: ServiceActor,
  request: Omit<ReserveRequest, "admission" | "expectedMode">) {
  let called = false;
  const runner = {
    $transaction<T>(work: (client: Prisma.TransactionClient) => Promise<T>, options?: { isolationLevel?: string }) {
      if (called || typeof work !== "function" || options?.isolationLevel !== Prisma.TransactionIsolationLevel.ReadCommitted) {
        throw new Error("unsupported_reservation_transaction");
      }
      called = true;
      return work(tx);
    },
  };
  const result = await reserve(runner as PrismaClient, actor, { ...request, admission: undefined, expectedMode: "enforce" });
  // reserve maps failures *outside* its runner. Throw again before the outer transaction can commit.
  if (!result.ok) throw new BillingReject(result.code);
  if (!called || result.mode !== "enforce" || result.state !== "held") throw new BillingReject("reservation_state_conflict");
  return result;
}
