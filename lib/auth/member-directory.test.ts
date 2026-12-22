import { expect, it } from "vitest";
import { directoryProjection, readMemberDirectory } from "./member-directory";
import type { Prisma } from "@prisma/client";

it("discloses only masked identity and field presence", () => {
  expect(directoryProjection({memberRef:"ref",name:"张合成",email:"a@example.test",phone:"000000012",
    role:"ADMIN",status:"INVITED",title:"private",groupTag:"sensitive",rolePresetKey:null}))
    .toEqual({memberRef:"ref",nameHint:"张***",phoneHint:"12",role:"ADMIN",status:"INVITED",
      hasEmail:true,hasTitle:true,hasGroup:true,hasRolePreset:false});
});
it("denies before resolving references", async () => {
  let calls = 0;
  const tx = { $queryRaw: async () => { calls++; return [{role:"MEMBER"}]; } } as unknown as Prisma.TransactionClient;
  expect(await readMemberDirectory(tx,{workspaceId:"w",userId:"u"},{cursor:"x"})).toBeNull();
  expect(calls).toBe(1);
});

it("rejects mixed detail and pagination selectors before resolving either", async () => {
  let reads=0;
  const tx = { $queryRaw: async () => { reads++; return [{role:"ADMIN"}]; } } as unknown as Prisma.TransactionClient;
  expect(await readMemberDirectory(tx,{workspaceId:"w",userId:"u"},{memberRef:"first",cursor:"last"})).toEqual({missing:true});
  expect(reads).toBe(1);
});

it.each([{memberRef:""},{cursor:""},{memberRef:"raw"}])("never broadens an invalid selector", async input => {
  let reads=0;
  const tx = { $queryRaw: async () => ++reads===1 ? [{role:"ADMIN"}] : [] } as unknown as Prisma.TransactionClient;
  expect(await readMemberDirectory(tx,{workspaceId:"w",userId:"u"},input)).toEqual({missing:true});
  expect(reads).toBe(1);
});
