import "server-only";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { MAX_FEN } from "../funds/money";
import { order, subject } from "./contract";
import { windowOrder } from "./window-transaction";
import { riskPolicy } from "./window-risk";

const ref = order.shape.operationRef;
const count = z.string().refine(v => /^(0|[1-9][0-9]{0,15})$/.test(v) && BigInt(v) <= MAX_FEN);
export const root = z.strictObject({ original: windowOrder, holdRef: ref });
export type WindowRoot = z.infer<typeof root>;
export const resolution = z.strictObject({
  original: windowOrder, holdRef: ref, actionKey: ref, evidenceRef: ref,
  outcome: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("start") }),
    z.strictObject({ kind: z.literal("release"), reason: z.enum(["not_executed", "not_connected", "failed"]) }),
    z.strictObject({ kind: z.literal("pending") }),
    ...(["estimate", "settle"] as const).map(kind => z.strictObject({
      kind: z.literal(kind), startedAt: z.date(), pricedAt: z.date(),
      quantityUsed: count, totalMillis: count.optional(),
    })),
  ]),
});
export type WindowResolution = z.infer<typeof resolution>;
export const authenticated = z.strictObject({ subject, actorUserId: ref, access: z.enum(["owner", "finance"]) });
export const evidence = z.strictObject({
  subject, command: resolution, final: z.boolean(), confirmedShortfall: z.boolean(),
  // Explicitly identify the latest snapshot being replaced, not an additional fragment.
  previousKey: ref, actionLimitFen: z.bigint().positive().max(MAX_FEN),
  risk: riskPolicy.optional(), dailyCapFen: z.bigint().min(BigInt(0)).max(MAX_FEN).optional(),
  meter: z.enum(["minute", "count"]), grantVersion: z.number().int().positive(),
});
export type ResolutionAction = "confirm" | "start" | "observe" | "settle" | "release" | "lookup";
export interface ResolutionAuthority {
  /** Authenticate from server context. A finance reader must also hold a live finance grant. */
  identify(tx: Prisma.TransactionClient, action: ResolutionAction, command: WindowResolution | WindowRoot):
    Promise<z.infer<typeof authenticated> | null>;
  /** Reconstruct under lock from independent activation, first-use, usage and finality records.
   * The host must fence execution and late results. Never sign a client echo. */
  verify(tx: Prisma.TransactionClient, command: WindowResolution, previousKey: string):
    Promise<z.infer<typeof evidence> | null>;
}
