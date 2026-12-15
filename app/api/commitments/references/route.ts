import { readCommitmentReferences } from "@/lib/memory/commitment.service";
import { workspaceMemoryReferences } from "@/lib/memory/terminal-references";

export const GET = workspaceMemoryReferences("commitments/references:GET", readCommitmentReferences);
