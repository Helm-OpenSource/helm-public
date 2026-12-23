import { auditedBusinessActionRead, resolveBusinessActionCaller } from "@/lib/ai-device/business-action-caller";
import { findSupportPackReceipt, authorizeSupportPackReader } from "@/lib/ai-device/support-pack-reads";

const headers = { "Cache-Control": "no-store" };

export async function GET(request: Request) {
  const caller = await authorizeSupportPackReader(
    await resolveBusinessActionCaller(request, "settings/org-admin/support-pack/receipt:GET"),
  );
  if (caller instanceof Response) return caller;

  const query = new URL(request.url).searchParams;
  const ref = query.get("receiptRef");
  if (query.size !== 1 || ref === null || !/^[A-Za-z0-9_-]{1,191}$/.test(ref)) {
    return Response.json({ error: { code: "invalid_input" } }, { status: 400, headers });
  }

  const receipt = await findSupportPackReceipt(caller.workspace.id, caller.user.id, ref);
  if (!receipt) {
    return Response.json({ error: { code: "receipt_not_found" } }, { status: 404, headers });
  }
  return auditedBusinessActionRead(caller, async () => receipt, undefined, undefined, (data) => Response.json(data, { headers }));
}
