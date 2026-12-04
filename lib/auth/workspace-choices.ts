import type { WorkspaceRole } from "@prisma/client";
import { filterDeploymentMemberships } from "@/lib/auth/deployment-entry";
import type { UiLocale } from "@/lib/i18n/config";
import { getLocalizedRoleLabels } from "@/lib/i18n/labels";

export type WorkspaceChoice = {
  workspaceId: string;
  workspaceName: string;
  detailLabel?: string;
  roleLabel: string;
  status: "ACTIVE" | "INVITED";
};

export type LoginWorkspaceLabels = (context: {
  userId: string;
  workspaceIds: readonly string[];
  locale: UiLocale;
}) => Promise<ReadonlyArray<{ workspaceId: string; title: string; detail: string }>>;

export async function labelLoginWorkspaceChoices(
  choices: WorkspaceChoice[],
  userId: string,
  locale: UiLocale,
  provider?: LoginWorkspaceLabels,
): Promise<WorkspaceChoice[]> {
  if (!provider || !choices.length) return choices;
  try {
    const labels = await provider({ userId, workspaceIds: choices.map(c => c.workspaceId), locale });
    const byWorkspace = new Map(labels.map(label => [label.workspaceId, label]));
    return choices.map(choice => {
      const label = byWorkspace.get(choice.workspaceId);
      return label?.title.trim() && label.detail.trim()
        ? { ...choice, workspaceName: label.title, detailLabel: label.detail }
        : choice;
    }).sort((a, b) => {
      if (a.status !== b.status) return a.status === "ACTIVE" ? -1 : 1;
      return a.workspaceName.localeCompare(b.workspaceName, locale)
        || (a.detailLabel ?? "").localeCompare(b.detailLabel ?? "", locale);
    });
  } catch {
    // Label lookup is optional. Keep the user's selectable memberships and their original names.
    console.warn("login_workspace_labels_unavailable");
    return choices;
  }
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
