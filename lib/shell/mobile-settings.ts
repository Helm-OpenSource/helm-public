import type { WorkspaceNavExtensionCluster } from "@/lib/extensions/registry-types";
import type { MemberRoleHomeWorkstation } from "@/lib/shell/member-role-home";

/** Only project settings already authorized by resolveWorkspaceNavExtensions. */
export function mobileSettingsLinks(
  clusters: readonly WorkspaceNavExtensionCluster[],
  workstation: MemberRoleHomeWorkstation | null,
) {
  // Dedicated workstations hide extension links in the desktop sidebar too.
  if (workstation) return [];
  return clusters.flatMap((cluster) =>
    cluster.settingsSection
      ? cluster.items
          .filter((item) => item.mobileSettings === true)
          .map(({ href, label }) => ({ href, label }))
      : [],
  );
}
