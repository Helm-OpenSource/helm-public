/** Registered external member scope keys. "unknown" is the closed fallback. */
export function isExternalMemberScopeKey(value: unknown): value is string {
  return typeof value === "string" && value !== "unknown" && /^[a-z][a-z0-9-]{1,62}$/.test(value);
}
