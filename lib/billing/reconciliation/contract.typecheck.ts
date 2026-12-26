// Compiled by the public typecheck, which excludes *.test.ts. Check the type visible to consumers in both directions.
import type { BillingOwnershipResolver, readBillingReconciliation } from "./index";

type Row = Extract<Awaited<ReturnType<typeof readBillingReconciliation>>, { ok: true }>["rows"][number];
type Equal<A, B> = [A, B] extends [B, A] ? true : false;
type Assert<T extends true> = T;

export type EvidenceStatusContract = Assert<Equal<Row["evidenceStatus"], "none" | "posted" | "mismatch">>;
export type OwnershipStatusContract = Assert<Equal<Row["ownershipStatus"], "match" | "mismatch" | "insufficient" | undefined>>;
export type OwnershipLookupContract = Assert<Equal<keyof Parameters<BillingOwnershipResolver>[0],
  "workspaceId" | "operationRef" | "reservationId" | "reservedAt" | "dayKey">>;
type EvidenceKeys = keyof Row | keyof NonNullable<Row["charge"]> | keyof Row["funds"][number] | keyof Row["funds"][number]["entries"][number];
export type WithheldEvidenceFields = Assert<Equal<Extract<EvidenceKeys,
  "payerAccountId" | "grantId" | "payerBindingId" | "resolutionKey" | "resolutionEvidenceRef" |
  "idempotencyKey" | "evidenceRef" | "operationKey" | "walletBeforeFen" | "walletAfterFen" |
  "creditUsedBeforeFen" | "creditUsedAfterFen" | "overdraftDrawFen">, never>>;
export type FundsKindContract = Assert<Equal<Row["funds"][number]["kind"], "charge" | "credit_draw" | "overdraft_draw">>;
