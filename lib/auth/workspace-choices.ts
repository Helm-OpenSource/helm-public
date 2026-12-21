import type { WorkspaceRole } from "@prisma/client";
import { filterDeploymentMemberships } from "@/lib/auth/deployment-entry";
import type { UiLocale } from "@/lib/i18n/config";
import { getLocalizedRoleLabels } from "@/lib/i18n/labels";

type OrganizationEntry = {
  organizationEntry?: "primary" | "unit";
  switchTarget?: { label: string; path: string };
};

export type WorkspaceChoice = OrganizationEntry & {
  workspaceId: string;
  workspaceName: string;
  detailLabel?: string;
  workspaceFallbackLabel?: string;
  organizationKey?: string;
  organizationDetail?: string;
  roleLabel: string;
  status: "ACTIVE" | "INVITED";
};

export type LoginWorkspaceLabels = (context: {
  userId: string;
  workspaceIds: readonly string[];
  locale: UiLocale;
}) => Promise<ReadonlyArray<OrganizationEntry & { workspaceId: string; title: string; detail?: string; organizationKey?: string; organizationDetail?: string }>>;

const LOGIN_LABEL_TIMEOUT_MS = 1500;

export async function labelLoginWorkspaceChoices(
  choices: WorkspaceChoice[],
  userId: string,
  locale: UiLocale,
  provider?: LoginWorkspaceLabels,
): Promise<WorkspaceChoice[]> {
  if (!provider || !choices.length) return choices;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timeoutError = new Error("login_label_timeout");
  try {
    const labels = await Promise.race([
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(timeoutError), LOGIN_LABEL_TIMEOUT_MS);
      }),
      provider({ userId, workspaceIds: choices.map(c => c.workspaceId), locale }),
    ]);
    const byWorkspace = new Map(labels.map(label => [label.workspaceId, label]));
    return choices.map(choice => {
      const label = byWorkspace.get(choice.workspaceId);
      const title = label?.title.trim();
      if (!label || !title) return choice;
      const detail = label.detail?.trim();
      const organizationKey = label.organizationKey?.trim();
      const organizationDetail = label.organizationDetail?.trim();
      const workspaceFallbackLabel = organizationKey && !detail ? choice.workspaceName : undefined;
      return {
        ...choice,
        workspaceName: title,
        ...(organizationKey && label.organizationEntry && { organizationEntry: label.organizationEntry }),
        ...(organizationKey && label.switchTarget && choice.status === "ACTIVE" && { switchTarget: label.switchTarget }),
        ...(detail && { detailLabel: detail }),
        ...(workspaceFallbackLabel && { workspaceFallbackLabel }),
        ...(organizationKey && { organizationKey }),
        ...(organizationDetail && { organizationDetail }),
      };
    }).sort((a, b) => {
      if (a.status !== b.status) return a.status === "ACTIVE" ? -1 : 1;
      return a.workspaceName.localeCompare(b.workspaceName, locale)
        || (a.detailLabel ?? "").localeCompare(b.detailLabel ?? "", locale);
    });
  } catch (error) {
    // Label lookup is optional. Keep the user's selectable memberships and their original names.
    console.warn("login_workspace_labels_unavailable", error === timeoutError ? "timeout" : "provider_error");
    return choices;
  } finally {
    clearTimeout(timeout);
  }
}

export type LoginOrganizationChoice = {
  name: string;
  detail?: string;
  workspaces: WorkspaceChoice[];
};

// Collapse only at login. The account switcher always retains every membership.
// Invitations require an explicit choice if there is no active landing workspace.
function loginEntries(workspaces: WorkspaceChoice[]) {
  if (workspaces.length < 2 || !workspaces.every(choice => choice.organizationEntry)) return workspaces;
  const active = workspaces.filter(choice => choice.status === "ACTIVE");
  const landing = active.find(choice => choice.organizationEntry === "primary") ?? active[0];
  return landing ? [landing] : workspaces;
}

export function groupLoginWorkspaceChoices(choices: WorkspaceChoice[]): LoginOrganizationChoice[] {
  const organizations: LoginOrganizationChoice[] = [];
  const byOrganization = new Map<string, LoginOrganizationChoice>();
  const nameCounts = new Map<string, number>();
  for (const { organizationKey, organizationDetail, ...choice } of choices) {
    const existing = organizationKey && byOrganization.get(organizationKey);
    if (existing) {
      existing.detail ??= organizationDetail;
      existing.workspaces.push(choice);
      continue;
    }
    const name = choice.workspaceName;
    const organization = { name, detail: organizationDetail, workspaces: [choice] };
    organizations.push(organization);
    if (organizationKey) byOrganization.set(organizationKey, organization);
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }
  return organizations.map(({ name, detail, workspaces }) => ({
    name,
    workspaces: loginEntries(workspaces),
    ...(detail && (nameCounts.get(name) ?? 0) > 1 && { detail }),
  }));
}

export function getWorkspaceChoices(
  memberships: Array<{
    workspaceId: string;
    role: WorkspaceRole;
    status: string;
    workspace: { name: string; slug: string; systemKey?: string | null };
  }>,
  locale: UiLocale,
): WorkspaceChoice[] {
  const roleLabels = getLocalizedRoleLabels(locale);
  return filterDeploymentMemberships(memberships)
    .filter(({ status }) => status === "ACTIVE" || status === "INVITED")
    .sort((left, right) => {
      if (left.status !== right.status) return left.status === "ACTIVE" ? -1 : 1;
      return left.workspace.name.localeCompare(right.workspace.name, locale);
    })
    .map((membership) => ({
      workspaceId: membership.workspaceId,
      workspaceName: membership.workspace.name,
      roleLabel: roleLabels[membership.role],
      status: membership.status === "ACTIVE" ? "ACTIVE" : "INVITED",
    }));
}
