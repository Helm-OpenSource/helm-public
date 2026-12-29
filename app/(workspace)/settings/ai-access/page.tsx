import { notFound } from "next/navigation";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import { AiAccessClient } from "@/features/member-mcp/ai-access-client";
import { PersonalKeysClient } from "@/features/member-mcp/personal-keys-client";
import { SHARED_CAPABILITY_LABELS } from "@/lib/member-mcp/capability-catalog";
import { describeCapabilities } from "@/lib/member-mcp/capability-names";
import { readPersonalKeyConfig } from "@/lib/ai-device/personal-key-contract";
export const dynamic = "force-dynamic";
export const metadata = { title: "AI 工具接入", robots: { index: false, follow: false }, referrer: "no-referrer" };
export default async function AiAccessPage() {
  if (process.env.HELM_MEMBER_MCP_ENABLED !== "true") notFound();
  const session = await getCurrentWorkspaceSession();
  if (session.membership.status !== "ACTIVE") notFound();
  const keyDisplays = readPersonalKeyConfig()
    ? await describeCapabilities(session.membership, session.workspace, Object.keys(SHARED_CAPABILITY_LABELS)) : null;
  return <section className="space-y-8 p-6"><AiAccessClient />{keyDisplays && <PersonalKeysClient displays={keyDisplays} />}</section>;
}
