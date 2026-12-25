import { expect, it, vi } from "vitest";
import { POST } from "@/app/api/auth/personal-signup/route";
import { registerPersonalSignup } from "./personal-signup";

it("requires opt-in and rejects foreign, oversized or malformed requests before delivery", async () => {
  const origin = "https://signup.example.test";
  vi.stubEnv("APP_URL", origin);
  const post = (body: string, from = origin, suffix = "", type = "application/json") =>
    POST(new Request(origin + "/api/auth/personal-signup" + suffix, {
      method: "POST", headers: { origin: from, "content-type": type }, body,
    }));
  const valid = JSON.stringify({ action: "send", phone: "+12025550123" });
  expect((await post(valid)).status).toBe(404);
  const deliver = vi.fn();
  registerPersonalSignup({ statement: () => ({ version: "1", text: "Fixture" }), deliver,
    enrollment: () => { throw new Error("Unexpected enrollment"); } });
  expect((await post(valid, "https://other.example.test")).status).toBe(403);
  expect((await post(valid, origin, "?phone=x")).status).toBe(403);
  expect((await post(valid, origin, "", "text/plain")).status).toBe(415);
  for (const bad of ["{", " ".repeat(4096) + valid, valid.replace("}", ', "userId":"x"}')]) {
    const res = await post(bad);
    expect(res.status).toBe(400);
    expect(res.headers.get("cache-control")).toContain("no-store");
  }
  expect(deliver).not.toHaveBeenCalled();
  vi.unstubAllEnvs();
});
