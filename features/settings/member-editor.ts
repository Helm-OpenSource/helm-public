import { ActorType, type Prisma, type Workspace } from "@prisma/client";
import { z } from "zod";
import { writeAuditLog } from "@/lib/audit";
import { allowsMemberChange } from "@/lib/auth/member-rank";
import { canManageWorkspaceMembers } from "@/lib/auth/settings-governance";
import { getWorkspaceRolePresetDefinition } from "@/lib/definitions/workspace-role-preset-catalog";
import { resolveMemberIdentifier } from "./member-identifier";

export function buildPhonePlaceholderEmail(normalizedPhone: string, suffix = 0) {
  const digits = normalizedPhone.replace(/[^\d]/g, "") || "member";
  const serial = suffix > 0 ? `.${suffix}` : "";
  return `member.${digits}${serial}@placeholder.helm.local`;
}

function maskMemberLogin(value: string | null | undefined) {
  if (!value || value.endsWith("@placeholder.helm.local")) return null;
  if (value.includes("@")) return value.indexOf("@") > 1 ? value[0] + "***@***" : "***@***";
  return /^\+?\d{7,}$/.test(value) ? "***" + value.slice(-2) : "***";
}

const basicFields = z.object({
  name: z.string().trim().max(40),
  email: z.string().trim().min(1).max(191),
  title: z.string().trim().max(60),
  role: z.enum(["OWNER","ADMIN","BILLING_ADMIN","MEMBER","OPERATOR","REVIEWER"]),
  groupTag: z.string().trim().max(60),
  rolePresetKey: z.string().trim().min(1).max(96).optional(),
});
export const editSchema = basicFields.extend({
  membershipId: z.string().min(1),
  expected: basicFields,
});

export async function editMemberInTx(tx: Prisma.TransactionClient, workspace: Pick<Workspace, "id" | "configuration">,
  user: { id: string; name: string }, data: z.infer<typeof editSchema>, english: boolean) {
  const fail = (zh: string, en: string) => ({ ok: false as const, error: english ? en : zh });
  const { normalizedEmail, normalizedPhone } = resolveMemberIdentifier(data.email);
  const stale = fail("成员资料已变化，请刷新后重试。", "Member details changed. Refresh and retry.");
  const denied = fail("没有权限修改该成员。", "Cannot edit this member.");
    const actor = await tx.membership.findUnique({
      where: { workspaceId_userId: { workspaceId: workspace.id, userId: user.id } },
    });
    if (!actor || actor.status !== "ACTIVE" || actor.accessScope || !canManageWorkspaceMembers(actor.role)) return denied;
    const member = await tx.membership.findFirst({
      where: { id: data.membershipId, workspaceId: workspace.id, user: { NOT: { accountHold: { is: { held: true } } } } },
      include: { user: { select: { id:true, name:true, email:true, phone:true } } },
    });
    if (!member || member.accessScope || !allowsMemberChange(actor, member)) return denied;
    const account = member.user;
    const phoneLogin = account.email.endsWith("@placeholder.helm.local") && !!account.phone;
    const login = phoneLogin ? account.phone : account.email;
    const old = data.expected;
    if (old.name !== account.name.trim() || old.email !== login || old.role !== member.role ||
        old.title !== (member.title ?? "").trim() || old.groupTag !== (member.groupTag ?? "").trim() ||
        old.rolePresetKey !== (member.rolePresetKey ?? undefined)) return stale;
    const identityChange = data.email !== login;
    const name = data.name || account.name;
    const presetChanged = data.rolePresetKey !== old.rolePresetKey;
    const roleChanged = member.role !== data.role;
    if (roleChanged && (member.role === "OWNER" || data.role === "OWNER" || !allowsMemberChange(actor, member, data.role))) return denied;
    if (presetChanged && data.rolePresetKey && !getWorkspaceRolePresetDefinition(data.rolePresetKey, workspace.configuration)) {
      return fail("请选择有效的角色预设。", "Choose a valid role preset.");
    }
    if (identityChange || name !== account.name) {
      if (await tx.membership.count({ where: { userId: account.id } }) !== 1) {
        return fail("共享账号的姓名和登录标识需统一管理。", "Shared accounts require central identity management.");
      }
      if (identityChange && (actor.role !== "OWNER" && (actor.role !== "ADMIN" || member.role === "OWNER" || member.role === "ADMIN"))) return denied;
      if (identityChange && ((!normalizedEmail && !normalizedPhone) || normalizedEmail?.endsWith("@placeholder.helm.local"))) {
        return fail("请填写有效的邮箱或手机号。", "Enter a valid email or phone.");
      }
      if (identityChange && normalizedPhone && account.phone && !phoneLogin) {
        return fail("该账号已绑定邮箱和手机号，在此只能修改邮箱。", "This account has both identifiers. Only its email can be changed here.");
      }
      // Keep a real secondary phone when changing one real email to another.
      const phone = normalizedPhone ?? (phoneLogin ? null : account.phone);
      const email = normalizedEmail ?? (normalizedPhone ? buildPhonePlaceholderEmail(normalizedPhone) : account.email);
      await tx.user.update({where: {id: account.id}, data: {
        name,
        ...(identityChange ? {
          email, phone, emailVerifiedAt: null, ...(phone !== account.phone ? {phoneVerifiedAt:null} : {}),
        } : {}),
      }});
      if (identityChange) await tx.authSession.updateMany({
        where: { userId: account.id, revokedAt: null }, data: { revokedAt: new Date() },
      });
    }
    await tx.membership.update({
      where: { id: member.id },
      data: {
        role: data.role, title: data.title || null, groupTag: data.groupTag || null,
        rolePresetKey: data.rolePresetKey ?? null,
      },
    });
    await writeAuditLog({
      workspaceId: workspace.id, userId: user.id, actor: user.name, actorType: ActorType.USER,
      actionType: "ORGANIZATION_MEMBER_BASICS_UPDATED", targetType: "Membership", targetId: member.id,
      summary: english ? "Updated member details" : "更新成员基础信息",
      payload: {
        targetUserId: account.id, identityChange, presetChanged, previousRole: member.role, nextRole: data.role,
        ...(identityChange ? {
          previousLogin: maskMemberLogin(login),
          nextLogin: maskMemberLogin(normalizedEmail ?? normalizedPhone),
        } : {}),
      },
      sourcePage: "/settings",
    }, { client: tx });
    return { ok: true as const };
}
