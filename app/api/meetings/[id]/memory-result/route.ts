import { resolveBusinessActionCaller } from "@/lib/ai-device/business-action-caller";
import { getMeetingMemoryResult } from "@/lib/memory/meeting-memory-write";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return getMeetingMemoryResult(request, id, (client) => resolveBusinessActionCaller(request, "meetings/[id]/memory-result:GET", { client }));
}
