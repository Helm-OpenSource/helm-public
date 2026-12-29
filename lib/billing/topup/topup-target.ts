import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { canManageWorkspaceBilling } from "@/lib/auth/billing-governance";
import { consumerPolicy } from "../payer/consumer-policy";
import { lockBillingAuthority, matchesOwner, ownerOnly, readBillingAuthority, resolvePayerForWorkspaceInTransaction } from "../payer/payer-accounts";
import { topupTargetPolicy, type TopupTargetPolicy } from "./topup-target-policy";

type Actor = { actorUserId: string; workspaceId: string };
type Controlled = Exclude<TopupTargetPolicy, "legacy">;
const LIFETIME_MS = 10 * 60 * 1000;
const MAX_ISSUER_LEAD_MS = 5_000;

export function invalidTarget(): never { throw new Error("topup_target_invalid"); }

/** Do not put an actor, workspace, binding, payer or a reversible encoding of one in a URL. Both ends reconstruct
 * the signed bytes from trusted local state. The stable identity also scopes retries independently of link renewal. */
async function destination(tx: Prisma.TransactionClient, policy: Controlled, { actorUserId, workspaceId }: Actor) {
  if (!Buffer.isBuffer(policy.key) || policy.key.length !== 32) invalidTarget();
  // Serialize with owner grant writers in membership, payer, binding order.
  await lockBillingAuthority(tx, actorUserId, [workspaceId], canManageWorkspaceBilling);
  // Lock payer before binding. The canonical resolver then locks the active binding and checks status / currency.
  const [account] = await tx.$queryRaw<Array<{ id: string; kind: "consumer" | "enterprise_contract"; contractSubjectRef: string; governingWorkspaceId: string | null }>>`
    SELECT a.id, a.kind, a.contractSubjectRef, a.governingWorkspaceId FROM PayerScopeBinding b JOIN PayerAccount a ON a.id = b.payerAccountId
    WHERE b.scopeKind = 'workspace' AND b.activeScopeRef = ${workspaceId} AND b.state = 'active' FOR SHARE OF a`;
  if (!account) invalidTarget();
  if (account.kind === "consumer") {
    if (account.contractSubjectRef !== actorUserId || account.governingWorkspaceId !== workspaceId ||
        !await matchesOwner(tx, workspaceId, actorUserId)) invalidTarget();
    try { await readBillingAuthority(tx, actorUserId, [workspaceId], ownerOnly); } catch (error) {
      if (error instanceof Error && error.message === "payer_binding_forbidden") invalidTarget();
      throw error;
    }
  } else if (!await matchesOwner(tx, workspaceId, null)) invalidTarget();
  const payer = await resolvePayerForWorkspaceInTransaction(tx, workspaceId, account.kind).catch((error: unknown) => {
    if (error instanceof Error && ["payer_unresolved", "payer_account_unavailable"].includes(error.message)) invalidTarget();
    throw error;
  });
  if (payer.payerAccountId !== account.id || payer.billingMode === "off") invalidTarget();
  const ownership = await policy.readOwnership(tx, { actorUserId, workspaceId, payerAccountId: payer.payerAccountId });
  if (!ownership || typeof ownership.workspacePersonal !== "boolean" ||
      ownership.workspacePersonal !== ownership.payerPersonal) invalidTarget();
  // An enterprise can pay for several authorized workspaces. Personal accounts are exclusive to their own workspace.
  const personal = ownership.workspacePersonal;
  if (consumerPolicy() && personal !== (account.kind === "consumer")) invalidTarget();
  if (personal && account.governingWorkspaceId !== workspaceId) invalidTarget();
  return { payer, personal, ...ticket(policy.key, { actorUserId, workspaceId }, personal, payer) };
}

function ticket(key: Buffer, { actorUserId, workspaceId }: Actor, personal: boolean,
  payer: { payerAccountId: string; bindingId: string; bindingVersion: number }) {
  const identity = JSON.stringify(["wallet-topup-v1", actorUserId, workspaceId, personal,
    payer.payerAccountId, payer.bindingId, payer.bindingVersion]);
  const sign = (issuedAt: number) => createHmac("sha256", key).update(identity).update(".").update(String(issuedAt)).digest("base64url");
  return { identity, sign };
}

function issue(sign: (issuedAt: number) => string) {
  const issuedAt = Date.now();
  return `v1.${issuedAt}.${sign(issuedAt)}`;
}

// The enterprise balance surface is lock-free. Read a single authorized snapshot for its link.
// A stale destination never authorizes an order: page and submission reconstruct it under lock.
export async function enterpriseBalanceTarget(tx: Prisma.TransactionClient, actor: Actor, expectedPayer: string) {
  const policy = topupTargetPolicy();
  if (policy === "legacy") return undefined;
  if (!policy.key || policy.key.length !== 32) return null;
  await readBillingAuthority(tx, actor.actorUserId, [actor.workspaceId], canManageWorkspaceBilling);
  const [row] = await tx.$queryRaw<{ payerAccountId: string; bindingId: string; bindingVersion: number }[]>`
    SELECT p.id AS payerAccountId,b.id AS bindingId,b.version AS bindingVersion
    FROM Workspace w JOIN PayerScopeBinding b ON b.activeScopeRef=w.id AND b.scopeRef=w.id
    JOIN PayerAccount p ON p.id=b.payerAccountId
    WHERE w.id=${actor.workspaceId} AND w.status='ACTIVE' AND w.personalOwnerUserId IS NULL
      AND b.scopeKind='workspace' AND b.state='active' AND p.kind='enterprise_contract'
      AND p.currency='CNY' AND p.status='active' AND p.billingMode IN ('shadow','enforce')`;
  if (!row || row.payerAccountId !== expectedPayer) return null;
  return issue(ticket(policy.key, actor, false, { ...row, bindingVersion: Number(row.bindingVersion) }).sign);
}

/** Issuance never takes an account, display name or identity type from the caller. */
export async function signTopupTarget(tx: Prisma.TransactionClient, actor: Actor) {
  const policy = topupTargetPolicy();
  if (policy === "legacy") invalidTarget();
  return issue((await destination(tx, policy, actor)).sign);
}

/** Same check at page load and inside order creation, before any replay. Never infer policy from token presence. */
export async function checkTopupTarget(tx: Prisma.TransactionClient, actor: Actor & { authSessionId?: string }, raw: unknown) {
  const policy = topupTargetPolicy();
  if (policy === "legacy") {
    if (raw !== undefined) invalidTarget();
    return null;
  }
  const match = typeof raw === "string" && /^v1\.([1-9][0-9]{12})\.([A-Za-z0-9_-]{43})$/.exec(raw);
  if (!match || !actor.authSessionId) invalidTarget();
  const [session] = await tx.$queryRaw<Array<{ id: string; userId: string; activeWorkspaceId: string; expiresAt: Date; name: string }>>`
    SELECT s.id, s.userId, s.activeWorkspaceId, s.expiresAt, w.name FROM AuthSession s
    JOIN Workspace w ON w.id = s.activeWorkspaceId
    WHERE s.id = ${actor.authSessionId} AND s.revokedAt IS NULL AND w.status = 'ACTIVE' FOR SHARE OF s, w`;
  if (!session || session.id !== actor.authSessionId || session.userId !== actor.actorUserId ||
      session.activeWorkspaceId !== actor.workspaceId) invalidTarget();
  const { payer, identity, personal, sign } = await destination(tx, policy, actor);
  // Check the clock after waiting for locks, including the membership lock in the order transaction.
  const now = Date.now(), issuedAt = Number(match[1]);
  if (session.expiresAt.getTime() <= now || issuedAt - now > MAX_ISSUER_LEAD_MS || now - issuedAt >= LIFETIME_MS ||
      !timingSafeEqual(Buffer.from(match[2]), Buffer.from(sign(issuedAt)))) invalidTarget();
  const organizationName = personal ? null : session.name.trim();
  if (organizationName === "") invalidTarget();
  return { payer, identity, organizationName };
}
