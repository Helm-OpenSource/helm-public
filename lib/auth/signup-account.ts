import "server-only";
import { Prisma, type AuthEnrollment } from "@prisma/client";
import { db } from "@/lib/db";

type VerifiedEnrollment = Pick<AuthEnrollment, "email" | "phone" | "name" | "passwordHash">;

type ExistingAccount = {
  id: string;
  phone: string | null;
  phoneVerified: number | bigint;
  established: number | bigint;
};

/**
 * Create the signup account, or finish an invited one that never had a
 * password. Signup never changes an account that already has credentials.
 *
 * Callers must have verified both the email and the phone on the enrollment.
 * The row lock and the write share one transaction, so a password set by
 * another flow in the meantime is seen here instead of being replaced.
 */
export async function saveSignupAccount(enrollment: VerifiedEnrollment, title: string | null) {
  try {
    return await writeSignupAccount(enrollment, title);
  } catch (error) {
    // Another request created the account between the lookup and the insert.
    // Run again once: the lookup now finds and locks that row.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      return writeSignupAccount(enrollment, title);
    }
    throw error;
  }
}

function writeSignupAccount(enrollment: VerifiedEnrollment, title: string | null) {
  return db.$transaction(async (tx) => {
    const now = new Date();
    const phoneOwner = await tx.user.findFirst({
      where: { phone: enrollment.phone, email: { not: enrollment.email } },
      select: { id: true },
    });
    if (phoneOwner) return { status: "phone_in_use" as const };

    const [existing] = await tx.$queryRaw<ExistingAccount[]>`
      SELECT u.id, u.phone, u.phoneVerifiedAt IS NOT NULL AS phoneVerified,
        (u.passwordHash IS NOT NULL OR u.passwordSetAt IS NOT NULL
          OR EXISTS (SELECT 1 FROM AccountHold h WHERE h.userId = u.id AND h.held = 1)) AS established
      FROM User u WHERE u.email = ${enrollment.email} FOR UPDATE`;
    if (existing && (
      Number(existing.established) ||
      // A verified phone is a sign-in method in use; signup does not swap it.
      (Number(existing.phoneVerified) && existing.phone !== enrollment.phone)
    )) {
      return { status: "account_exists" as const };
    }

    const data = {
      name: enrollment.name,
      phone: enrollment.phone,
      ...(title ? { title } : {}),
      emailVerifiedAt: now,
      phoneVerifiedAt: now,
      passwordHash: enrollment.passwordHash,
      passwordSetAt: now,
      lastLoginAt: now,
    };
    if (!existing) {
      return {
        status: "saved" as const,
        user: await tx.user.create({ data: { email: enrollment.email, ...data } }),
      };
    }

    const user = await tx.user.update({ where: { id: existing.id }, data });
    // Same follow-up as the other first-password flows.
    await tx.memberActivationToken.updateMany({
      where: { userId: user.id, consumedAt: null, revokedAt: null },
      data: { revokedAt: now },
    });
    await tx.authSession.updateMany({
      where: { userId: user.id, revokedAt: null },
      data: { revokedAt: now },
    });
    return { status: "saved" as const, user };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 8000 });
}

/**
 * Take back the password this signup just wrote when the rest of signup failed
 * and left the account with no workspace to enter, so the person can start
 * signup again. Any other password stays: the stored value must still be ours.
 */
export async function releaseSignupPassword(user: { id: string; passwordHash: string | null }) {
  await db.$executeRaw`
    UPDATE User SET passwordHash = NULL, passwordSetAt = NULL, updatedAt = UTC_TIMESTAMP(3)
    WHERE id = ${user.id} AND BINARY passwordHash = ${user.passwordHash}
      AND NOT EXISTS (SELECT 1 FROM Membership m WHERE m.userId = User.id AND m.status <> 'INACTIVE')`;
}
