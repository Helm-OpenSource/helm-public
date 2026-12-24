import "server-only";
import type { BillingReservationState, Prisma } from "@prisma/client";
import { z } from "zod";
import { MAX_FEN } from "../funds/money";
import type { BillingRejectCode } from "../reservations/reservations";

export const PREPAID_ADMISSION_VERSION = "billing-prepaid-admission/v1";
const reference = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,190}$/);
const key = z.string().regex(/^[A-Za-z0-9:_-]{8,128}$/);
const quantity = z.string().refine(value => /^[1-9][0-9]{0,15}$/.test(value) && BigInt(value) <= MAX_FEN);
const meter = { billingEventRef: reference, meterUnit: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/), quantityLimit: quantity };
export const order = z.strictObject({ operationRef: reference, idempotencyKey: key, ...meter });
const resolution = order.extend({ reservationId: reference, actionKey: key, evidenceRef: reference });
export const settlement = resolution.extend({ quantityUsed: quantity });
export const release = resolution.extend({ reasonCode: z.enum(["not_executed", "failed", "partial_unusable"]) });
export const uncertain = resolution;

export type PrepaidOrder = z.infer<typeof order>;
export type PrepaidSettlement = z.infer<typeof settlement>;
export type PrepaidRelease = z.infer<typeof release>;
export type PrepaidUnknown = z.infer<typeof uncertain>;
export type PrepaidCommand =
  | { action: "admit"; request: PrepaidOrder }
  | { action: "lookup"; request: PrepaidOrder }
  | { action: "settle"; request: PrepaidSettlement }
  | { action: "release"; request: PrepaidRelease }
  | { action: "mark_unknown"; request: PrepaidUnknown };

export const subject = z.strictObject({
  policy: z.literal("personal_prepaid"), userId: reference, workspaceId: reference, payerAccountId: reference,
});
export const bound = z.strictObject({
  ...meter, productCode: z.string().regex(/^[a-z][a-z0-9_.-]{0,63}$/),
  // A funding window alone is not an enforceable cap on the underlying work.
  quantityScope: z.literal("bounded_operation"),
  triggerKind: z.literal("user_initiated"), coverage: z.enum(["fixed", "up_to"]),
  priceThrough: z.date(), unreservedUsage: z.literal("none"),
});
export type PrepaidSubject = z.infer<typeof subject>;
export type PrepaidBound = z.infer<typeof bound>;

/** Server dependencies, never deserialized from a request. Null means the host cannot prove the facts. */
export interface PrepaidAuthority {
  /** Verify the authenticated principal, personal policy, pinned payer and permission for this action/evidence. */
  authorize(tx: Prisma.TransactionClient, command: PrepaidCommand): Promise<PrepaidSubject | null>;
  /** Under the payer lock, verify the independently enforceable upper bound and last pricing instant.
   * Return null for a funding window on otherwise unbounded work, or a scheduled execution.
   * Only use up_to when the executor can enforce a smaller quantity. Unrepresented usage blocks admission. */
  verifyBound(tx: Prisma.TransactionClient, who: PrepaidSubject, request: PrepaidOrder): Promise<PrepaidBound | null>;
}

export type FundingReceipt = PrepaidOrder & {
  version: typeof PREPAID_ADMISSION_VERSION;
  scope: "single_reservation"; authorizesExecution: false;
  workspaceId: string; reservationId: string; coveredQuantity: string; capFen: string;
  grantId: string; grantVersion: number; priceVersionId: string; priceContentHash: string; reservedAt: string; priceThrough: string;
};
export type PrepaidRefusal = BillingRejectCode | "prepaid_forbidden" | "bound_unverified" | "price_unverified" | "credit_not_allowed";
export type PrepaidResult =
  | { status: "admitted"; receipt: FundingReceipt }
  | { status: "recorded"; reservationId: string; state: BillingReservationState; coveredQuantity: string;
      capFen: string; charge: { chargeId: string; quantityUsed: string; chargeFen: string } | null }
  | { status: "rejected"; code: PrepaidRefusal }
  | { status: "unknown"; code: "not_confirmed" | "core_unavailable" };
