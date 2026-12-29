import "server-only";

type Scope = { workspaceId: string; userId: string; membershipId: string; audiencePin: string | null };
type ResolveSeat = (scope: Readonly<Scope>) => Promise<{ seatRef: string; active: boolean } | null>;
const key = Symbol.for("helm.seat-device.personal-seat");
const host = globalThis as typeof globalThis & { [key]?: ResolveSeat };

// The trusted host validates the registration, pin, enablement and active
// seat. Without a resolver a personal authorization cannot be claimed.
export function registerPersonalSeatResolver(resolve: ResolveSeat) {
  if (typeof resolve !== "function" || (host[key] && host[key] !== resolve)) throw new Error("Invalid personal seat resolver");
  host[key] = resolve;
}

export async function personalSeatIdentity(scope: Scope, owner: string, role: string, displayName: string) {
  if (!owner || owner !== scope.userId || role !== "OWNER") return null;
  const seat = await resolveActivePersonalSeat(scope);
  if (!seat) return "workspace_not_enabled" as const;
  return { subjectId: "user:" + owner, kind: "consumer" as const, displayName, workspace: null,
    roles: ["collector_seat"] as ["collector_seat"], seat };
}

export async function resolveActivePersonalSeat(scope: Scope) {
  const seat = await host[key]?.(Object.freeze({ ...scope }));
  if (!seat || seat.active !== true || typeof seat.seatRef !== "string" || !/^[\w.:-]{1,128}$/.test(seat.seatRef)) {
    return null;
  }
  return { seatRef: seat.seatRef, active: true as const };
}

export function hasPersonalSeatResolver() {
  return typeof host[key] === "function";
}
