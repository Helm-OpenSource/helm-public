import { resolveBusinessActionCaller } from "@/lib/ai-device/business-action-caller";
import { workspaceCsvTerminal } from "@/lib/imports/workspace-csv.service";

export const runtime = "nodejs";

export async function POST(request: Request) {
  return workspaceCsvTerminal(request, "opportunities", "import", await resolveBusinessActionCaller(request, "imports/csv/opportunities:POST"));
}

export async function GET(request: Request) {
  return workspaceCsvTerminal(request, "opportunities", "result", await resolveBusinessActionCaller(request, "imports/csv/opportunities:GET"));
}
