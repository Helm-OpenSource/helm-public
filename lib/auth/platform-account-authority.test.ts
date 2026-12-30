import {expect,it,vi} from "vitest";
import type {Prisma} from "@prisma/client";
import {canManageAccounts,registerAccountPolicy} from "./platform-account-authority";
const actor={sessionId:"s",workspaceId:"platform",membershipId:"m",userId:"u"};
const allowed=vi.fn(async()=>true);
registerAccountPolicy({workspace:()=>"platform",allowed});
const member={status:"ACTIVE",workspace:{status:"ACTIVE"},userId:"u",workspaceId:"platform",accessScope:null,role:"OWNER"};
const session={providerType:"PASSWORD",userId:"u",activeWorkspaceId:"platform",expiresAt:new Date(1000),revokedAt:null};
const client=(m={},s={})=>({
  membership:{findUnique:async()=>({...member,...m})},authSession:{findUnique:async()=>({...session,...s})},
  $queryRaw:async()=>[{now:new Date(500)}],
}) as unknown as Prisma.TransactionClient;
it("requires the pinned workspace, active role, current session and live grant together",async()=>{
  for (const role of ["OWNER","ADMIN"]) expect(await canManageAccounts(client({role}),actor)).toBe(true);
  for (const changed of [{role:"MEMBER"},{role:"BILLING_ADMIN"},{workspaceId:"other"},{userId:"other"},
    {status:"INACTIVE"},{status:"INVITED"},{accessScope:"limited"},{workspace:{status:"SUSPENDED"}}])
    expect(await canManageAccounts(client(changed),actor)).toBe(false);
  for(const changed of [{revokedAt:new Date()},{expiresAt:new Date(500)},{activeWorkspaceId:"other"},{userId:"other"}])
    expect(await canManageAccounts(client({},changed),actor)).toBe(false);
  expect(await canManageAccounts(client(),{...actor,workspaceId:"other"})).toBe(false);
  allowed.mockResolvedValueOnce(false);
  expect(await canManageAccounts(client(),actor)).toBe(false);
});
