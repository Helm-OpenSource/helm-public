import "server-only";
import { createHash } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { z } from "zod";
import { findPlatformFinanceActorInTransaction } from "../bank-receipts/bank-receipts";
import { billingPeriodKeys, chargeFenForQuantity } from "../grants/price-grants";
import { parsePlatformBatchArgs } from "../platform/platform-batch";
import { type Action, digest, processRenewal, ref, refusalCode, refuse, renewalList } from "./renewal";

export const RENEWAL_COMMANDS = ["renewal-draft", "renewal-review", "renewal-check", "reservation-check"];
const lookup = z.strictObject({ command: z.literal("reservation-check"), "actor-user-id": ref,
  "workspace-id": ref, "payer-account-id": ref, "operation-ref": ref, "reservation-id": ref.optional() });

/** Inspect the original hold, including an unknown outcome without an acknowledged reservation id.
 * No lookup by current binding, no fallback price, no resolution. This is not a funds reconciliation. */
async function checkReservation(client: PrismaClient, args: z.infer<typeof lookup>) {
  return client.$transaction(async tx => {
    if (!await findPlatformFinanceActorInTransaction(tx, args["actor-user-id"], ["maker", "checker"])) {
      refuse("platform_operation_forbidden");
    }
    const workspaceId = args["workspace-id"], payerAccountId = args["payer-account-id"], operationRef = args["operation-ref"];
    const hold = await tx.billingReservation.findUnique({ where: { payerAccountId_operationRef: { payerAccountId, operationRef } } });
    if (!hold || hold.operationRef !== operationRef || hold.subjectWorkspaceId !== workspaceId || hold.payerAccountId !== payerAccountId ||
        (args["reservation-id"] !== undefined && hold.id !== args["reservation-id"])) refuse("reservation_unavailable");
    const grant = await tx.spendGrant.findUnique({ where: { id: hold.grantId } });
    const price = await tx.billingPriceVersion.findUnique({ where: { id: hold.priceVersionId } });
    const binding = await tx.payerScopeBinding.findUnique({ where: { id: hold.payerBindingId } });
    const keys = billingPeriodKeys(hold.reservedAt);
    if (!grant || !price || !binding || binding.id !== hold.payerBindingId || binding.scopeKind !== "workspace" ||
        binding.payerAccountId !== payerAccountId || binding.scopeRef !== workspaceId || binding.version < hold.payerBindingVersion ||
        grant.id !== hold.grantId || grant.payerAccountId !== payerAccountId || grant.version < hold.grantVersion ||
        grant.productId !== hold.productId || grant.priceVersionId !== hold.priceVersionId ||
        price.id !== hold.priceVersionId || price.productId !== hold.productId || price.contentHash !== hold.priceContentHash ||
        price.billingEventRef !== hold.billingEventRef || price.meterUnit !== hold.meterUnit ||
        hold.reservedAt < grant.validFrom || hold.reservedAt >= grant.validUntil || hold.reservedAt < price.effectiveFrom ||
        (price.effectiveUntil && hold.reservedAt >= price.effectiveUntil) || keys.day !== hold.dayKey || keys.month !== hold.monthKey ||
        chargeFenForQuantity(price, hold.quantity) !== hold.chargeFen) refuse("reservation_snapshot_mismatch");
    return { workspaceId, payerAccountId, operationRef, reservationId: hold.id, state: hold.state,
      payerBindingId: hold.payerBindingId, payerBindingVersion: hold.payerBindingVersion,
      grantId: hold.grantId, grantVersion: hold.grantVersion, validFrom: grant.validFrom, validUntil: grant.validUntil,
      priceVersionId: price.id, priceVersion: price.version, priceContentHash: hold.priceContentHash,
      effectiveFrom: price.effectiveFrom, effectiveUntil: price.effectiveUntil,
      billingEventRef: hold.billingEventRef, meterUnit: hold.meterUnit, billingMode: hold.billingMode,
      quantity: hold.quantity.toString(), capFen: hold.chargeFen.toString(), reservedAt: hold.reservedAt,
      dayKey: hold.dayKey, monthKey: hold.monthKey };
  });
}

const usage = { ok: false, applied: false, code: "usage" } as const;
export async function runRenewalCommand(client: PrismaClient, argv: readonly string[], load: (file: string) => Buffer) {
  const flags = new Map(argv.map(arg => {
    const equal = arg.indexOf("=");
    return equal === -1 ? [arg.slice(2), ""] : [arg.slice(2, equal), arg.slice(equal + 1)];
  }));
  const command = flags.get("command");
  if (!command || !RENEWAL_COMMANDS.includes(command) || flags.size !== argv.length) return usage;
  if (command === "reservation-check") {
    if (argv.some(arg => !/^--[a-z-]+=/.test(arg))) return usage;
    const input = lookup.safeParse(Object.fromEntries(flags));
    if (!input.success) return usage;
    try {
      return { ok: true, command, applied: false, reservation: await checkReservation(client, input.data) };
    } catch (error) {
      return { ok: false, command, applied: false, code: refusalCode(error) };
    }
  }
  const check = command === "renewal-check";
  const args = parsePlatformBatchArgs(argv.map(arg => arg === "--command=" + command ?
    "--command=" + (command === "renewal-review" ? "review" : "draft") : arg));
  if ("invalid" in args || args.command === "price-check" || args.confirmEnforce || (check && args.apply) ||
      !ref.safeParse(args.actorUserId).success || (args.reviewEvidenceRef && !ref.safeParse(args.reviewEvidenceRef).success)) return usage;
  const action: Action = args.command === "review"
    ? { command: "review", actorUserId: args.actorUserId, decision: args.decision!, reviewEvidenceRef: args.reviewEvidenceRef! }
    : { command: check ? "check" : "draft", actorUserId: args.actorUserId };
  let bytes: Buffer, list: z.infer<typeof renewalList>;
  try {
    bytes = load(args.listFile);
    list = renewalList.parse(JSON.parse(bytes.toString("utf8")));
  } catch {
    return { ok: false, applied: false, code: "list_invalid" };
  }
  const listSha = createHash("sha256").update(bytes).digest("hex");
  const base = { command, listSha, evidenceRef: list.evidenceRef };
  if (args.apply && args.listSha !== listSha) return { ...base, ok: false, applied: false, code: "list_sha_mismatch" };
  async function one(request: typeof list.entries[number], expectedPlan?: string) {
    try {
      const result = await processRenewal(client, action, list.evidenceRef, request, listSha, expectedPlan);
      return { ok: true as const, ...result };
    } catch (error) {
      return { ok: false as const, workspaceId: request.workspaceId, previousGrantId: request.previousGrantId, code: refusalCode(error) };
    }
  }
  const plan = [];
  for (const request of list.entries) plan.push(await one(request));
  if (check) return { ...base, ok: plan.every(row => row.ok), applied: false, results: plan };
  const planSha = digest({ action, listSha, plan });
  if (!args.apply) return { ...base, ok: plan.every(row => row.ok), applied: false, planSha, plan };
  if (args.planSha !== planSha) return { ...base, ok: false, applied: false, code: "plan_sha_mismatch" };
  // A refusal is local to the listed payer. Never retry an uncertain write. Each action rechecks the reviewed facts under lock.
  const results = [];
  for (const [index, row] of plan.entries()) {
    if (!row.ok) { results.push(row); continue; }
    const { ok: _ok, ...reviewed } = row;
    results.push(await one(list.entries[index], digest(reviewed)));
  }
  return { ...base, ok: results.every(row => row.ok), applied: true, results };
}
