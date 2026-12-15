import { workspaceMemoryReferences } from "@/lib/memory/terminal-references";
import { readBlockerReferences } from "@/lib/memory/blocker.service";

export const GET = workspaceMemoryReferences("blockers/references:GET", readBlockerReferences);
