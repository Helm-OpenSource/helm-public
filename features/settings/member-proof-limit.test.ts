import { expect, it } from "vitest";
import { withProofSlot } from "./member-proof-limit";

it("bounds concurrent and committed proofs by workspace and releases failures", async () => {
  const proofs = new Map<string, { workspaceId: string }>();
  const pending = new Map<string, number>();
  const acquire = (id: string) => withProofSlot(id, proofs, pending, async () => {
    await Promise.resolve();
    proofs.set(String(proofs.size), { workspaceId: id });
  });
  const results = await Promise.allSettled(Array.from({length:129}, () => acquire("a")));
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(128);
  await expect(acquire("a")).rejects.toThrow();
  await acquire("b");
  proofs.delete("0");
  await expect(withProofSlot("a", proofs, pending, async () => { throw new Error("rollback"); })).rejects.toThrow();
  await acquire("a");
  expect(pending.size).toBe(0);
});
