import { AUTH_SESSION_PROVIDER_TYPES } from "@/lib/auth/provider-seam";

/** Same window as the in-memory password proof of device confirmation (600 seconds). */
export const AUTH_SESSION_PASSWORD_FRESHNESS_SECONDS = 600;

type StampedSession = {
  providerType: string | null;
  revokedAt: Date | null;
  expiresAt: Date;
  passwordVerifiedAt: Date | null;
  passwordSetAt: Date | null;
};

/**
 * Whether the session's holder typed the current password within the window. Pure: the caller reads the session
 * and the user's current passwordSetAt in the same transaction and passes the database clock as `now`.
 *
 * All of these must hold, otherwise the answer is false (ask for the password):
 * - the session is a live PASSWORD session;
 * - it carries a stamp, written only by password login or a successful password re-check (rotation copies it);
 * - the stamp is no older than the window and not in the future;
 * - the stamp's password generation equals the user's current passwordSetAt to the millisecond. Any password
 *   change writes a new passwordSetAt, so a stamp from before it no longer counts, even on a session the change
 *   left alive. Null equals null only for an account whose password was never stamped with a set time.
 */
export function isAuthSessionPasswordFresh(
  session: StampedSession,
  user: { passwordSetAt: Date | null },
  now: Date,
  windowSeconds: number = AUTH_SESSION_PASSWORD_FRESHNESS_SECONDS,
) {
  if (session.providerType !== AUTH_SESSION_PROVIDER_TYPES.PASSWORD) return false;
  if (session.revokedAt || session.expiresAt.getTime() <= now.getTime()) return false;
  if (!session.passwordVerifiedAt) return false;
  const age = now.getTime() - session.passwordVerifiedAt.getTime();
  if (!(age >= 0 && age <= windowSeconds * 1000)) return false;
  return (session.passwordSetAt?.getTime() ?? null) === (user.passwordSetAt?.getTime() ?? null);
}
