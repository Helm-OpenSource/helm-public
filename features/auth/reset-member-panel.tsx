"use client";
import { useEffect, useState } from "react";
import { Button, Input, Spin } from "antd";
import { checkResetAction } from "./password-actions";
import { PasswordManagementPanel } from "./password-management-panel";

type Check = Awaited<ReturnType<typeof checkResetAction>>;
const reasons = {
  session: ["请使用密码重新登录后再操作。", "Sign in again with a password."],
  permission: ["当前账号没有管理该成员密码的权限。", "Your account cannot manage this password."],
  missing: ["当前工作区找不到该成员，请刷新列表。", "Member not found in this workspace. Refresh the list."],
  self: ["请在「设置 → 工作区 → 登录密码」中修改自己的密码。", "Change your own password in Settings → Workspace → Login password."],
  inactive: ["成员已停用，请先恢复成员状态。", "Reactivate this member first."],
  invited: ["成员尚未接受邀请，请先完成账号激活。", "This member must accept the invitation first."],
  restricted: ["成员账号有访问范围限制，无法在这里重置密码。", "This member has restricted access."],
  role: ["管理员无法重置所有者或其他管理员的密码。", "Admins cannot reset an owner or another admin."],
  noPassword: ["该成员尚未设置登录密码，请先完成首次设置。", "This member has no sign-in password yet."],
  shared: ["该账号关联多个工作区，当前工作区无权重置。请联系统一管理该账号的管理员。", "This account belongs to multiple workspaces. Contact its central administrator."],
  outside: ["未找到可管理的在职坐席。请核对登录邮箱、坐席绑定和各工作区权限。", "No eligible seat found. Check the sign-in email, active seat and workspace access."],
  invalid: ["请输入完整的登录邮箱。", "Enter the full sign-in email."],
  unavailable: ["暂时无法核验重置权限，请稍后重试。", "Cannot verify reset permissions. Try again later."],
};

export function ResetMemberPanel({ english, membershipId, inline }: { english: boolean; membershipId?: string; inline?: boolean }) {
  const [email, setEmail] = useState("");
  const [query, setQuery] = useState<{ membershipId: string } | { email: string } | null>(
    membershipId ? { membershipId } : null,
  );
  const [result, setResult] = useState<Check | null>(null);
  useEffect(() => {
    if (!query) return;
    let live = true;
    checkResetAction(query).then(value => { if (live) setResult(value); },
      () => { if (live) setResult({ ok: false, reason: "unavailable" }); });
    return () => { live = false; };
  }, [query]);
  if (result?.ok) return <>
    {result.cross && <p>{english ? "This change affects every workspace for this account." : "重置后，该账号在所有工作区使用的新密码相同。"}</p>}
    <PasswordManagementPanel inline={inline} english={english} account={result.email} membershipId={result.membershipId} />
  </>;
  return <div className="space-y-3">
    {!membershipId && <form className="flex gap-2" onSubmit={event => {
      event.preventDefault();
      setResult(null);
      setQuery({ email: email.trim() });
    }}>
      <Input type="email" required maxLength={191} aria-label={english ? "Sign-in email" : "登录邮箱"}
        placeholder={english ? "Full sign-in email" : "请输入坐席完整登录邮箱"} value={email}
        disabled={!!query && !result} onChange={event => setEmail(event.target.value)} />
      <Button htmlType="submit" loading={!!query && !result}>{english ? "Find" : "查找"}</Button>
    </form>}
    {query && !result && <Spin />}
    {result && <p role="alert">{reasons[result.reason][english ? 1 : 0]}</p>}
  </div>;
}
