import { contactCsvTerminal } from "@/lib/imports/contact-csv.service";

export const runtime = "nodejs";
export const POST = contactCsvTerminal("import");
export const GET = contactCsvTerminal("result");
