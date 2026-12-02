import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MailVaultError,
  defaultMailCredentialVault,
  getMailCredentialVault,
  registerMailCredentialVault,
  type MailCredentialVault,
} from "@/lib/mail/credential-vault";

const REGISTRY = Symbol.for("helm.mail-credential-vault");
const KEY_FIXTURE = "unit-test-key-0123456789-abcdefghijklmnop";
const SAMPLE_VALUE = "app-password-Zq7-example";

function clearRegistry() {
  delete (globalThis as Record<symbol, unknown>)[REGISTRY];
}

describe("mail / credential vault", () => {
  beforeEach(() => {
    clearRegistry();
    vi.stubEnv("CONNECTOR_TOKEN_SECRET", KEY_FIXTURE);
  });
  afterEach(() => {
    clearRegistry();
    vi.unstubAllEnvs();
  });

  it("the default vault round-trips a secret and the reference is not the secret", async () => {
    const ref = await defaultMailCredentialVault.seal(SAMPLE_VALUE);
    expect(ref.startsWith("ts:")).toBe(true);
    expect(ref.startsWith("ts:plain:")).toBe(false);
    expect(ref).not.toContain(SAMPLE_VALUE);
    expect(ref).not.toContain(Buffer.from(SAMPLE_VALUE).toString("base64url"));
    expect(await defaultMailCredentialVault.open(ref)).toBe(SAMPLE_VALUE);
  });

  it("open returns null for an unknown or foreign reference", async () => {
    expect(await defaultMailCredentialVault.open("")).toBeNull();
    expect(await defaultMailCredentialVault.open("kms:abc")).toBeNull();
    expect(await defaultMailCredentialVault.open("ts:")).toBeNull();
  });

  it("destroy is idempotent and never throws", async () => {
    const ref = await defaultMailCredentialVault.seal(SAMPLE_VALUE);
    await expect(defaultMailCredentialVault.destroy(ref)).resolves.toBeUndefined();
    await expect(defaultMailCredentialVault.destroy(ref)).resolves.toBeUndefined();
    await expect(defaultMailCredentialVault.destroy("missing")).resolves.toBeUndefined();
  });

  it("sealing fails closed in production without a configured key", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("CONNECTOR_TOKEN_SECRET", "");
    const error = await defaultMailCredentialVault.seal(SAMPLE_VALUE).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MailVaultError);
    expect((error as MailVaultError).code).toBe("vault_unavailable");
  });

  it("opening with a wrong key reports vault_unavailable, not a leak", async () => {
    const ref = await defaultMailCredentialVault.seal(SAMPLE_VALUE);
    vi.stubEnv("CONNECTOR_TOKEN_SECRET", "a-different-key-0123456789-abcdefghijklmnop");
    const error = await defaultMailCredentialVault.open(ref).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MailVaultError);
    expect((error as MailVaultError).code).toBe("vault_unavailable");
  });

  it("sealing an empty secret is refused", async () => {
    const error = await defaultMailCredentialVault.seal("").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MailVaultError);
  });

  it("no error message carries the secret", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("CONNECTOR_TOKEN_SECRET", "short");
    const error = await defaultMailCredentialVault.seal(SAMPLE_VALUE).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MailVaultError);
    expect(String((error as Error).message)).not.toContain(SAMPLE_VALUE);
    expect(JSON.stringify(error)).not.toContain(SAMPLE_VALUE);
    expect((error as MailVaultError).cause).toBeUndefined();
  });

  it("getMailCredentialVault returns the default until one is registered", () => {
    expect(getMailCredentialVault()).toBe(defaultMailCredentialVault);
  });

  it("a second, different registration is refused; re-registering the same one is allowed", () => {
    const make = (): MailCredentialVault => ({
      seal: async () => "x",
      open: async () => null,
      destroy: async () => undefined,
    });
    const first = make();
    registerMailCredentialVault(first);
    expect(getMailCredentialVault()).toBe(first);
    expect(() => registerMailCredentialVault(first)).not.toThrow();
    expect(() => registerMailCredentialVault(make())).toThrow();
    expect(getMailCredentialVault()).toBe(first);
  });
});
