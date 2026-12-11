"use client";

import { readBrowserLoginCallback } from "@/lib/auth/login-callback";

import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { Building2, ChevronDown, LogIn } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { selectLoginWorkspaceAction } from "@/features/auth/actions";
import type { UiLocale } from "@/lib/i18n/config";

import type { LoginOrganizationChoice, WorkspaceChoice } from "@/lib/auth/workspace-choices";

export function WorkspaceSelectorPanel({
  locale,
  organizations,
}: {
  locale: UiLocale;
  organizations: LoginOrganizationChoice[];
}) {
  const router = useRouter();
  const english = locale === "en-US";
  const [pending, startTransition] = useTransition();

  const chooseWorkspace = (workspaceId: string) => {
    startTransition(async () => {
      const result = await selectLoginWorkspaceAction({ workspaceId, locale }, readBrowserLoginCallback());
      if (!result.ok || !result.redirectTo) {
        toast.error(
          result.error ??
            (english ? "Unable to enter the selected organization." : "当前无法进入该组织。"),
        );
        return;
      }

      toast.success(result.invitationPending
        ? english
          ? "Your invitation is still pending."
          : "你的邀请仍待处理。"
        : english ? "Organization selected" : "组织已选择");
      router.push(result.redirectTo);
      router.refresh();
    });
  };

  const organizationTitle = (name: string, detail?: string) => (
    <span className="flex items-center gap-2 text-sm font-semibold text-[color:var(--foreground)]">
      <Building2 aria-hidden="true" className="h-4 w-4" />
      <span>{name}</span>
      {detail && <span className="text-xs font-normal text-[color:var(--muted-foreground)]">{detail}</span>}
    </span>
  );

  const workspaceRow = (option: WorkspaceChoice, grouped: boolean, organizationDetail?: string) => (
    <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
      <div className="space-y-1">
        {grouped
          ? <p className="text-sm font-medium">{option.detailLabel ?? option.workspaceFallbackLabel ?? option.workspaceName}</p>
          : organizationTitle(option.workspaceName, organizationDetail)}
        <p className="text-xs text-[color:var(--muted-foreground)]">
          {!grouped && option.detailLabel && <>{option.detailLabel} · </>}
          {option.roleLabel} ·{" "}
          {option.status === "ACTIVE"
            ? english ? "Active" : "已激活"
            : english ? "Invited" : "已邀请"}
        </p>
      </div>
      <Button disabled={pending} onClick={() => chooseWorkspace(option.workspaceId)}>
        <LogIn className="mr-2 h-4 w-4" />
        {grouped
          ? english ? "Enter workspace" : "进入工作区"
          : english ? "Enter this organization" : "进入该组织"}
      </Button>
    </div>
  );

  const cardClass = "rounded-2xl border border-[color:var(--border)] bg-[color:var(--surface-subtle)] px-4 py-4";
  return (
    <Card className="border-[color:var(--border)] bg-[color:var(--surface)] shadow-sm">
      <CardHeader>
        <CardTitle className="text-[color:var(--foreground)]">
          {english ? "Choose organization to enter" : "选择要进入的组织"}
        </CardTitle>
        <CardDescription>
          {english
            ? "Pick one to continue."
            : "选一个进入。"}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {organizations.map(({ name, detail, workspaces }) => {
          const first = workspaces[0];
          if (workspaces.length === 1) {
            return <div key={first.workspaceId} className={cardClass}>{workspaceRow(first, false, detail)}</div>;
          }
          return (
            <details key={first.workspaceId} className={cardClass}>
              <summary className="flex cursor-pointer items-center justify-between gap-3">
                {organizationTitle(name, detail)}
                <ChevronDown aria-hidden="true" className="h-4 w-4" />
              </summary>
              <ul aria-label={english ? "Workspaces" : "工作区"} className="mt-3 space-y-3">
                {workspaces.map(option => (
                  <li key={option.workspaceId}>{workspaceRow(option, true)}</li>
                ))}
              </ul>
            </details>
          );
        })}
      </CardContent>
    </Card>
  );
}
