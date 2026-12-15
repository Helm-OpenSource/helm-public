import { blockerStatusRead, blockerStatusWrite } from "@/lib/memory/terminal-blocker-status";

export const GET = blockerStatusRead;
export const POST = blockerStatusWrite("status");
