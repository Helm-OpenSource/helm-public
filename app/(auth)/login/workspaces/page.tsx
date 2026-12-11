import { resolveLoginCallbackDestination, withLoginCallback } from "@/lib/auth/login-callback";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { WorkspaceSelectorPanel } from "@/features/auth/workspace-selector-panel";
import { getCurrentExternalMemberScope, getCurrentUser } from "@/lib/auth/session";
import { externalLandingPath, externalMemberPostLoginPath } from "@/lib/auth/external-member-scope";
import {
  resolveDeploymentPostLoginPath,
} from "@/lib/auth/deployment-entry";
import { resolvePostLoginRedirectPath } from "@/lib/auth/first-login-identity-completion";
import { resolveUiLocale } from "@/lib/i18n/config";
import { getWorkspaceChoices, groupLoginWorkspaceChoices, labelLoginWorkspaceChoices } from "@/lib/auth/workspace-choices";
import { getLoginWorkspaceLabels } from "@/lib/extensions/registry-contract";

export default async function LoginWorkspaceSelectionPage({
  searchParams,
}: {
  searchParams?: Promise<{ callback?: string | string[] }>;
}) {
  const callback = (await searchParams)?.callback;
  const external = await getCurrentExternalMemberScope();
  if (external !== null) redirect(externalLandingPath(external));
  const user = await getCurrentUser();
  if (!user) {
    redirect(withLoginCallback("/login", callback));
  }

  const locale = resolveUiLocale((await cookies()).get("helm-ui-locale")?.value);
  const choices = getWorkspaceChoices(user.memberships, locale);
  const memberships = user.memberships.filter((membership) =>
    choices.some((choice) => choice.workspaceId === membership.workspaceId),
  );

  if (memberships.length <= 1) {
    const membership = memberships[0];
    redirect(
      membership
        ? externalMemberPostLoginPath(membership, resolveLoginCallbackDestination(
            resolveDeploymentPostLoginPath(resolvePostLoginRedirectPath(membership)),
            callback,
          ))
        : "/login",
    );
  }

  const labeledChoices = await labelLoginWorkspaceChoices(choices, user.id, locale, getLoginWorkspaceLabels());
  return (
    <div className="min-h-screen bg-[color:var(--background)] px-6 py-12">
      <div className="mx-auto max-w-3xl">
        <WorkspaceSelectorPanel
          locale={locale}
          organizations={groupLoginWorkspaceChoices(labeledChoices)}
        />
      </div>
    </div>
  );
}
