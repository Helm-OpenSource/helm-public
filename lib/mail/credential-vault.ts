import { readConnectorToken, storeConnectorToken } from "@/lib/connectors/token-store";

/**
 * Port for the per-mailbox app password. Callers treat ANY exception from a vault implementation as
 * `vault_unavailable`, so overlay implementations need not import this module's error class.
 */
export type MailCredentialVault = {
  /** Returns a credentialRef; never returns or logs the secret. */
  seal(secret: string): Promise<string>;
  /** null = no such entry. */
  open(credentialRef: string): Promise<string | null>;
  /** Idempotent: a missing entry is success. */
  destroy(credentialRef: string): Promise<void>;
  /**
   * True when a sealed credential lives outside the mailbox row (for example one secret-store entry per mailbox), so
   * a reference sealed for a row that was never written must be handed to the worker for removal. False when the
   * reference is the ciphertext itself: nothing outside memory needs cleaning up, and recording the reference would
   * only copy the ciphertext into the audit trail.
   */
  readonly destroyRequired: boolean;
};

export class MailVaultError extends Error {
  constructor(readonly code: "vault_unavailable" | "vault_operation_not_permitted") {
    // The message is the closed code only: it must never carry the secret or the underlying error text.
    super(code);
    this.name = "MailVaultError";
  }
}

const DEFAULT_REF_PREFIX = "ts:";
// Same floor token-store enforces in production; applied here in every environment so a mail
// credential is never stored as the reversible plain: fallback token-store allows outside production.
const MIN_KEY_LENGTH = 32;

/** Self-hosted default: the ciphertext lives in the mailbox row itself, so removing the row removes it. */
export const defaultMailCredentialVault: MailCredentialVault = {
  async seal(secret) {
    if ((process.env.CONNECTOR_TOKEN_SECRET?.trim().length ?? 0) < MIN_KEY_LENGTH) {
      throw new MailVaultError("vault_unavailable");
    }
    let stored: string | null;
    try {
      stored = storeConnectorToken(secret);
    } catch {
      throw new MailVaultError("vault_unavailable");
    }
    if (!stored) throw new MailVaultError("vault_unavailable");
    return `${DEFAULT_REF_PREFIX}${stored}`;
  },
  async open(credentialRef) {
    const stored = credentialRef.startsWith(DEFAULT_REF_PREFIX)
      ? credentialRef.slice(DEFAULT_REF_PREFIX.length)
      : "";
    if (!stored) return null;
    if (stored.startsWith("plain:")) throw new MailVaultError("vault_unavailable");
    let secret: string | null;
    try {
      secret = readConnectorToken(stored);
    } catch {
      throw new MailVaultError("vault_unavailable");
    }
    // readConnectorToken swallows a wrong key or tampered ciphertext as null; a present but unreadable
    // entry is a vault fault, not an absent one, so the worker skips the round instead of dropping it.
    if (secret === null) throw new MailVaultError("vault_unavailable");
    return secret;
  },
  async destroy() {},
  destroyRequired: false,
};

const key = Symbol.for("helm.mail-credential-vault");
const store = globalThis as typeof globalThis & { [key]?: MailCredentialVault };

/** Composition-root registration only; never populated by request input. */
export function registerMailCredentialVault(vault: MailCredentialVault) {
  if (
    !vault ||
    typeof vault.seal !== "function" ||
    typeof vault.open !== "function" ||
    typeof vault.destroy !== "function" ||
    typeof vault.destroyRequired !== "boolean"
  ) {
    throw new Error("Mail credential vault must implement seal, open and destroy, and state destroyRequired");
  }
  if (store[key] && store[key] !== vault) throw new Error("Mail credential vault already registered");
  store[key] = vault;
}

export function getMailCredentialVault(): MailCredentialVault {
  return store[key] ?? defaultMailCredentialVault;
}
