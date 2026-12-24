import { handlePersonalKeyExchangeRequest } from "@/lib/ai-device/personal-key-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = handlePersonalKeyExchangeRequest;
