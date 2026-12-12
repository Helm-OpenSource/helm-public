import { resolveBusinessActionCaller } from "@/lib/ai-device/business-action-caller";
import { contactCsvTerminal } from "@/lib/imports/contact-csv.service";

export const runtime = "nodejs";

export async function POST(request: Request) {
  return contactCsvTerminal(request, "preview", await resolveBusinessActionCaller(request, "imports/csv/contacts/preview:POST"));
}
