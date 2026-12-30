import { AUTH_SESSION_PROVIDER_TYPES } from "./provider-seam";

/** Off unless the deployment sets it to `true`: absent, empty and malformed values are all off. */
export function isEmailEntryEnabled(environment: { HELM_AUTH_EMAIL_ENTRY_ENABLED?: string } = { HELM_AUTH_EMAIL_ENTRY_ENABLED: process.env.HELM_AUTH_EMAIL_ENTRY_ENABLED }) {
  return environment.HELM_AUTH_EMAIL_ENTRY_ENABLED?.trim().toLowerCase() === "true";
}

export function isSessionProviderAllowed(provider: string | null | undefined) {
  if (isEmailEntryEnabled()) return true;
  return typeof provider === "string" &&
    Object.values(AUTH_SESSION_PROVIDER_TYPES).some(value => value === provider && value !== AUTH_SESSION_PROVIDER_TYPES.EMAIL_ENTRY);
}
