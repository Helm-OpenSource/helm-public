import "server-only";
import { cookies } from "next/headers";
import { getCurrentBusinessActionConfirmationSessionOrNull, getCurrentWorkspaceSessionOrNull } from "@/lib/auth/session";
import { resolveTrustedPublicOrigin } from "@/lib/auth/trusted-public-origin";
import { db } from "@/lib/db";
import { resolveUiLocale } from "@/lib/i18n/config";
import { devicePasswordProofMatches, SeatDeviceAuthError, verifyDeviceConfirmationPassword } from "@/lib/seat-device/store-authorize";
import { isOperationalHelmReservedWorkspace } from "@/lib/workspace-reserved";
import { findPlatformFinanceActorInTransaction } from "../bank-receipts/bank-receipts";
import type { PriceReauthentication } from "./price-page";
import { pricePageGateOpen, type PricePageDeps, type PricePageSession } from "./price-page-http";

/**
 * The app's wiring for the approved-price page: the cookie session, the global client and the shared password primitive. Kept apart
 * from price-page-http.ts so the billing MySQL tests never load the app's client.
 */
export async function resolvePricePageSession(): Promise<PricePageSession | null> {
  const session = await getCurrentWorkspaceSessionOrNull();
  if (!session) return null;
  return { authSessionId: session.authSessionId, userId: session.user.id, workspaceId: session.workspace.id,
    reserved: isOperationalHelmReservedWorkspace(session.workspace) };
}

const PASSWORD_REFUSALS = new Set(["password_invalid", "rate_limited", "reauthentication_required"]);

/**
 * Approval step-up: only a PASSWORD session that is the same session, user and workspace the request resolved, and only the
 * session user's own password. A wrong password counts against the account's login limit (the shared primitive's lock), which is
 * why the service calls this last, after every read-only refusal.
 */
export function pricePageReauthenticator(session: PricePageSession, password: string | null,
  onRetryAfter: (seconds: number) => void): PriceReauthentication {
  return async () => {
    if (password === null) return "reauthentication_required";
    const current = await getCurrentBusinessActionConfirmationSessionOrNull();
    if (!current || current.authSessionId !== session.authSessionId || current.userId !== session.userId ||
        current.workspaceId !== session.workspaceId) return "reauthentication_required";
    let proof;
    try {
      // A price approval's password is its own: it does not stamp the session for a passwordless terminal sign-in.
      proof = await verifyDeviceConfirmationPassword({ userId: session.userId, authSessionId: session.authSessionId, password, stampSession: false });
    } catch (error) {
      if (error instanceof SeatDeviceAuthError && PASSWORD_REFUSALS.has(error.code)) {
        if (error.retryAfterSeconds) onRetryAfter(error.retryAfterSeconds);
        return error.code as "password_invalid" | "rate_limited" | "reauthentication_required";
      }
      throw error;
    }
    // Re-read after the check: a password changed meanwhile invalidates the proof.
    const user = await db.user.findUnique({ where: { id: session.userId }, select: { passwordSetAt: true } });
    return user && devicePasswordProofMatches(proof, session.userId, user.passwordSetAt, new Date()) ? "verified" : "reauthentication_required";
  };
}

export function pricePageDeps(): PricePageDeps {
  return { client: db, publicOrigin: () => resolveTrustedPublicOrigin(process.env), resolveSession: resolvePricePageSession,
    reauthenticator: pricePageReauthenticator };
}

/** The page's viewer: null (the page answers 404) while the gate is closed, signed out, or outside the reserved workspace. */
export async function pricePageViewer(): Promise<PricePageSession | null> {
  if (!pricePageGateOpen()) return null;
  const session = await resolvePricePageSession();
  return session?.reserved ? session : null;
}

/** Page metadata. The title names the feature, so it is set only for a viewer who gets the page and not on the 404. */
export async function pricePageMetadata(title: (english: boolean) => string) {
  const hidden = { robots: { index: false, follow: false }, referrer: "no-referrer" as const };
  return (await pricePageViewer()) ? { title: `${title(await pricePageEnglish())} | Helm`, ...hidden } : hidden;
}

/** Whether the viewer holds an active checker grant (only to decide which controls to show; the service decides again). */
export function pricePageIsChecker(userId: string) {
  return db.$transaction(async tx => !!(await findPlatformFinanceActorInTransaction(tx, userId, ["checker"])));
}

export async function pricePageEnglish() {
  return resolveUiLocale((await cookies()).get("helm-ui-locale")?.value) === "en-US";
}

/** Database time in ms: the pages flag "start passed" on the clock the approval transaction judges by. */
export async function pricePageNow() {
  const [{ now }] = await db.$queryRaw<Array<{ now: Date }>>`SELECT UTC_TIMESTAMP(3) AS now`;
  return now.getTime();
}
