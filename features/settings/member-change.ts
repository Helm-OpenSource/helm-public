import type { Membership, Prisma, WorkspaceRole } from "@prisma/client";
import { db } from "@/lib/db";
import { isWriteConflictError } from "@/lib/db/conflict-aware-write";
import { mayManageMember } from "@/lib/auth/member-authority";

class MemberChangeRefused extends Error {}

/** Reads the caller's current role in the writing transaction; `target` must come from the same transaction. */
export async function requireMemberChange(tx: Prisma.TransactionClient, actor: { workspaceId: string; userId: string },
  target: Pick<Membership, "userId" | "role"> | null, nextRole?: WorkspaceRole) {
  const me = await tx.membership.findUnique({ where: { workspaceId_userId: actor } });
  if (!mayManageMember(me, target, nextRole)) throw new MemberChangeRefused();
}

/** The same check for a member that already exists, returning the row it was made on. */
export async function requireManageableMember(tx: Prisma.TransactionClient, actor: { workspaceId: string; userId: string },
  membershipId: string, nextRole?: WorkspaceRole) {
  const target = await tx.membership.findUniqueOrThrow({ where: { id: membershipId, workspaceId: actor.workspaceId } });
  await requireMemberChange(tx, actor, target, nextRole);
  return target;
}

/** Read by field: a packaged build can hold a second Prisma runtime, where `instanceof` does not match. */
const known = (error: unknown) => (error && typeof error === "object" ? error : {}) as { code?: unknown; meta?: { code?: unknown } };
/** A deadlock in a raw query keeps its MySQL number in `meta`; the shared check reads only the code and the message. */
const isMemberConflict = (error: unknown) => isWriteConflictError(error) ||
  (known(error).code === "P2010" && String(known(error).meta?.code) === "1213");

/** What to tell the caller about a transaction that did not report success; null for an unexpected error. */
export function memberChangeFailure(error: unknown, english: boolean) {
  // The transaction ran out of time: the change may or may not have been saved, so it is neither failed nor retried.
  if (known(error).code === "P2028") {
    return { ok: false as const, error: english
      ? "Result unconfirmed. Refresh and check before trying again." : "结果未确认，请刷新核对后再操作。" };
  }
  if (isMemberConflict(error)) {
    return { ok: false as const, error: english ? "Member details changed. Refresh and retry." : "成员资料已变化，请刷新后重试。" };
  }
  return null;
}

/** Serializable keeps the roles checked inside `work` locked until its writes commit. */
export async function changeMember<T>(english: boolean, work: (tx: Prisma.TransactionClient) => Promise<T>) {
  try {
    return { ok: true as const, value: await db.$transaction(work, { isolationLevel: "Serializable" }) };
  } catch (error) {
    if (error instanceof MemberChangeRefused) {
      return { ok: false as const, error: english
        ? "You cannot change your own role, or manage or assign a role above your own."
        : "不能修改自己的角色，也不能管理或授予高于自己的角色。" };
    }
    const failure = memberChangeFailure(error, english);
    if (failure) return failure;
    throw error;
  }
}
