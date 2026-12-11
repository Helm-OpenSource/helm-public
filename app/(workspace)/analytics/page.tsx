import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import { AnalyticsClient } from "@/features/analytics/analytics-client";
import { getAnalyticsOverview } from "@/features/analytics/queries";

export default async function AnalyticsPage() {
  const { membership, workspace } = await getCurrentWorkspaceSession();
  const data = await getAnalyticsOverview(workspace.id, membership.role);

  return <AnalyticsClient data={data} />;
}
