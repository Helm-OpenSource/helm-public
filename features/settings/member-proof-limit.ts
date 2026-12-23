// Reserve before the database confirmation. Only committed proofs are readable.
export async function withProofSlot<T>(
  workspaceId: string,
  proofs: ReadonlyMap<string, { workspaceId: string }>,
  pending: Map<string, number>,
  confirm: () => Promise<T>,
) {
  let used = pending.get(workspaceId) ?? 0;
  for (const proof of proofs.values()) if (proof.workspaceId === workspaceId) used++;
  if (used >= 128) throw new Error("credential_unavailable");
  pending.set(workspaceId, (pending.get(workspaceId) ?? 0) + 1);
  try {
    return await confirm();
  } finally {
    const remaining = pending.get(workspaceId)! - 1;
    if (remaining) pending.set(workspaceId, remaining);
    else pending.delete(workspaceId);
  }
}
