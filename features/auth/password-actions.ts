"use server";
import { db } from "@/lib/db";
import { resolveReset } from "@/lib/auth/managed-reset";
import { z } from "zod";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import { changeMemberPassword, passwordCommand, type PasswordCommand } from "@/lib/auth/password-management";

export async function changePasswordAction(input: PasswordCommand) {
  const parsed = passwordCommand.safeParse(input);
  if (!parsed.success) return { ok: false as const };
  const session = await getCurrentWorkspaceSession();
  try {
    return await changeMemberPassword({ userId: session.user.id, sessionId: session.authSessionId, workspaceId: session.workspace.id }, parsed.data);
  } catch {
    // No database error, identifier, password or hash is returned or logged.
    return { ok: false as const };
  }
}

export async function checkResetAction(input: { membershipId: string } | { email: string }) {
  try {
    const lookup = z.union([
      z.object({ membershipId: z.string().min(1).max(191) }).strict(),
      z.object({ email: z.string().trim().max(191).email() }).strict(),
    ]).safeParse(input);
    if (!lookup.success) return { ok: false as const, reason: "invalid" as const };
    const session = await getCurrentWorkspaceSession();
    return await db.$transaction(async tx => {
      const result = await resolveReset(tx, {
        userId: session.user.id, sessionId: session.authSessionId, workspaceId: session.workspace.id,
      }, lookup.data);
      if (!result.ok) return result;
      return { ok: true as const, membershipId: result.target.id, email: result.target.user.email, cross: result.cross };
    }, { isolationLevel: "RepeatableRead" });
  } catch {
    return { ok: false as const, reason: "unavailable" as const };
  }
}
