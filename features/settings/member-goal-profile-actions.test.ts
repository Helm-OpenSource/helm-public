import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  requireCurrentUser: vi.fn(),
  getCurrentWorkspace: vi.fn(),
  getCurrentMembership: vi.fn(),
  canManageWorkspaceMembers: vi.fn(),
  getMembershipManagementDeniedMessage: vi.fn(),
  findFirstMembershipWithExistingUser: vi.fn(),
  findUniqueMembership: vi.fn(),
  updateMembership: vi.fn(),
  writeAuditLog: vi.fn(),
  revalidatePath: vi.fn(),
  cookies: vi.fn(),
  setActiveWorkspace: vi.fn(),
  ensureWorkspaceCommercialFoundation: vi.fn(),
}));

vi.mock("next/cache", () => ({
  revalidatePath: mocks.revalidatePath,
}));

vi.mock("next/headers", () => ({
  cookies: mocks.cookies,
}));

vi.mock("@/lib/auth/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/session")>();
  return {
    ...actual,
    requireCurrentUser: mocks.requireCurrentUser,
    getCurrentWorkspace: mocks.getCurrentWorkspace,
    getCurrentMembership: mocks.getCurrentMembership,
    setActiveWorkspace: mocks.setActiveWorkspace,
  };
});

vi.mock("@/lib/auth/settings-governance", () => ({
  canManageWorkspaceMembers: mocks.canManageWorkspaceMembers,
  canManageWorkspaceOperationalControls: vi.fn(),
  canManageWorkspacePolicies: vi.fn(),
  canManageWorkspaceSetup: vi.fn(),
  getMembershipManagementDeniedMessage: mocks.getMembershipManagementDeniedMessage,
  getWorkspaceGovernanceDeniedMessage: vi.fn(),
}));

vi.mock("@/lib/auth/membership-with-user", () => ({
  findFirstMembershipWithExistingUser: mocks.findFirstMembershipWithExistingUser,
}));

vi.mock("@/lib/db", () => ({
  db: {
    $transaction: mocks.transaction,
    membership: {
      findUnique: mocks.findUniqueMembership,
      update: mocks.updateMembership,
    },
  },
}));

vi.mock("@/lib/audit", () => ({
  writeAuditLog: mocks.writeAuditLog,
}));

vi.mock("@/lib/billing/foundation", () => ({
  ensureWorkspaceCommercialFoundation: mocks.ensureWorkspaceCommercialFoundation,
}));

import {
  updateMemberBasicsAction,
  transferOrganizationOwnershipAction,
  createOrganizationAction,
  switchOrganizationAction,
  updateOrganizationMemberGoalProfileAction,
} from "@/features/settings/actions";

describe("updateOrganizationMemberGoalProfileAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireCurrentUser.mockResolvedValue({ id: "user_1", name: "Admin" });
    mocks.getCurrentWorkspace.mockResolvedValue({ id: "ws_1", defaultLocale: "zh-CN" });
    mocks.getCurrentMembership.mockResolvedValue({ id: "m-admin", role: "OWNER", userId: "user_1" });
    mocks.canManageWorkspaceMembers.mockReturnValue(true);
    mocks.getMembershipManagementDeniedMessage.mockReturnValue("denied");
    mocks.findFirstMembershipWithExistingUser.mockResolvedValue({
      id: "m-target",
      workspaceId: "ws_1",
      user: {
        id: "user_2",
        email: "member@example.com",
      },
    });
    mocks.transaction.mockImplementation(work => work({ membership: {
      findUnique: async () => ({ userId: "user_1", role: "OWNER", status: "ACTIVE", accessScope: null }),
      findUniqueOrThrow: async () => ({ id: "m-target", userId: "user_2", role: "MEMBER" }),
      update: mocks.updateMembership,
    } }));
    mocks.updateMembership.mockResolvedValue({
      id: "m-target",
      goalTitle: "目标A",
      goalDescription: "描述A",
      goalItemsJson: JSON.stringify(["条目1"]),
      jobResponsibilities: "职责A",
    });
    mocks.writeAuditLog.mockResolvedValue(undefined);
    mocks.findUniqueMembership.mockResolvedValue({
      id: "m-target",
      workspaceId: "ws_2",
      status: "ACTIVE",
      workspace: { id: "ws_2", defaultLocale: "zh-CN" },
    });
    mocks.cookies.mockResolvedValue({ set: vi.fn() });
    mocks.setActiveWorkspace.mockResolvedValue(undefined);
    mocks.ensureWorkspaceCommercialFoundation.mockResolvedValue(undefined);
  });

  it("rejects caller without member management permission", async () => {
    mocks.canManageWorkspaceMembers.mockReturnValue(false);

    const result = await updateOrganizationMemberGoalProfileAction({
      membershipId: "m-target",
      goalTitle: "目标A",
      goalDescription: "描述A",
      goalItems: ["条目1"],
      jobResponsibilities: "职责A",
    });

    expect(result).toEqual({ ok: false, error: "denied" });
    expect(mocks.updateMembership).not.toHaveBeenCalled();
  });

  it("rejects membership outside current workspace", async () => {
    mocks.findFirstMembershipWithExistingUser.mockResolvedValue(null);

    const result = await updateOrganizationMemberGoalProfileAction({
      membershipId: "m-target",
      goalTitle: "目标A",
      goalDescription: "描述A",
      goalItems: ["条目1"],
      jobResponsibilities: "职责A",
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("没有找到该团队成员");
    expect(mocks.updateMembership).not.toHaveBeenCalled();
  });

  it("saves goal profile and supports clearing all fields", async () => {
    const result = await updateOrganizationMemberGoalProfileAction({
      membershipId: "m-target",
      goalTitle: "目标A",
      goalDescription: "描述A",
      goalItems: ["条目1", "条目2"],
      jobResponsibilities: "职责A",
    });

    expect(result.ok).toBe(true);
    expect(mocks.updateMembership).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "m-target" },
        data: expect.objectContaining({
          goalTitle: "目标A",
          goalDescription: "描述A",
          goalItemsJson: JSON.stringify(["条目1", "条目2"]),
          jobResponsibilities: "职责A",
        }),
      }),
    );

    await updateOrganizationMemberGoalProfileAction({
      membershipId: "m-target",
      goalTitle: "",
      goalDescription: "",
      goalItems: [],
      jobResponsibilities: "",
    });

    expect(mocks.updateMembership).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          goalTitle: null,
          goalDescription: null,
          goalItemsJson: null,
          jobResponsibilities: null,
        }),
      }),
    );
    expect(mocks.writeAuditLog).toHaveBeenCalled();
  });

  it("rejects invalid goal items payload", async () => {
    const result = await updateOrganizationMemberGoalProfileAction({
      membershipId: "m-target",
      goalTitle: "目标A",
      goalDescription: "描述A",
      goalItems: [""],
      jobResponsibilities: "职责A",
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("参数错误");
    expect(mocks.updateMembership).not.toHaveBeenCalled();
  });

  it("localizes invalid workspace switch input from current workspace locale", async () => {
    const result = await switchOrganizationAction({ workspaceId: "" });

    expect(result).toEqual({ ok: false, error: "工作区参数无效" });
    expect(mocks.findUniqueMembership).not.toHaveBeenCalled();
    expect(mocks.setActiveWorkspace).not.toHaveBeenCalled();
  });

  it("localizes unavailable workspace switch target from current workspace locale", async () => {
    mocks.findUniqueMembership.mockResolvedValue(null);

    const result = await switchOrganizationAction({ workspaceId: "ws_2" });

    expect(result).toEqual({ ok: false, error: "当前无法切换到该工作区" });
    expect(mocks.setActiveWorkspace).not.toHaveBeenCalled();
  });
});

describe("governed organization creation", () => {
  it("refuses direct server action before workspace or identity reads", async () => {
    vi.clearAllMocks(); vi.stubEnv("HELM_ORGANIZATION_CREATION_MODE", "governed");
    try {
      expect((await createOrganizationAction({ name: "Synthetic organization" })).ok).toBe(false);
      expect(mocks.requireCurrentUser).not.toHaveBeenCalled();
      expect(mocks.getCurrentWorkspace).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });
});

describe("member editor transactions", () => {
  const expected = {name:"Test", email:"test@example.com", role:"MEMBER" as const, groupTag:"",title:""};
  const edit = {...expected, expected, membershipId:"target", groupTag:"A", title:"Agent", name:"New"};
  const target = {id:"target", userId:"u2",role:"MEMBER",status:"ACTIVE",user:{id:"u2",name:"Test",email:expected.email}};
  const actor = {id:"admin",userId:"u1",role:"ADMIN",status:"ACTIVE",accessScope:null};
  const owner = {id:"owner",userId:"u1",role:"OWNER",status:"ACTIVE",accessScope:null};
  const transfer = {membershipId:"target",ownerId:"owner"};
  const tx = {
    membership:{findUnique:vi.fn(),findFirst:vi.fn(),findMany:vi.fn(),count:vi.fn(),update:vi.fn()},
    user:{update:vi.fn()}, authSession:{updateMany:vi.fn()},
  };
  beforeEach(()=>{
    vi.clearAllMocks();
    mocks.requireCurrentUser.mockResolvedValue({id:"u1",name:"Admin"});
    mocks.getCurrentWorkspace.mockResolvedValue({id:"ws"});
    mocks.canManageWorkspaceMembers.mockReturnValue(true);
    mocks.transaction.mockImplementation(fn=>fn(tx));
    tx.membership.findUnique.mockResolvedValue(actor);
    tx.membership.findFirst.mockResolvedValue(target);
    tx.membership.findMany.mockResolvedValue([owner]);
    tx.membership.count.mockResolvedValue(1);
  });
  it("writes identity, membership and audit together without overwriting goals",async()=>{
    expect(await updateMemberBasicsAction({...edit,email:"new@example.org"})).toEqual({ok:true});
    expect(tx.user.update).toHaveBeenCalledWith({where:{id:"u2"},data:expect.objectContaining({name:"New",email:"new@example.org",emailVerifiedAt:null})});
    expect(tx.membership.update).toHaveBeenCalledWith({where:{id:"target"},data:{role:"MEMBER",title:"Agent",groupTag:"A",rolePresetKey:null}});
    expect(tx.authSession.updateMany).toHaveBeenCalledOnce();
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.any(Object),{client:tx});
  });
  it.each(["ADMIN", "OWNER"] as const)("blocks ADMIN login edits for %s before any writes", async role => {
    tx.membership.findFirst.mockResolvedValue({ ...target, role });
    const input = { ...edit, role, expected: { ...expected, role }, email: "new@example.org" };
    expect((await updateMemberBasicsAction(input)).ok).toBe(false);
    expect(tx.user.update).not.toHaveBeenCalled();
    expect(tx.authSession.updateMany).not.toHaveBeenCalled();
    expect(tx.membership.update).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });
  it("allows OWNER to edit an ADMIN login and only audits masked identifiers", async () => {
    tx.membership.findUnique.mockResolvedValue({ ...actor, role: "OWNER" });
    tx.membership.findFirst.mockResolvedValue({ ...target, role: "ADMIN" });
    const role = "ADMIN" as const;
    const email = "+15550100002";
    expect((await updateMemberBasicsAction({ ...edit, role, expected: { ...expected, role }, email })).ok).toBe(true);
    const audit = mocks.writeAuditLog.mock.calls[0][0];
    expect(audit.payload).toMatchObject({ targetUserId: "u2", previousLogin: "t***@***", nextLogin: "***02" });
    expect(JSON.stringify(audit)).not.toContain(expected.email);
    expect(JSON.stringify(audit)).not.toContain(email);
  });
  it("rejects stale, shared and direct owner changes before writing",async()=>{
    expect((await updateMemberBasicsAction({...edit,expected:{...expected,name:"old"}})).ok).toBe(false);
    expect((await updateMemberBasicsAction({...edit,role:"OWNER"})).ok).toBe(false);
    tx.membership.count.mockResolvedValue(2);
    expect((await updateMemberBasicsAction(edit)).ok).toBe(false);
    expect(tx.user.update).not.toHaveBeenCalled();
    expect(tx.membership.update).not.toHaveBeenCalled();
  });
  it("protects a secondary phone when editing a dual-identifier account", async () => {
    tx.membership.findFirst.mockResolvedValue({...target,user:{...target.user,phone:"+15550100001"}});
    expect((await updateMemberBasicsAction({...edit,email:"+15550100002"})).ok).toBe(false);
    expect(tx.user.update).not.toHaveBeenCalled();
    expect((await updateMemberBasicsAction({...edit,email:"updated@example.test"})).ok).toBe(true);
    expect(tx.user.update.mock.calls[0][0].data.phone).toBe("+15550100001");
  });
  it("rejects administrators without making any changes",async()=>{
    expect((await transferOrganizationOwnershipAction(transfer)).ok).toBe(false);
    expect(tx.membership.update).not.toHaveBeenCalled();
  });
  it("demotes only the acting owner",async()=>{
    tx.membership.findUnique.mockResolvedValue(owner);
    expect((await transferOrganizationOwnershipAction(transfer)).ok).toBe(true);
    expect(tx.membership.update.mock.calls).toEqual([[{where:{id:"owner"},data:{role:"ADMIN"}}],[{where:{id:"target"},data:{role:"OWNER"}}]]);
  });
  it("fails closed on stale owner, inactive actor, restricted target or ambiguous ownership",async()=>{
    tx.membership.findUnique.mockResolvedValue(owner).mockResolvedValueOnce({...owner,status:"INACTIVE"});
    tx.membership.findFirst.mockResolvedValueOnce(null);
    tx.membership.findMany.mockResolvedValueOnce([{id:"another"}]).mockResolvedValueOnce([owner,owner]);
    for(let i=0;i<4;i++) expect((await transferOrganizationOwnershipAction(transfer)).ok).toBe(false);
    expect(tx.membership.update).not.toHaveBeenCalled();
  });
});
