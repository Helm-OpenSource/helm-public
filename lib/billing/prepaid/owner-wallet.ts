import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { billingPeriodKeys } from "../grants/price-grants";
import { ownerAccount, passwordOwner, walletKey, type OwnerReader } from "./owner-access";
import { ownerUsageLine } from "./window-resolution";
import { amounts } from "./window-transaction";

export { activateOwnerSpend, stopOwnerSpend, openOwnerWallet, type OwnerConsent } from "./owner-access";

type Tx = Prisma.TransactionClient;
const options = z.strictObject({ limit: z.number().int().min(1).max(50).default(20), cursor: z.string().min(1).max(512).optional() });
type Options = z.input<typeof options>;
type Position = { kind: "usage" | "topup"; id: string; at: Date };

function pageToken(key: Buffer, payer: string) {
  const sign = (payload: string) => createHmac("sha256", key)
    .update(JSON.stringify(["wallet-page/v1", payer, payload])).digest("base64url");
  return {
    encode({ kind, id, at }: Position) {
      const payload = Buffer.from(JSON.stringify([kind, id, at])).toString("base64url");
      return payload + "." + sign(payload);
    },
    decode(token: string): Position {
      const match = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(token);
      if (!match || !timingSafeEqual(Buffer.from(sign(match[1])), Buffer.from(match[2]))) throw new Error("wallet_cursor_invalid");
      const [kind, id, time] = JSON.parse(Buffer.from(match[1], "base64url").toString());
      return { kind, id, at: new Date(time) };
    },
  };
}

async function topupLine(tx: Tx, payerAccountId: string, id: string) {
  const order = await tx.paymentOrder.findUniqueOrThrow({ where: { id } });
  const payment = await tx.verifiedPayment.findUnique({ where: { paymentOrderId: id } });
  if (order.payerAccountId !== payerAccountId || order.currency !== "CNY" ||
      (order.state === "paid_verified") !== Boolean(payment)) throw new Error("receipt_inconsistent");
  if (payment) {
    const funds = await tx.fundsTransaction.findUniqueOrThrow({ where: { id: payment.fundsTransactionId }, include: { entries: true } });
    if (payment.provider !== order.provider || payment.currency !== order.currency || payment.amountFen !== order.amountFen ||
        funds.payerAccountId !== payerAccountId || funds.kind !== "topup" || funds.evidenceRef !== "payment-order:" + id ||
        funds.operationKey !== "topup:" + order.provider + ":" + payment.providerTxnId || funds.entries.length !== 2 ||
        funds.entries.some(e => e.payerAccountId !== payerAccountId || e.amountFen !== order.amountFen ||
          e.account !== (e.direction === "credit" ? "customer_wallet_available" : "topup_clearing"))) throw new Error("receipt_inconsistent");
  }
  return { kind: "topup" as const, operationRef: id, status: payment ? "credited" :
    order.state === "closed_unpaid" ? "closed_unpaid" : "pending", occurredAt: (payment?.verifiedAt ?? order.createdAt).toISOString(),
    amountFen: payment?.amountFen.toString() ?? null, receiptRef: payment?.id ?? null, heldFen: null,
    releasedFen: null, quantity: null, meterUnit: null, unitPriceFen: null, totalMillis: null };
}

// Only a trusted service handler may supply this callback. Authenticate and check its read scope in the transaction.
export async function readOwnerWalletForService(db: PrismaClient, authorize: OwnerReader, input: Options = {}) {
  const parsed = options.safeParse(input);
  if (!parsed.success) throw new Error("wallet_input_invalid");
  const { limit, cursor } = parsed.data;
  const key = walletKey();
  if (!key) throw new Error("wallet_disabled");
  return db.$transaction(async tx => {
    const { subject } = await ownerAccount(tx, authorize);
    const { payerAccountId, workspaceId, userId } = subject;
    const token = pageToken(key, payerAccountId);
    const position = cursor ? token.decode(cursor) : null;
    const [{ at }] = await tx.$queryRaw<{ at: Date }[]>`SELECT UTC_TIMESTAMP(3) AS at`;
    const cash = await amounts(tx, payerAccountId, billingPeriodKeys(at).day);
    if (!cash || cash.availableFen < BigInt(0)) throw new Error("wallet_inconsistent");
    // Immutable opening order. Crediting or settling later never moves an item across the cursor.
    const rows = await tx.$queryRaw<Position[]>`SELECT * FROM (
      SELECT 'topup' AS kind,id,createdAt AS at FROM PaymentOrder
        WHERE workspaceId=${workspaceId} AND payerAccountId=${payerAccountId} AND orderType='wallet_topup'
        AND createdBy=${"USER:" + userId}
      UNION ALL
      SELECT 'usage',holdRef,recordedAt FROM BillingPrepaidEvent WHERE workspaceId=${workspaceId}
        AND payerAccountId=${payerAccountId} AND kind='opened'
    ) AS items ${position ? Prisma.sql`WHERE (at,kind,id) < (${position.at},${position.kind},${position.id})` : Prisma.empty}
      ORDER BY at DESC,kind DESC,id DESC LIMIT ${limit + 1}`;
    const items = [];
    for (const line of rows.slice(0, limit)) {
      items.push(line.kind === "topup" ? await topupLine(tx, payerAccountId, line.id) : await ownerUsageLine(tx, subject, line.id));
    }
    return { balanceFen: cash.balanceFen.toString(), heldFen: cash.heldFen.toString(), availableFen: cash.availableFen.toString(),
      asOf: at.toISOString(), items, nextCursor: rows.length > limit ? token.encode(rows[limit - 1]) : null };
  }, { isolationLevel: "ReadCommitted", timeout: 10000 });
}

export function readOwnerWallet(db: PrismaClient, sessionKey: string, input: Options = {}) {
  return readOwnerWalletForService(db, passwordOwner(sessionKey), input);
}
