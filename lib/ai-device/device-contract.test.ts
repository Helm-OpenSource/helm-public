import { describe, expect, it } from "vitest";
import { generateSeatDevicePairingCode } from "@/lib/seat-device/contract";
import {
  AI_DEVICE_LINUX_FILE_TTL,
  aiDeviceSchemas,
  readAiDeviceConfig,
  storageAnswer,
  storageClassNotAfter,
  mintAiDeviceSecret,
  digestAiDeviceSecret,
} from "./device-contract";

describe("shared AI device boundary", () => {
  it("parses only purpose-specific secrets; a human code, access secret, or seat credential cannot claim", () => {
    const poll = mintAiDeviceSecret("poll");
    const access = mintAiDeviceSecret("access");
    const refresh = mintAiDeviceSecret("refresh");
    expect(digestAiDeviceSecret(poll.value)).toBe(poll.digest);
    expect(poll.digest).not.toContain(poll.value);
    expect(aiDeviceSchemas.claim.safeParse({ pollSecret: poll.value }).success).toBe(true);
    for (const value of [generateSeatDevicePairingCode(), access.value, refresh.value, "hsdp_" + "A".repeat(43)]) {
      expect(aiDeviceSchemas.claim.safeParse({ pollSecret: value }).success).toBe(false);
    }
    expect(aiDeviceSchemas.refresh.safeParse({ refreshToken: refresh.value }).success).toBe(true);
    expect(aiDeviceSchemas.refresh.safeParse({ refreshToken: access.value }).success).toBe(false);
    expect(aiDeviceSchemas.introspect.safeParse({ token: access.value }).success).toBe(true);
    expect(aiDeviceSchemas.introspect.safeParse({ token: refresh.value }).success).toBe(false);
  });

  it("refuses client-supplied scope and issuer/resource addresses at the public boundary", () => {
    const base = { clientType: "codex", deviceLabel: "Fixture computer" };
    expect(aiDeviceSchemas.pair.safeParse(base).success).toBe(true);
    for (const extras of [
      { audience: "https://example.test/mcp" }, { connectionId: "other-connection" },
      { scopeIds: ["principal.read"] }, { verificationUri: "https://example.test/ai-device" },
    ]) expect(aiDeviceSchemas.pair.safeParse({ ...base, ...extras }).success).toBe(false);
  });

  it("accepts only the closed storage class and derives the 24-hour cap in Core", () => {
    const base = { clientType: "codex", deviceLabel: "Fixture computer" };
    expect(aiDeviceSchemas.pair.safeParse({ ...base, storageClass: "linux-file" }).success).toBe(true);
    expect(aiDeviceSchemas.pair.safeParse({ ...base, storageClass: "linux-secret-service" }).success).toBe(true);
    for (const storageClass of ["LINUX-FILE", "linux_file", "keychain", "", 24, null, { ttl: 86400 }]) {
      expect(aiDeviceSchemas.pair.safeParse({ ...base, storageClass }).success, String(storageClass)).toBe(false);
    }
    // The lifetime is never a request field.
    expect(aiDeviceSchemas.pair.safeParse({ ...base, storageClass: "linux-file", ttlSeconds: 60 }).success).toBe(false);
    const paired = new Date("2026-12-16T00:00:00.000Z");
    expect(AI_DEVICE_LINUX_FILE_TTL).toBe(86400);
    expect(storageClassNotAfter("linux-file", paired)).toBe(paired.getTime() + 86400_000);
    expect(storageClassNotAfter("linux-secret-service", paired)).toBe(paired.getTime() + 86400_000);
    expect(storageClassNotAfter(null, paired)).toBe(Number.POSITIVE_INFINITY);
    expect(storageClassNotAfter("keychain", paired)).toBe(Number.POSITIVE_INFINITY);
    expect(storageAnswer(null, paired)).toEqual({});
    expect(storageAnswer("linux-file", paired)).toEqual({ storageClass: "linux-file", refreshExpiresAt: paired.toISOString() });
  });

  it("requires both deployment opt-ins, a trusted issuer and one canonical HTTPS resource", () => {
    const env = {
      HELM_MEMBER_MCP_ENABLED: "true",
      HELM_SHARED_AI_DEVICE_ENABLED: "true",
      APP_URL: "https://issuer.example.test",
      HELM_SHARED_AI_DEVICE_RESOURCE: "https://mcp.example.test:8743/mcp",
    };
    expect(readAiDeviceConfig(env)).toMatchObject({
      issuer: "https://issuer.example.test",
      audience: "https://mcp.example.test:8743/mcp",
      verificationUri: "https://issuer.example.test/ai-device",
    });
    expect(readAiDeviceConfig({ ...env, HELM_MEMBER_MCP_ENABLED: undefined })).toBeNull();
    expect(readAiDeviceConfig({ ...env, HELM_SHARED_AI_DEVICE_ENABLED: undefined })).toBeNull();
    for (const resource of [
      "http://mcp.example.test/mcp", "https://alice@mcp.example.test/mcp",
      "https://mcp.example.test/mcp?scope=more", "https://mcp.example.test/other",
      "https://mcp.example.test:443/mcp",
    ]) expect(readAiDeviceConfig({ ...env, HELM_SHARED_AI_DEVICE_RESOURCE: resource })).toBeNull();
  });
});
