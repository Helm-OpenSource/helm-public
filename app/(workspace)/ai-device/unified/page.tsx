import { notFound } from "next/navigation";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import { readUnifiedLoginConfig } from "@/lib/ai-device/unified-contract";
import { UnifiedConfirmClient } from "@/features/member-mcp/unified-confirm-client";

export const dynamic = "force-dynamic";
export const metadata = { title: "确认终端登录", robots: { index: false, follow: false }, referrer: "no-referrer" };

// The terminal opens this page with its pairing code; the member still types
// the two digits shown on the terminal and checks the device and the scopes.
// The code from the address is only offered to the server as link-borne.
export default async function UnifiedDeviceVerificationPage({ searchParams }: { searchParams: Promise<{ code?: string | string[] }> }) {
  if (!readUnifiedLoginConfig()) notFound();
  const session = await getCurrentWorkspaceSession();
  const { code } = await searchParams;
  const linkCode = typeof code === "string" && /^[A-Za-z0-9-]{1,32}$/.test(code) ? code : "";
  return <section className="mx-auto max-w-xl p-6">
    <UnifiedConfirmClient workspaceId={session.workspace.id} workspaceName={session.workspace.name} linkCode={linkCode} />
  </section>;
}
