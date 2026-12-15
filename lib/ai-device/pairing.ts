import "server-only";

import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { runWithWriteConflictRetry } from "@/lib/db/conflict-aware-write";
import { normalizeDeviceLabel, type MemberMcpClientType } from "@/lib/member-mcp/contract";
import {
  formatSeatDevicePairingCode,
  generateSeatDevicePairingCode,
  hashSeatDevicePairingCode,
  seatDeviceSourceBucket,
} from "@/lib/seat-device/contract";
import {
  AI_DEVICE_PAIR_TTL,
  AI_DEVICE_POLL_INTERVAL,
  digestAiDeviceSecret,
  mintAiDeviceSecret,
  readAiDeviceConfig,
} from "./device-contract";

export class AiDeviceError extends Error {
  constructor(readonly code: "disabled" | "invalid_input" | "rate_limited" | "state_conflict" | "unavailable"
    | "forbidden" | "pairing_code_invalid" | "password_invalid" | "reauthentication_required", readonly retryAfter?: number) {
    super(code);
  }
}

const TX = { isolationLevel: Prisma.TransactionIsolationLevel.Serializable } as const;
const retries = { maxAttempts: 8, retryDelayMs: 50 } as const;
const MAX_REQUESTS_PER_BUCKET = 10;
const MAX_REQUESTS_GLOBAL = 300;

type PairingInput = { deviceLabel: string; source: string | null; now?: Date };

export async function requestAiDevicePairing(input: PairingInput & { clientType: MemberMcpClientType }) {
  const config = readAiDeviceConfig();
  if (!config) throw new AiDeviceError("disabled");
  return createDevicePairing(config, () => mintAiDeviceSecret("poll"), input);
}

// Every credential family pairs through this table and shares its request
// budget; the audience and client type written here fix the family, and each
// family's bind and claim require both to match.
export async function createDevicePairing(
  config: { audience: string; verificationUri: string },
  mintPoll: () => { value: string; digest: string },
  input: PairingInput & { clientType: string },
) {
  const label = normalizeDeviceLabel(input.deviceLabel);
  if (!label) throw new AiDeviceError("invalid_input");
  const now = input.now ?? new Date();
  const expiresAt = new Date(now.getTime() + AI_DEVICE_PAIR_TTL * 1000);
  const bucket = (input.source && seatDeviceSourceBucket(input.source)) || "unknown";
  const sourceDigest = digestAiDeviceSecret(`ai-device-source:${bucket}`);
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateSeatDevicePairingCode();
    const polling = mintPoll();
    try {
      await runWithWriteConflictRetry(() => db.$transaction(async (tx) => {
        // Retain spent rows until expiry so cancellation cannot evade the
        // budget. The indexed expiry window also bounds retained rows.
        await tx.aiDevicePairing.deleteMany({ where: { expiresAt: { lte: now } } });
        const sourceCount = await tx.aiDevicePairing.count({ where: { sourceDigest } });
        const totalCount = await tx.aiDevicePairing.count();
        if (sourceCount >= MAX_REQUESTS_PER_BUCKET || totalCount >= MAX_REQUESTS_GLOBAL) {
          const oldest = await tx.aiDevicePairing.findFirst({
            where: sourceCount >= MAX_REQUESTS_PER_BUCKET ? { sourceDigest } : {},
            orderBy: { expiresAt: "asc" },
            select: { expiresAt: true },
          });
          throw new AiDeviceError("rate_limited", Math.max(1, Math.ceil(((oldest?.expiresAt ?? expiresAt).getTime() - now.getTime()) / 1000)));
        }
        await tx.aiDevicePairing.create({
          data: {
            pollDigest: polling.digest,
            codeDigest: hashSeatDevicePairingCode(code),
            clientType: input.clientType,
            deviceLabel: label,
            sourceDigest,
            audience: config.audience,
            status: "pending",
            createdAt: now,
            expiresAt,
          },
        });
      }, TX), retries);
      return {
        userCode: formatSeatDevicePairingCode(code),
        pollSecret: polling.value,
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

export async function cancelAiDevicePairing(pollSecret: string, now = new Date()) {
  return runWithWriteConflictRetry(() => db.$transaction(async (tx) => {
    const row = await tx.aiDevicePairing.findUnique({
      where: { pollDigest: digestAiDeviceSecret(pollSecret) },
      select: { id: true, status: true, version: true, expiresAt: true },
    });
    if (!row || row.expiresAt <= now) return { status: "expired" } as const;
    if (row.status === "claimed") return { status: "claimed" } as const;
    if (row.status === "cancelled") return { status: "cancelled" } as const;
    if (row.status !== "pending" && row.status !== "bound") return { status: "expired" } as const;
    const changed = await tx.aiDevicePairing.updateMany({
      where: { id: row.id, version: row.version, status: row.status, expiresAt: { gt: now } },
      data: { status: "cancelled", codeDigest: null, version: { increment: 1 } },
    });
    if (changed.count !== 1) throw new AiDeviceError("state_conflict");
    return { status: "cancelled" } as const;
  }, TX), retries);
}
