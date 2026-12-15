import { resolveBusinessActionCaller } from "@/lib/ai-device/business-action-caller";
import { postMeetingMemory } from "@/lib/memory/meeting-memory-write";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return postMeetingMemory(request, id, "commitment", (client) => resolveBusinessActionCaller(request, "meetings/[id]/commitments:POST", { client }));
}
