// Scopes a personal access key may carry, kept by hand rather than derived from the shared read list, so a scope
// added there later never reaches a key without its own review. The first version carries these five read scopes
// (a product decision). Client-safe: no server imports.
export const PERSONAL_KEY_SCOPES = [
  "identity.read",
  "principal.read",
  "ops.followup.read",
  "management.report.read",
  "ops.lines.read",
] as const;

export type PersonalKeyScope = (typeof PERSONAL_KEY_SCOPES)[number];

export function isPersonalKeyScope(scope: string): scope is PersonalKeyScope {
  return (PERSONAL_KEY_SCOPES as readonly string[]).includes(scope);
}
