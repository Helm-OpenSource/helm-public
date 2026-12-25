import "server-only";
import { createHmac } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { AUTH_SESSION_PROVIDER_TYPES as providers } from "./provider-seam";
import { isWorkspaceAllowedForDeployment } from "./deployment-entry";

const accepted = new Set<string>([providers.PASSWORD, providers.VERIFIED_SIGNUP, providers.PHONE_CODE]);

// The host supplies the session selected by getSessionId(), never an ID from
// a request body. Keep the phone and the session key hash inside Core.
export async function personalOpeningContext(
  tx: Prisma.TransactionClient,
  id: string,
  terms: { version: string; sha256: string; expiresAt: number },
  lock: boolean,
) {
  if ("$transaction" in tx) throw new Error("Transaction required");
  const rows = await tx.$queryRawUnsafe<Array<{
    userId: string; activeWorkspaceId: string; sessionKeyHash: string; providerType: string;
    phone: string | null; phoneVerifiedAt: Date | null; slug: string; systemKey: string | null;
  }>>(
    "SELECT s.userId,s.activeWorkspaceId,s.sessionKeyHash,s.providerType,u.phone,u.phoneVerifiedAt,w.slug,w.systemKey " +
    "FROM AuthSession s JOIN User u ON u.id=s.userId JOIN Workspace w ON w.id=s.activeWorkspaceId " +
    "JOIN Membership m ON m.workspaceId=w.id AND m.userId=u.id " +
    "WHERE s.id=? AND s.revokedAt IS NULL AND s.expiresAt>UTC_TIMESTAMP(3) " +
    "AND m.status='ACTIVE' AND (m.accessScope IS NULL OR m.accessScope='') AND w.status='ACTIVE'" +
    (lock ? " FOR UPDATE" : ""), id,
  );
  const row = rows[0];
  if (rows.length !== 1 || !accepted.has(row.providerType) || !isWorkspaceAllowedForDeployment(row)) {
    return { error: "login_required" } as const;
  }
  if (!row.phone || !row.phoneVerifiedAt) return { error: "phone_verification_required" } as const;
  const proof = createHmac("sha256", row.sessionKeyHash).update(JSON.stringify([
    "personal-opening-v1", id, row.activeWorkspaceId, row.userId, row.phone,
    row.phoneVerifiedAt.getTime(), terms.version, terms.sha256, terms.expiresAt,
  ])).digest("hex");
  return { userId: row.userId, proof } as const;
}
