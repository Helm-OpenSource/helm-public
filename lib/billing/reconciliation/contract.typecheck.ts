// Compiled by the public typecheck, which excludes *.test.ts. Check the type visible to consumers in both directions.
import type { readBillingReconciliation } from "./index";

type Row = Extract<Awaited<ReturnType<typeof readBillingReconciliation>>, { ok: true }>["rows"][number];
type Equal<A, B> = [A, B] extends [B, A] ? true : false;
type Assert<T extends true> = T;

export type EvidenceStatusContract = Assert<Equal<Row["evidenceStatus"], "none" | "posted" | "mismatch">>;
export type FundsKindContract = Assert<Equal<Row["funds"][number]["kind"], "charge" | "credit_draw" | "overdraft_draw">>;
