import "server-only";

import { Prisma } from "@prisma/client";
import { writeAuditLog } from "@/lib/audit";
import { AUTH_SESSION_PROVIDER_TYPES } from "@/lib/auth/provider-seam";
import { isAuthSessionPasswordFresh } from "@/lib/auth/session-password-freshness";
import { db } from "@/lib/db";
import { runWithWriteConflictRetry } from "@/lib/db/conflict-aware-write";
import { OPERATOR_CLI_CLIENT_TYPE, type MemberMcpClientType } from "@/lib/member-mcp/client-types";
import { normalizeDeviceLabel } from "@/lib/member-mcp/contract";
import {
  formatSeatDevicePairingCode,
  generateSeatDevicePairingCode,
  hashSeatDevicePairingCode,
  seatDeviceSourceBucket,
} from "@/lib/seat-device/contract";
import {
  codeEntryKeys, countCodeEntryFailureInTx, devicePasswordProofMatches, isCodeEntryConflict,
  openCodeEntryInTx, retried, verifyDeviceConfirmationPassword,
} from "@/lib/seat-device/store-authorize";
import { SHARED_APPROVED } from "./access-contract";
import { SHARED_READ, fromSeatSecurity, type PairingFamily } from "./binding";
import { ACTION_APPROVED } from "./business-action-contract";
import { BUSINESS_ACTION, claimBoundBusinessActionPairInTx } from "./business-action-device";
import {
  AI_DEVICE_PAIR_TTL, AI_DEVICE_POLL_INTERVAL, digestAiDeviceSecret, mintAiDeviceSecret, type AiDeviceStorageAnswer,
  type AiDeviceStorageClass,
} from "./device-contract";
import { aiDeviceNow } from "./device-clock";
import { claimBoundAiDevicePairInTx } from "./grants";
import { AiDeviceError, UNIFIED_CHILD_SOURCE, enforcePairingBudgetInTx } from "./pairing";
import {
  UNIFIED_RECEIPT_TTL, digestUnifiedSecret, mintUnifiedSecret, oneClickAllowed, parseLoopbackCallback,
  pkceMatches, readOneClickBaseline, readOneClickConfirmScopes, readUnifiedLoginConfig, unifiedMatchCode,
  unifiedReceiptRedirect,
} from "./unified-contract";

const TX = { isolationLevel: Prisma.TransactionIsolationLevel.Serializable } as const;
const retries = { maxAttempts: 8, retryDelayMs: 50 } as const;
type UnifiedConfig = NonNullable<ReturnType<typeof readUnifiedLoginConfig>>;
type Unified = Prisma.AiDeviceUnifiedPairingGetPayload<object>;

function requireConfig(): UnifiedConfig {
  const config = readUnifiedLoginConfig();
  if (!config) throw new AiDeviceError("disabled");
  return config;
}

// ---------------------------------------------------------------- terminal

// The request budget bucket of a network source, stored on the pairing; the
// website compares it with the confirming browser's own bucket.
function sourceDigestOf(source: string | null) {
  const bucket = (source && seatDeviceSourceBucket(source)) || "unknown";
  return digestAiDeviceSecret(`ai-device-source:${bucket}`);
}

export async function requestUnifiedPairing(input: {
  clientType: MemberMcpClientType; deviceLabel: string; callbackUri?: string; codeChallenge?: string;
  storageClass?: AiDeviceStorageClass; source: string | null; now?: Date;
}) {
  const config = requireConfig();
  const label = normalizeDeviceLabel(input.deviceLabel);
  // The terminal registers its loopback listener here; the website can only
  // redirect to this stored address. Anything but the exact form is refused.
  const callbackUri = input.callbackUri === undefined ? null : parseLoopbackCallback(input.callbackUri);
  if (!label || (input.callbackUri !== undefined && !callbackUri)) throw new AiDeviceError("invalid_input");
  if ((callbackUri === null) !== (input.codeChallenge === undefined)) throw new AiDeviceError("invalid_input");
  const now = input.now ?? new Date();
  const expiresAt = new Date(now.getTime() + AI_DEVICE_PAIR_TTL * 1000);
  const sourceDigest = sourceDigestOf(input.source);
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateSeatDevicePairingCode();
    const polling = mintUnifiedSecret("poll");
    try {
      await runWithWriteConflictRetry(() => db.$transaction(async (tx) => {
        await enforcePairingBudgetInTx(tx, sourceDigest, now, expiresAt);
        await tx.aiDeviceUnifiedPairing.create({
          data: {
            pollDigest: polling.digest, codeDigest: hashSeatDevicePairingCode(code), deviceLabel: label,
            sharedClientType: input.clientType, sourceDigest, callbackUri, codeChallenge: input.codeChallenge ?? null,
            storageClass: input.storageClass ?? null, status: "pending", createdAt: now, expiresAt,
          },
        });
      }, TX), retries);
      return {
        userCode: formatSeatDevicePairingCode(code),
        pollSecret: polling.value,
        matchCode: unifiedMatchCode(polling.digest),
        verificationUri: config.verificationUri,
        expiresIn: AI_DEVICE_PAIR_TTL,
        interval: AI_DEVICE_POLL_INTERVAL,
      };
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
    }
  }
  throw new AiDeviceError("unavailable", 1);
}

type FamilyAnswer =
  | ({ status: "claimed"; accessToken: string; refreshToken: string; expiresIn: number; identity: unknown } & AiDeviceStorageAnswer)
  | { status: "expired" }
  | { status: "refused"; code: AiDeviceError["code"] };
export type UnifiedClaim =
  | { status: "pending" | "expired" | "cancelled" }
  | { status: "claimed"; shared?: FamilyAnswer; business?: FamilyAnswer };

async function voidUnified(tx: Prisma.TransactionClient, row: Unified) {
  const changed = await tx.$executeRaw`UPDATE AiDeviceUnifiedPairing
    SET status = 'cancelled', codeDigest = NULL, receiptDigest = NULL, version = version + 1
    WHERE id = ${row.id} AND version = ${row.version} AND status = ${row.status}`;
  if (changed !== 1) throw new AiDeviceError("state_conflict");
  const children = [row.sharedPairingId, row.businessPairingId].filter((id): id is string => id !== null);
  if (children.length) {
    await tx.aiDevicePairing.updateMany({
      where: { id: { in: children }, status: "bound" },
      data: { status: "cancelled", version: { increment: 1 } },
    });
  }
}

const WRITES = new Set(["create", "createMany", "update", "updateMany", "upsert", "delete", "deleteMany", "$executeRaw", "$executeRawUnsafe"]);

// The transaction client as seen by one family's claim, noting whether it wrote anything.
function watchWrites(tx: Prisma.TransactionClient) {
  const state = { wrote: false };
  const wrap = (target: object): object => new Proxy(target, {
    get(object, key, receiver) {
      const value = Reflect.get(object, key, receiver);
      if (typeof value === "function") {
        return (...args: unknown[]) => {
          if (typeof key === "string" && WRITES.has(key)) state.wrote = true;
          return Reflect.apply(value, object, args);
        };
      }
      return value !== null && typeof value === "object" ? wrap(value) : value;
    },
  });
  return { client: wrap(tx) as Prisma.TransactionClient, state };
}

// A family refused before it wrote anything (device limit, a live session
// elsewhere, introspection unavailable) is answered on its own and the other
// family still claims. A refusal after a write rolls the whole claim back.
async function claimChild<C extends { audience: string }>(
  tx: Prisma.TransactionClient, childId: string | null, config: C | null, now: Date, fixtureTime: Date | undefined,
  claim: (tx: Prisma.TransactionClient, pair: Prisma.AiDevicePairingGetPayload<object>, config: C, now: Date, fixtureTime?: Date)
    => Promise<{ status: string } & Partial<Omit<Extract<FamilyAnswer, { status: "claimed" }>, "status">>>,
): Promise<FamilyAnswer | undefined> {
  if (childId === null) return undefined;
  const pair = await tx.aiDevicePairing.findUnique({ where: { id: childId } });
  if (!pair || config === null || pair.audience !== config.audience || pair.expiresAt <= now) return { status: "expired" };
  const watched = watchWrites(tx);
  try {
    const answer = await claim(watched.client, pair, config, now, fixtureTime);
    return answer.status === "claimed" && answer.accessToken && answer.refreshToken && answer.expiresIn !== undefined
      ? {
        status: "claimed", accessToken: answer.accessToken, refreshToken: answer.refreshToken, expiresIn: answer.expiresIn,
        identity: answer.identity,
        ...(answer.storageClass && answer.refreshExpiresAt && { storageClass: answer.storageClass, refreshExpiresAt: answer.refreshExpiresAt }),
      }
      : { status: "expired" };
  } catch (error) {
    if (!(error instanceof AiDeviceError) || watched.state.wrote) throw error;
    return { status: "refused", code: error.code };
  }
}

export async function claimUnifiedPairing(
  input: { pollSecret: string; receipt?: string; codeVerifier?: string }, fixtureTime?: Date,
): Promise<UnifiedClaim> {
  const config = requireConfig();
  return runWithWriteConflictRetry(() => db.$transaction(async (tx): Promise<UnifiedClaim> => {
    const row = await tx.aiDeviceUnifiedPairing.findUnique({ where: { pollDigest: digestUnifiedSecret(input.pollSecret) } });
    const now = await aiDeviceNow(tx, fixtureTime);
    if (!row || row.expiresAt <= now || row.status === "claimed") return { status: "expired" };
    if (row.status === "cancelled") return { status: "cancelled" };
    const delay = row.lastPollAt ? AI_DEVICE_POLL_INTERVAL * 1000 - (now.getTime() - row.lastPollAt.getTime()) : 0;
    if (delay > 0) throw new AiDeviceError("rate_limited", Math.ceil(delay / 1000));
    const offered = input.receipt !== undefined || input.codeVerifier !== undefined;
    const receiptLive = row.receiptExpiresAt !== null && row.receiptExpiresAt > now;
    const touch = async (): Promise<UnifiedClaim> => {
      const changed = await tx.aiDeviceUnifiedPairing.updateMany({
        where: { id: row.id, status: row.status, version: row.version },
        data: { lastPollAt: now, version: { increment: 1 } },
      });
      if (changed.count !== 1) throw new AiDeviceError("state_conflict");
      return { status: "pending" };
    };
    if (row.status === "pending") {
      // No receipt exists before the website confirmation.
      if (offered) {
        await voidUnified(tx, row);
        return { status: "cancelled" };
      }
      return touch();
    }
    if (row.status !== "bound") return { status: "expired" };
    // A terminal that registered a loopback address gets its pairing back only
    // through the browser, whether the member confirmed in one click or with
    // the password: the poll secret alone never claims it. Without a loopback
    // address there is no receipt, and the member typed the code by hand.
    const viaReceipt = row.callbackUri !== null;
    // Confirmed, the receipt still on its way through the browser: polling
    // without it changes nothing.
    if (viaReceipt && receiptLive && !offered) return touch();
    // Claimable only with the receipt, before it expires, by the holder of the
    // PKCE verifier; a pairing without a loopback address takes neither. Any
    // mismatch voids the pairing: the member starts again.
    const verified = viaReceipt
      ? receiptLive && input.receipt !== undefined && input.codeVerifier !== undefined && row.receiptDigest !== null
        && row.codeChallenge !== null && digestUnifiedSecret(input.receipt) === row.receiptDigest
        && pkceMatches(input.codeVerifier, row.codeChallenge)
      : !offered;
    if (!verified) {
      await voidUnified(tx, row);
      // A bound pairing knows its member: record why the terminal's claim was
      // refused. The terminal is told only that the pairing ended.
      if (row.workspaceId && row.userId) {
        const reason = !viaReceipt ? "receipt_without_callback"
          : !receiptLive ? "receipt_expired"
          : input.receipt === undefined || row.receiptDigest === null || digestUnifiedSecret(input.receipt) !== row.receiptDigest ? "receipt_mismatch"
          : "verifier_mismatch";
        await writeAuditLog({
          workspaceId: row.workspaceId, userId: row.userId, actor: "Unified terminal sign-in", actorType: "USER",
          actionType: "AI_DEVICE_UNIFIED_VOIDED", targetType: "AiDeviceUnifiedPairing", targetId: row.id,
          summary: "终端统一登录配对因回执校验失败作废", payload: { reason, clientType: row.sharedClientType },
        }, { client: tx });
      }
      return { status: "cancelled" };
    }
    const spent = await tx.aiDeviceUnifiedPairing.updateMany({
      where: { id: row.id, status: "bound", version: row.version },
      data: { status: "claimed", receiptDigest: null, lastPollAt: now, version: { increment: 1 } },
    });
    if (spent.count !== 1) throw new AiDeviceError("state_conflict");
    const shared = await claimChild(tx, row.sharedPairingId, config.shared, now, fixtureTime, claimBoundAiDevicePairInTx);
    // The business child carries the deployment's session limits along with its audience.
    const business = await claimChild(tx, row.businessPairingId, config.business, now, fixtureTime, claimBoundBusinessActionPairInTx);
    return { status: "claimed", ...(shared && { shared }), ...(business && { business }) };
  }, TX), retries);
}

export async function cancelUnifiedPairing(pollSecret: string, now = new Date()) {
  requireConfig();
  return runWithWriteConflictRetry(() => db.$transaction(async (tx) => {
    const row = await tx.aiDeviceUnifiedPairing.findUnique({ where: { pollDigest: digestUnifiedSecret(pollSecret) } });
    if (!row || row.expiresAt <= now) return { status: "expired" } as const;
    if (row.status === "claimed" || row.status === "cancelled") return { status: row.status };
    await voidUnified(tx, row);
    return { status: "cancelled" } as const;
  }, TX), retries);
}

// ----------------------------------------------------------------- website

export type UnifiedWebsiteInput = {
  authSessionId: string; userId: string; workspaceId: string; userCode: string; source: string | null; now?: Date;
};

// What else a code entry must satisfy. A link-opened lookup only finds a
// pairing whose terminal registered a loopback address; a bind must carry the
// two digits shown on the terminal. Failing either answers and counts exactly
// like an unknown code.
type EntryCheck = { viaLink?: boolean; matchCode?: string };

async function loadSession(tx: Prisma.TransactionClient, input: UnifiedWebsiteInput, now: Date) {
  const session = await tx.authSession.findUnique({
    where: { id: input.authSessionId },
    select: {
      userId: true, activeWorkspaceId: true, providerType: true, revokedAt: true, expiresAt: true,
      passwordVerifiedAt: true, passwordSetAt: true, user: { select: { name: true, passwordSetAt: true } },
    },
  });
  if (!session || session.userId !== input.userId || session.revokedAt || session.expiresAt <= now ||
    session.providerType !== AUTH_SESSION_PROVIDER_TYPES.PASSWORD) throw new AiDeviceError("reauthentication_required");
  if (session.activeWorkspaceId !== input.workspaceId) throw new AiDeviceError("forbidden");
  return session;
}

type Slot = { kind: "shared" | "business"; family: PairingFamily; audience: string; clientType: string; status: string };

// Business actions only for a pairing with a loopback address: one whose code
// was typed by hand may be a code someone else passed on, so it binds shared
// read at most. The business terminal's own pairing entry stays available.
function slots(config: UnifiedConfig, row: Unified): Slot[] {
  return [
    { kind: "shared", family: SHARED_READ, audience: config.shared.audience, clientType: row.sharedClientType, status: SHARED_APPROVED },
    ...(config.business && row.callbackUri !== null ? [{
      kind: "business" as const, family: BUSINESS_ACTION, audience: config.business.audience, clientType: OPERATOR_CLI_CLIENT_TYPE,
      status: ACTION_APPROVED,
    }] : []),
  ];
}

// The member's own approved connections in the active workspace, per family.
// Same user and same workspace come from the query, not from the form. Only
// connections in the family's approved state are read, newest request first,
// so a long history of ended connections cannot crowd out a new approval.
async function approvedCandidates(tx: Prisma.TransactionClient, slot: Slot, input: UnifiedWebsiteInput, now: Date, ids?: string[]) {
  const rows = await tx.memberAgentConnection.findMany({
    where: {
      userId: input.userId, workspaceId: input.workspaceId, clientType: slot.clientType, status: slot.status,
      ...(ids && { id: { in: ids } }),
    },
    orderBy: [{ requestedAt: "desc" }, { id: "desc" }],
    take: 50,
  });
  const out = [];
  for (const row of rows) {
    const standing = await slot.family.approved(tx, row, slot.audience, now);
    if (standing) out.push({ row, ...standing });
  }
  return out;
}

async function findPending(
  tx: Prisma.TransactionClient, input: UnifiedWebsiteInput, now: Date, keys: ReturnType<typeof codeEntryKeys>, pairingId?: string,
  check: EntryCheck = {},
) {
  const counters = await openCodeEntryInTx(tx, keys, now);
  const digest = hashSeatDevicePairingCode(input.userCode);
  const row = digest && await tx.aiDeviceUnifiedPairing.findUnique({ where: { codeDigest: digest } });
  if (!row || row.status !== "pending" || row.expiresAt <= now || (pairingId !== undefined && row.id !== pairingId)
    || (check.viaLink && row.callbackUri === null)
    || (check.matchCode !== undefined && check.matchCode !== unifiedMatchCode(row.pollDigest))) {
    await countCodeEntryFailureInTx(tx, keys, counters, now);
    return null;
  }
  return { row, digest };
}

async function oneClickFacts(tx: Prisma.TransactionClient, workspaceId: string, connectionIds: string[]) {
  const workspace = await tx.workspace.findUnique({ where: { id: workspaceId }, select: { featureFlagsJson: true } });
  const baselines = await tx.aiDeviceOneClickBaseline.findMany({ where: { connectionId: { in: connectionIds } } });
  return {
    allowlist: readOneClickConfirmScopes(workspace?.featureFlagsJson),
    baseline: (id: string) => readOneClickBaseline(baselines.find((row) => row.connectionId === id)?.scopesJson),
  };
}

export async function lookupUnifiedPairing(input: UnifiedWebsiteInput & { viaLink?: boolean }) {
  const config = requireConfig();
  const keys = codeEntryKeys(input.userId, input.source, "shared-ai-code");
  const result = await retried(() => db.$transaction(async (tx) => {
    const now = await aiDeviceNow(tx, input.now);
    const session = await loadSession(tx, input, now);
    const found = await findPending(tx, input, now, keys, undefined, { viaLink: input.viaLink === true });
    if (!found) return null;
    const { row } = found;
    const families = await Promise.all(slots(config, row).map(async (slot) => ({
      slot, candidates: await approvedCandidates(tx, slot, input, now),
    })));
    const facts = await oneClickFacts(tx, input.workspaceId, families.flatMap(({ candidates }) => candidates.map(({ row: c }) => c.id)));
    const available = config.oneClick && row.callbackUri !== null && isAuthSessionPasswordFresh(session, session.user, now);
    const view = (kind: Slot["kind"]) => families.find(({ slot }) => slot.kind === kind)?.candidates.map(({ row: c, identity }) => ({
      connectionId: c.id, scopes: identity.scopes, destinationPolicyRef: identity.destinationPolicyRef,
      oneClick: available && oneClickAllowed({
        switchOn: true, callbackRegistered: true, passwordFresh: true, allowlist: facts.allowlist,
        connections: [{ scopes: identity.scopes, baseline: facts.baseline(c.id) }],
      }),
    })) ?? [];
    // The two digits stay on the terminal; the member types them to bind.
    // The network check only warns: a member may confirm from another network.
    return {
      pairingId: row.id, clientType: row.sharedClientType, deviceLabel: row.deviceLabel,
      requestedAt: row.createdAt.toISOString(), workspaceId: input.workspaceId,
      // An unresolved network on either side never counts as the same.
      callbackRegistered: row.callbackUri !== null,
      sameNetwork: row.sourceDigest !== sourceDigestOf(null) && row.sourceDigest === sourceDigestOf(input.source),
      shared: view("shared"), business: view("business"),
    };
  }, TX), "rate_limited", isCodeEntryConflict).catch(fromSeatSecurity);
  if (!result) throw new AiDeviceError("pairing_code_invalid");
  return result;
}

export type UnifiedBindInput = UnifiedWebsiteInput & {
  pairingId: string; matchCode: string; sharedConnectionId?: string; businessConnectionId?: string; password?: string;
};

export async function bindUnifiedPairing(input: UnifiedBindInput) {
  const config = requireConfig();
  const chosen = { shared: input.sharedConnectionId, business: input.businessConnectionId };
  if (!chosen.shared && !chosen.business) throw new AiDeviceError("invalid_input");
  if (chosen.business && !config.business) throw new AiDeviceError("forbidden");
  if (chosen.shared && !SHARED_READ.bindReady()) throw new AiDeviceError("unavailable", 1);
  const confirmTime = await aiDeviceNow(db, input.now);
  await loadSession(db, input, confirmTime);
  const proof = input.password === undefined ? null : await verifyDeviceConfirmationPassword({
    userId: input.userId, authSessionId: input.authSessionId, password: input.password, stampSession: true, now: confirmTime,
  }).catch(fromSeatSecurity);
  const keys = codeEntryKeys(input.userId, input.source, "shared-ai-code");
  const bound = await retried(() => db.$transaction(async (tx) => {
    const now = await aiDeviceNow(tx, input.now);
    const session = await loadSession(tx, input, now);
    const found = await findPending(tx, input, now, keys, input.pairingId, { matchCode: input.matchCode });
    if (!found) return null;
    const { row, digest } = found;
    // Refused, not dropped: a business connection named for a pairing without
    // a loopback address binds nothing at all.
    if (chosen.business && row.callbackUri === null) throw new AiDeviceError("forbidden");
    const picked = [];
    for (const slot of slots(config, row)) {
      const id = chosen[slot.kind];
      if (!id) continue;
      const [candidate] = await approvedCandidates(tx, slot, input, now, [id]);
      if (!candidate) throw new AiDeviceError("forbidden");
      picked.push({ slot, ...candidate });
    }
    if (picked.length === 0) throw new AiDeviceError("forbidden");
    const facts = await oneClickFacts(tx, input.workspaceId, picked.map(({ row: c }) => c.id));
    // Decided here, inside the transaction, on the database clock; nothing
    // from the form decides it. Without every condition the password is needed.
    const oneClick = proof === null && oneClickAllowed({
      switchOn: config.oneClick, callbackRegistered: row.callbackUri !== null,
      passwordFresh: isAuthSessionPasswordFresh(session, session.user, now), allowlist: facts.allowlist,
      connections: picked.map(({ row: c, identity }) => ({ scopes: identity.scopes, baseline: facts.baseline(c.id) })),
    });
    if (proof === null && !oneClick) throw new AiDeviceError("password_required");
    const writeTime = await aiDeviceNow(tx, input.now);
    const deadline = Math.min(row.expiresAt.getTime(), session.expiresAt.getTime(),
      ...picked.flatMap(({ approvalDeadline, notAfter }) => [approvalDeadline.getTime(), notAfter]));
    if (writeTime.getTime() >= deadline) throw new AiDeviceError("state_conflict");
    if (proof !== null && !devicePasswordProofMatches(proof, input.userId, session.user.passwordSetAt, writeTime)) {
      throw new AiDeviceError("reauthentication_required");
    }
    const children: Partial<Record<Slot["kind"], string>> = {};
    for (const { slot, row: connection, generations } of picked) {
      const child = await tx.aiDevicePairing.create({
        data: {
          pollDigest: mintAiDeviceSecret("poll").digest, codeDigest: null, clientType: slot.clientType,
          deviceLabel: row.deviceLabel, sourceDigest: UNIFIED_CHILD_SOURCE, audience: slot.audience, status: "bound",
          boundConnectionId: connection.id, boundVersion: connection.version, ...generations,
          storageClass: row.storageClass, createdAt: row.createdAt, expiresAt: row.expiresAt,
        },
        select: { id: true },
      });
      children[slot.kind] = child.id;
    }
    // Every confirmation of a pairing with a loopback address, one click or
    // password, is handed back through the browser with a receipt.
    const receipt = row.callbackUri !== null ? mintUnifiedSecret("receipt") : null;
    const changed = await tx.aiDeviceUnifiedPairing.updateMany({
      where: { id: row.id, status: "pending", version: row.version, codeDigest: digest, expiresAt: { gt: writeTime } },
      data: {
        status: "bound", codeDigest: null, version: { increment: 1 }, oneClick, userId: input.userId, workspaceId: input.workspaceId,
        sharedPairingId: children.shared ?? null, businessPairingId: children.business ?? null,
        receiptDigest: receipt?.digest ?? null,
        receiptExpiresAt: receipt ? new Date(writeTime.getTime() + UNIFIED_RECEIPT_TTL * 1000) : null,
      },
    });
    if (changed.count !== 1) throw new AiDeviceError("state_conflict");
    for (const { slot, row: connection, identity } of picked) {
      // A password confirmation fixes what a later one click may bind again.
      if (!oneClick) {
        const scopesJson = JSON.stringify([...identity.scopes].sort());
        await tx.aiDeviceOneClickBaseline.upsert({
          where: { connectionId: connection.id },
          create: { connectionId: connection.id, scopesJson, recordedAt: writeTime },
          update: { scopesJson, recordedAt: writeTime },
        });
      }
      await writeAuditLog({
        workspaceId: identity.workspaceId, userId: identity.subjectId, actor: session.user.name, actorType: "USER",
        actionType: slot.family.audit.bound, targetType: "MemberAgentConnection", targetId: connection.id,
        summary: slot.family.audit.boundSummary,
        payload: { clientType: slot.clientType, scopes: identity.scopes, destinationPolicyRef: identity.destinationPolicyRef, unified: true, oneClick },
      }, { client: tx });
    }
    if ((await aiDeviceNow(tx, input.now)).getTime() >= deadline) throw new AiDeviceError("state_conflict");
    return {
      status: "bound" as const, oneClick,
      // Built from the stored loopback address and challenge only; carries no credential.
      ...(receipt && row.callbackUri && row.codeChallenge && {
        redirectUri: unifiedReceiptRedirect(row.callbackUri, receipt.value, row.codeChallenge),
      }),
    };
  }, TX), "rate_limited", isCodeEntryConflict).catch(fromSeatSecurity);
  if (!bound) throw new AiDeviceError("pairing_code_invalid");
  return bound;
}

export async function rejectUnifiedPairing(input: UnifiedWebsiteInput & { pairingId: string }) {
  requireConfig();
  const keys = codeEntryKeys(input.userId, input.source, "shared-ai-code");
  const rejected = await retried(() => db.$transaction(async (tx) => {
    const now = await aiDeviceNow(tx, input.now);
    const session = await loadSession(tx, input, now);
    const found = await findPending(tx, input, now, keys, input.pairingId);
    if (!found) return null;
    const changed = await tx.aiDeviceUnifiedPairing.updateMany({
      where: { id: found.row.id, status: "pending", version: found.row.version, codeDigest: found.digest },
      data: { status: "cancelled", codeDigest: null, version: { increment: 1 } },
    });
    if (changed.count !== 1) throw new AiDeviceError("state_conflict");
    await writeAuditLog({
      workspaceId: input.workspaceId, userId: input.userId, actor: session.user.name, actorType: "USER",
      actionType: "AI_DEVICE_UNIFIED_REJECTED", targetType: "AiDeviceUnifiedPairing", targetId: found.row.id,
      summary: "拒绝终端统一登录配对", payload: { clientType: found.row.sharedClientType },
    }, { client: tx });
    return { status: "cancelled" as const };
  }, TX), "rate_limited", isCodeEntryConflict).catch(fromSeatSecurity);
  if (!rejected) throw new AiDeviceError("pairing_code_invalid");
  return rejected;
}
