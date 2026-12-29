import { notFound } from "next/navigation";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import { BUSINESS_ACTION_RESOURCE, readBusinessActionConfig } from "@/lib/ai-device/business-action-contract";
import { listMyMemberAgentConnections } from "@/lib/member-mcp/connection-service";
import { describeCapabilities } from "@/lib/member-mcp/capability-names";
import { AiDeviceConfirmClient } from "@/features/member-mcp/ai-device-confirm-client";

export const dynamic = "force-dynamic";
export const metadata = { title: "确认业务操作终端", robots: { index: false, follow: false }, referrer: "no-referrer" };

export default async function OperatorDeviceVerificationPage() {
  if (!readBusinessActionConfig()) notFound();
  const session = await getCurrentWorkspaceSession();
  const connections = await listMyMemberAgentConnections(session.workspace.id, session.user.id);
  const approved = connections.filter(row => row.resourceType === BUSINESS_ACTION_RESOURCE && row.status === "approved");
  const displays = await describeCapabilities(session.membership, session.workspace, approved.flatMap(row => row.scopes));
  return <section className="mx-auto max-w-xl p-6">
    <AiDeviceConfirmClient family="business" workspaceId={session.workspace.id} workspaceName={session.workspace.name} displays={displays}
      approved={approved.map(row => ({ id: row.id, clientType: row.clientType, label: row.deviceLabel }))} />
  </section>;
}
