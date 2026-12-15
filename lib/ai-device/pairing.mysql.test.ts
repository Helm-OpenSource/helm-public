import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { digestAiDeviceSecret, mintAiDeviceSecret } from "./device-contract";
import { cancelAiDevicePairing, requestAiDevicePairing } from "./pairing";
import { hashSeatDevicePairingCode } from "@/lib/seat-device/contract";

const integrationUrl = process.env.MEMBER_MCP_DATABASE_URL;
const describeMysql = integrationUrl ? describe.sequential : describe.skip;
const start = new Date("2026-12-02T07:00:00.000Z");
// Shared MySQL suites use the same pairing table. Reserve distinct benchmark
// network buckets so other terminal fixtures cannot consume this test's budget.
const pair = (source: string, now = start) =>
  requestAiDevicePairing({ clientType: "codex", deviceLabel: "Fixture Mac", source, now });

describeMysql("shared AI pairing with isolated MySQL", () => {
  beforeAll(() => {
    if (process.env.DATABASE_URL !== integrationUrl) throw new Error("Use the isolated AI device integration database.");
    vi.stubEnv("HELM_MEMBER_MCP_ENABLED", "true");
    vi.stubEnv("HELM_SHARED_AI_DEVICE_ENABLED", "true");
    vi.stubEnv("APP_URL", "https://issuer.example.test");
    vi.stubEnv("HELM_SHARED_AI_DEVICE_RESOURCE", "https://gateway.example.test:8743/mcp");
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.$disconnect();
  });

  it("stores digests only, gives an unparameterized trusted URL, and cancels only by the polling secret", async () => {
    const requested = await pair("198.18.240.18");
    expect(requested).toMatchObject({ verificationUri: "https://issuer.example.test/ai-device", expiresIn: 600, interval: 5 });
    const where = { pollDigest: digestAiDeviceSecret(requested.pollSecret) };
    const row = await db.aiDevicePairing.findUniqueOrThrow({ where });
    expect(row).toMatchObject({
      codeDigest: hashSeatDevicePairingCode(requested.userCode),
      expiresAt: new Date("2026-12-02T07:10:00.000Z"),
      status: "pending",
    });
    expect(JSON.stringify(row)).not.toContain(requested.pollSecret);
    expect(JSON.stringify(row)).not.toContain(requested.userCode);

    await expect(cancelAiDevicePairing(mintAiDeviceSecret("poll").value, start)).resolves.toEqual({ status: "expired" });
    expect((await db.aiDevicePairing.findUniqueOrThrow({ where })).status).toBe("pending");
    await expect(cancelAiDevicePairing(requested.pollSecret, start)).resolves.toEqual({ status: "cancelled" });
    await expect(cancelAiDevicePairing(requested.pollSecret, start)).resolves.toEqual({ status: "cancelled" });
    expect(await db.aiDevicePairing.findUniqueOrThrow({ where })).toMatchObject({ status: "cancelled", codeDigest: null });
  });

  it("bounds unauthenticated requests by source network even when requests cancel", async () => {
    for (let i = 1; i <= 10; i++) {
      const requested = await pair(`198.18.241.${i}`);
      await cancelAiDevicePairing(requested.pollSecret, start);
    }
    await expect(pair("198.18.241.22")).rejects.toMatchObject({ code: "rate_limited" });
    await expect(pair("198.18.242.7")).resolves.toMatchObject({ interval: 5 });
    await expect(pair("198.18.241.22", new Date(start.getTime() + 600_000))).resolves.toMatchObject({ interval: 5 });
  });
});
