import { auditedBusinessActionRead, resolveBusinessActionCaller } from "@/lib/ai-device/business-action-caller";
import { authorizeSupportPackReader } from "@/lib/ai-device/support-pack-reads";

export async function GET(request: Request) {
  const caller = await authorizeSupportPackReader(
    await resolveBusinessActionCaller(request, "settings/org-admin/support-pack/guide:GET"),
  );
  if (caller instanceof Response) return caller;

  return auditedBusinessActionRead(caller, async () => ({ settingsPath: "/settings?tab=permissions" }), undefined, undefined,
    (data) => Response.json(data, { headers: { "Cache-Control": "no-store" } }));
}
