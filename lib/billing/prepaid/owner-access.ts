import "server-only";
import type { Prisma, PrismaClient } from "@prisma/client";
import type { SpendGrantLimits } from "../grants/price-grants";
import type { ConsumerPolicy } from "../payer/consumer-policy";
import { isDeploymentCapabilityEnabled } from "@/lib/runtime/deployment-capabilities";
import type { PrepaidSubject } from "./contract";

type Tx = Prisma.TransactionClient;
type Owner = { userId: string; workspaceId: string };
export type OwnerReader = (tx: Tx) => Promise<Owner | null>;
type Action = Parameters<ConsumerPolicy["authorize"]>[1];
type Permit = { action: Action; verify: (tx: Tx) => Promise<boolean> };
const permits = new WeakMap<object, Permit>();

// Only the exact command assembled below can spend this single-use permission.
export const consumeOwnerPermit: ConsumerPolicy["authorize"] = async (tx, action, command) => {
  const permit = permits.get(command);
  permits.delete(command);
  return permit?.action === action && await permit.verify(tx);
};

export function forbidden(): never { throw new Error("wallet_forbidden"); }
export function walletKey() {
  const value = process.env.HELM_PERSONAL_WALLET_TARGET_KEY;
  return isDeploymentCapabilityEnabled("financial_action") && process.env.HELM_PERSONAL_WALLET_ENABLED === "true" && value && /^[a-f0-9]{64}$/.test(value)
    ? Buffer.from(value, "hex") : null;
}

export function passwordOwner(sessionKey: string): OwnerReader {
  return async tx => {
    if (!sessionKey || !walletKey()) forbidden();
    const { readPasswordSessionForService } = await import("@/lib/auth/session");
    const session = await readPasswordSessionForService(sessionKey, tx);
    if (!session || session.role !== "OWNER") forbidden();
    const [live] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM AuthSession
      WHERE id=${session.sessionId} AND userId=${session.userId} AND sessionKeyHash=${session.sessionKeyHash}
        AND activeWorkspaceId=${session.workspaceId} AND revokedAt IS NULL AND expiresAt>UTC_TIMESTAMP(3) FOR SHARE`;
    if (!live || live.id !== session.sessionId) forbidden();
    return { userId: session.userId, workspaceId: session.workspaceId };
  };
}

export async function lockOwner(tx: Tx, identify: OwnerReader) {
  if (!walletKey()) forbidden();
  const owner = await identify(tx);
  if (!owner?.userId || !owner.workspaceId) forbidden();
  const { workspaceId, userId } = owner;
  const rows = await tx.$queryRaw<Array<{ id: string; personalOwnerUserId: string; userId: string;
    role: string; status: string; accessScope: string | null }>>`
    SELECT w.id,w.personalOwnerUserId,m.userId,m.role,m.status,m.accessScope FROM Workspace w
    JOIN User u ON w.personalOwnerUserId=u.id JOIN Membership m ON m.workspaceId=w.id
    WHERE w.id=${workspaceId} AND w.status='ACTIVE' AND u.phoneVerifiedAt IS NOT NULL AND u.phone<>'' FOR SHARE`;
  const row = rows[0];
  if (rows.length !== 1 || row.id !== workspaceId || row.personalOwnerUserId !== userId || row.userId !== userId ||
      row.role !== "OWNER" || row.status !== "ACTIVE" || row.accessScope !== null) forbidden();
  return { workspaceId, userId };
}

async function lockOwnerWriter(tx: Tx, sessionKey: string) {
  const { lockBillingAuthority, ownerOnly } = await import("../payer/payer-accounts");
  const identify = passwordOwner(sessionKey);
  const principal = await identify(tx);
  if (!principal) forbidden();
  await lockBillingAuthority(tx, principal.userId, [principal.workspaceId], ownerOnly);
  return principal;
}

export async function ownerAccount(tx: Tx, identify: OwnerReader) {
  const { userId, workspaceId } = await lockOwner(tx, identify);
  const [payer] = await tx.$queryRaw<{ id: string; contractSubjectRef: string; governingWorkspaceId: string }[]>`
    SELECT id,contractSubjectRef,governingWorkspaceId FROM PayerAccount
    WHERE kind='consumer' AND contractSubjectRef=${userId} AND governingWorkspaceId=${workspaceId}
      AND status='active' AND currency='CNY' AND overdraftLimitFen=0 FOR UPDATE`;
  if (!payer || payer.contractSubjectRef !== userId || payer.governingWorkspaceId !== workspaceId) forbidden();
  const { resolvePayerForWorkspaceInTransaction } = await import("../payer/payer-accounts");
  const { bindingId, bindingVersion, billingMode, payerAccountId } =
    await resolvePayerForWorkspaceInTransaction(tx, workspaceId, "consumer");
  if (payerAccountId !== payer.id) forbidden();
  const subject: PrepaidSubject = Object.freeze({ policy: "personal_prepaid", userId, workspaceId, payerAccountId });
  return { subject, billingMode, bindingId, bindingVersion };
}

export async function openOwnerWallet(db: PrismaClient, sessionKey: string) {
  const { bindScope, createPayerAccount } = await import("../payer/payer-accounts");
  const identify = passwordOwner(sessionKey);
  const { userId, workspaceId } = await db.$transaction(tx => lockOwner(tx, identify));
  const verify = async (tx: Tx) => {
    const current = await lockOwner(tx, identify);
    return current.userId === userId && current.workspaceId === workspaceId;
  };
  const open = { actorUserId: userId, workspaceId, kind: "consumer" as const, contractSubjectRef: userId };
  permits.set(open, { action: "open", verify });
  const account = await createPayerAccount(db, open);
  // Version one is the only recoverable opening gap. Never recreate a withdrawn binding.
  if (account.version === 1) {
    const bind = { actorUserId: userId, payerAccountId: account.id, expectedPayerVersion: 1,
      scopeKind: "workspace" as const, scopeRef: workspaceId, evidenceRef: "owner-open:" + account.id };
    permits.set(bind, { action: "bind", verify });
    await bindScope(db, bind);
  }
  return db.$transaction(tx => ownerAccount(tx, identify));
}

export type OwnerConsent = { operationKey: string; evidenceRef: string; priceVersionId: string; priceContentHash: string;
  validFrom: Date; validUntil: Date; limits: SpendGrantLimits };

// The host locks the independent confirmation record in this transaction. No HTTP command can supply consent.
export function activateOwnerSpend(db: PrismaClient, sessionKey: string,
  loadConsent: (tx: Tx, owner: Readonly<PrepaidSubject>) => Promise<OwnerConsent | null>) {
  return db.$transaction(async tx => {
    const { readApprovedBillingPrice } = await import("../platform/approved-price");
    const { changeSpendGrantInTransaction, createSpendGrantInTransaction } = await import("../grants/price-grants");
    const principal = await lockOwnerWriter(tx, sessionKey);
    const { subject, billingMode } = await ownerAccount(tx, async () => principal);
    if (billingMode === "off") forbidden();
    const consent = structuredClone(await loadConsent(tx, subject));
    if (!consent?.limits || !consent.priceVersionId || !consent.priceContentHash) forbidden();
    const { priceVersionId, priceContentHash, limits, validFrom, validUntil, operationKey, evidenceRef } = consent;
    const { payerAccountId, userId: actorUserId } = subject;
    const price = await tx.billingPriceVersion.findUniqueOrThrow({ where: { id: priceVersionId } });
    const product = await tx.billingProduct.findUniqueOrThrow({ where: { id: price.productId } });
    const [{ at }] = await tx.$queryRaw<{ at: Date }[]>`SELECT UTC_TIMESTAMP(3) AS at`;
    if (validFrom > at || validUntil <= at || !price.effectiveUntil || limits.perChargeLimitFen <= BigInt(0) ||
        limits.dailyLimitFen <= BigInt(0) || limits.monthlyLimitFen <= BigInt(0)) forbidden();
    await readApprovedBillingPrice(tx, { productCode: product.code, billingEventRef: price.billingEventRef,
      meterUnit: price.meterUnit, at, quantity: BigInt(1), priceVersionId, priceContentHash });
    const { lockedMeterWindows, overlapsMeter } = await import("../renewals/windows");
    const existing = await tx.spendGrant.findUnique({ where: { payerAccountId_operationKey: { payerAccountId, operationKey } } });
    if (!existing && overlapsMeter(await lockedMeterWindows(tx, payerAccountId, price),
      Math.max(+validFrom, +price.effectiveFrom), Math.min(+validUntil, +price.effectiveUntil))) forbidden();
    const input = { actorUserId, payerAccountId, priceVersionId, operationKey, evidenceRef,
      triggerKind: "scheduled" as const, validFrom, validUntil, limits };
    const verify = async (caller: Tx) => tx === caller;
    permits.set(input, { action: "grant", verify });
    const { grant, replayed } = await createSpendGrantInTransaction(tx, input, "workspace");
    let active = grant;
    if (!replayed) {
      const change = { actorUserId, grantId: grant.id, expectedVersion: grant.version, action: "activate" as const, evidenceRef };
      permits.set(change, { action: "change", verify });
      active = await changeSpendGrantInTransaction(tx, change);
    }
    if (active.state !== "active" || active.version !== 2 || active.createdByUserId !== actorUserId) forbidden();
    return { subject, grantId: active.id, grantVersion: active.version, priceVersionId, priceContentHash };
  }, { isolationLevel: "ReadCommitted" });
}

// Stop new uses without touching an in-flight hold. Resuming requires a separate consent flow.
export function stopOwnerSpend(db: PrismaClient, sessionKey: string, input: {
  grantId: string; expectedVersion: number; action: "pause" | "revoke"; evidenceRef: string;
}) {
  const { grantId, expectedVersion, action, evidenceRef } = input;
  if (action !== "pause" && action !== "revoke") forbidden();
  return db.$transaction(async tx => {
    const { changeSpendGrantInTransaction } = await import("../grants/price-grants");
    // Reducing authority must remain possible during a suspension, even after a binding is withdrawn.
    const principal = await lockOwnerWriter(tx, sessionKey);
    const { workspaceId, userId } = await lockOwner(tx, async () => principal);
    const grant = await tx.spendGrant.findUnique({ where: { id: grantId } });
    if (!grant || grant.id !== grantId || grant.createdByUserId !== userId || grant.triggerKind !== "scheduled") forbidden();
    const [payer] = await tx.$queryRaw<Array<{ id: string; governingWorkspaceId: string; contractSubjectRef: string }>>`
      SELECT id, governingWorkspaceId, contractSubjectRef FROM PayerAccount
      WHERE id=${grant.payerAccountId} AND kind='consumer' AND status IN ('active','suspended') FOR UPDATE`;
    if (!payer || payer.id !== grant.payerAccountId || payer.governingWorkspaceId !== workspaceId ||
        payer.contractSubjectRef !== userId) forbidden();
    const command = { actorUserId: userId, grantId, expectedVersion, action, evidenceRef };
    permits.set(command, { action: "change", verify: async caller => caller === tx });
    const result = await changeSpendGrantInTransaction(tx, command);
    return { grantId, grantVersion: result.version, state: result.state };
  }, { isolationLevel: "ReadCommitted" });
}
