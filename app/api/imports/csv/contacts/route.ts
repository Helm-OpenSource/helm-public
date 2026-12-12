import { resolveBusinessActionCaller } from "@/lib/ai-device/business-action-caller";
import { contactCsvTerminal } from "@/lib/imports/contact-csv.service";

export const runtime = "nodejs";

export async function POST(request: Request) {
  return contactCsvTerminal(request, "import", await resolveBusinessActionCaller(request, "imports/csv/contacts:POST"));
}

export async function GET(request: Request) {
  return contactCsvTerminal(request, "result", await resolveBusinessActionCaller(request, "imports/csv/contacts:GET"));
}
