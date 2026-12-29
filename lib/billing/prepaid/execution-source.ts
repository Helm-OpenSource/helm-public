import "server-only";

// Static server assembly slot. The default build has no execution identity.
// A reviewed execution host must match its own client and the exact lease
// it acquired from the exclusive supervisor, checking liveness on every call.
export type ExecutionIdentity = Readonly<{
  deployment: string; serverId: string; schema: string; httpUser: string; executionUser: string;
}>;

export function executionIdentity(_client: unknown, _lease: object): ExecutionIdentity | null {
  return null;
}
