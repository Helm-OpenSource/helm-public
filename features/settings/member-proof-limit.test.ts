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

it("refuses unbound credential operations and isolates the website from the executor", async () => {
  const core = await import("./member-private");
  const web = {userId:"u",workspaceId:"w",authSessionId:"s"};
  const tx = {} as import("@prisma/client").Prisma.TransactionClient;
  const execute = () => core.applyCredential(tx,"ref","target","action",()=>{});
  await expect(core.authorizeCredential(web,"ref",{})).rejects.toThrow("credential_unavailable");
  await expect(core.claimCredential(web,"ref")).rejects.toThrow("credential_unavailable");
  let reads=0;
  const reject=async():Promise<never>=>{reads++;throw new Error("isolated");};
  const store={put:reject,takeProof:reject,deliver:reject,takeDelivery:reject};
  const close=core.registerMemberWebsiteHandoff(store);
  try {
    expect(()=>core.registerMemberWebsiteHandoff(store)).toThrow();
    await expect(execute()).rejects.toThrow("credential_unavailable");
    expect(reads).toBe(0);
    await expect(core.withMemberHandoff(store,execute)).rejects.toThrow("isolated");
    expect(reads).toBe(1);
  } finally { close(); }
  await expect(execute()).rejects.toThrow("credential_unavailable");
});
