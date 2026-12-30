import "server-only";
import { Prisma, type AuthEnrollment, type User } from "@prisma/client";
import { db } from "@/lib/db";

/** `verifiedPhone` is null when signup did not verify a phone. */
type VerifiedSignup = Pick<AuthEnrollment, "email" | "name" | "passwordHash"> & { verifiedPhone: string | null };

// What signup writes besides the password, as it was before that write.
const restorable = ["name", "title", "phone", "emailVerifiedAt", "phoneVerifiedAt", "lastLoginAt"] as const;
type Previous = Pick<User, (typeof restorable)[number]>;
type ExistingAccount = Previous & { id: string; established: number | bigint };

/**
 * Create the signup account, or finish an invited one that never had a
 * password. Signup never changes an account that already has credentials.
 *
 * Callers must have verified the email, and the phone if they pass one. Without
 * a verified phone, the account keeps the phone it has, or none.
 * The row lock and the write share one transaction, so a password set by
 * another flow in the meantime is seen here instead of being replaced.
 */
export async function saveSignupAccount(signup: VerifiedSignup, title: string | null) {
  try {
    return await writeSignupAccount(signup, title);
  } catch (error) {
    // Another request created the account between the lookup and the insert.
    // Run again once: the lookup now finds and locks that row.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      return writeSignupAccount(signup, title);
    }
    throw error;
  }
}

function writeSignupAccount(signup: VerifiedSignup, title: string | null) {
  const { verifiedPhone } = signup;
  return db.$transaction(async (tx) => {
    const now = new Date();
    const phoneOwner = verifiedPhone && await tx.user.findFirst({
      where: { phone: verifiedPhone, email: { not: signup.email } },
      select: { id: true },
    });
    if (phoneOwner) return { status: "phone_in_use" as const };

    const [existing] = await tx.$queryRaw<ExistingAccount[]>`
      SELECT u.id, u.name, u.title, u.phone, u.emailVerifiedAt, u.phoneVerifiedAt, u.lastLoginAt,
        (u.passwordHash IS NOT NULL OR u.passwordSetAt IS NOT NULL
          OR EXISTS (SELECT 1 FROM AccountHold h WHERE h.userId = u.id AND h.held = 1)) AS established
      FROM User u WHERE u.email = ${signup.email} FOR UPDATE`;
    if (existing && (
      Number(existing.established) ||
      // Signup does not change the phone of an account in use, whether the phone
      // was verified or the account has signed in without a password.
      (verifiedPhone && (existing.phoneVerifiedAt || existing.lastLoginAt) && existing.phone !== verifiedPhone)
    )) {
      return { status: "account_exists" as const };
    }

    const profile = {
      name: signup.name,
      ...(title ? { title } : {}),
      emailVerifiedAt: now,
      ...(verifiedPhone ? { phone: verifiedPhone, phoneVerifiedAt: now } : {}),
      lastLoginAt: now,
    };
    if (!existing) {
      return {
        status: "saved" as const,
        user: await tx.user.create({
          data: { email: signup.email, ...profile, passwordHash: signup.passwordHash, passwordSetAt: now },
        }),
        previous: {
          name: signup.name, title: null, phone: null,
          emailVerifiedAt: null, phoneVerifiedAt: null, lastLoginAt: null,
        } satisfies Previous,
      };
    }

    const user = await tx.user.update({
      where: { id: existing.id },
      data: { ...profile, passwordHash: signup.passwordHash, passwordSetAt: now },
    });
    // Same follow-up as the other first-password flows.
    await tx.memberActivationToken.updateMany({
      where: { userId: user.id, consumedAt: null, revokedAt: null },
      data: { revokedAt: now },
    });
    await tx.authSession.updateMany({
      where: { userId: user.id, revokedAt: null },
      data: { revokedAt: now },
    });
    return { status: "saved" as const, user, previous: existing satisfies Previous };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 8000 });
}

/**
 * Take back what this signup just wrote when the rest of signup failed and left
 * the account with no workspace to enter, so the person can start signup again,
 * with another phone too. Nothing changes unless the stored password is still
 * ours, and a field another flow has changed since keeps its new value. Revoked
 * activation links and sessions stay revoked.
 */
export async function releaseSignupAccount(saved: { user: User; previous: Previous }) {
  try {
    await restoreAccount(saved, saved.previous);
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002" &&
        String(error.meta?.target ?? "").includes("phone"))) throw error;
    // Another account took the earlier phone in the meantime. Signup only
    // replaces a phone that was never verified, so leave the account without one.
    await restoreAccount(saved, { ...saved.previous, phone: null, phoneVerifiedAt: null });
  }
}

async function restoreAccount({ user }: { user: User }, previous: Previous) {
  await db.$transaction(async (tx) => {
    const [held] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM User WHERE id = ${user.id} AND BINARY passwordHash = ${user.passwordHash} FOR UPDATE`;
    if (!held || await tx.membership.count({ where: { userId: user.id, status: { not: "INACTIVE" } } })) return;
    const current = await tx.user.findUniqueOrThrow({ where: { id: user.id } });
    const unchanged = restorable.filter((field) => current[field]?.valueOf() === user[field]?.valueOf());
    await tx.user.update({
      where: { id: user.id },
      data: {
        ...Object.fromEntries(unchanged.map((field) => [field, previous[field]])),
        passwordHash: null,
        passwordSetAt: null,
      },
    });
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 8000 });
}
