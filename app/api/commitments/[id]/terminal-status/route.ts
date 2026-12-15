import { commitmentStatusRead, commitmentStatusWrite } from "@/lib/memory/terminal-blocker-status";

export const GET = commitmentStatusRead;
export const POST = commitmentStatusWrite;
