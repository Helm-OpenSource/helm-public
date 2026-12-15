import { resolveBusinessActionCaller } from "@/lib/ai-device/business-action-caller";
import { workspaceCsvTerminal } from "@/lib/imports/workspace-csv.service";

export const runtime = "nodejs";

export async function POST(request: Request) {
  return workspaceCsvTerminal(request, "contacts", "preview", await resolveBusinessActionCaller(request, "imports/csv/contacts/preview:POST"));
}
