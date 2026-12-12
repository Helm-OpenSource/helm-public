import { getCurrentBusinessActionConfirmationSessionOrNull } from "@/lib/auth/session";
import { handleBusinessActionConfirmationWebsiteRequest } from "@/lib/ai-device/website-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request, { params }: { params: Promise<{ confirmationRef: string }> }) {
  const { confirmationRef } = await params;
  return handleBusinessActionConfirmationWebsiteRequest(request, confirmationRef, getCurrentBusinessActionConfirmationSessionOrNull);
}
