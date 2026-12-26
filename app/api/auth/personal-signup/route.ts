import { personalSignup, personalSignupHost } from "@/lib/auth/personal-signup";
import { resolveTrustedPublicOrigin } from "@/lib/auth/trusted-public-origin";
import { readBoundedRequestBytes } from "@/lib/http/bounded-request-bytes";

function reply(status: number, data: object) {
  return Response.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
}

export async function POST(request: Request) {
  const unavailable = { state: "unavailable" };
  const invalid = { state: "invalid_input" };
  try {
    const host = personalSignupHost();
    if (!host) return reply(404, unavailable);
    const url = new URL(request.url);
    const origin = resolveTrustedPublicOrigin(process.env, request.headers);
    if (url.origin !== origin || request.headers.get("origin") !== origin || url.search ||
        ![null, "same-origin"].includes(request.headers.get("sec-fetch-site"))) return reply(403, unavailable);
    if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json")
      return reply(415, invalid);
    const body = await readBoundedRequestBytes(request.body, { maxBytes: 4096, timeoutMs: 3000, signal: request.signal });
    if (!body.ok) return reply(400, invalid);
    let input: unknown;
    try {
      input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.bytes));
    } catch {
      return reply(400, invalid);
    }
    const result = await personalSignup(host, input);
    switch (result.state) {
      case "rate_limited": return reply(429, result);
      case "invalid_input":
      case "invalid_code": return reply(400, result);
      case "unavailable": return reply(503, result);
      default: return reply(200, result);
    }
  } catch {
    return reply(503, unavailable);
  }
}
