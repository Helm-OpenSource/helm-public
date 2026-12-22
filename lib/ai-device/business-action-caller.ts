import "server-only";

import { ActorType, MembershipStatus, type Membership, type Prisma, type User, type Workspace } from "@prisma/client";
import { insertAuditLog, writeAuditLog } from "@/lib/audit";
import { externalScopeOf } from "@/lib/auth/external-member-scope";
import { db } from "@/lib/db";
import { readBusinessActionConfig } from "./business-action-contract";
import { classifyBusinessActionAccessToken, type BusinessActionCaller } from "./business-action-device";

// The route-level entry of the operator terminal's business channel, and the
// only Core caller of classifyBusinessActionAccessToken. A route opts in by
// calling it with its literal key before it reads the browser session; the
// session resolver itself never reads an Authorization header.
//
// Route key ("<path under app/api>:<METHOD>") -> the capability ID its caller
// needs among the connection's scopes. Each key is admitted by its own review.
export const CONTACT_CSV_CAPABILITIES = {
  preview: "platform.contact-csv.preview",
  import: "platform.contact-csv.run",
  result: "platform.contact-csv.result",
} as const;
export const CONTACT_CSV_ROUTES = {
  preview: "imports/csv/contacts/preview:POST",
  import: "imports/csv/contacts:POST",
  result: "imports/csv/contacts:GET",
} as const;

export const OPPORTUNITY_CSV_CAPABILITIES = {
  preview: "platform.opportunity-csv.preview",
  import: "platform.opportunity-csv.run",
  result: "platform.opportunity-csv.result",
} as const;
export const OPPORTUNITY_CSV_ROUTES = {
  preview: "imports/csv/opportunities/preview:POST",
  import: "imports/csv/opportunities:POST",
  result: "imports/csv/opportunities:GET",
} as const;

export const MEETING_CSV_CAPABILITIES = {
  preview: "platform.meeting-csv.preview",
  import: "platform.meeting-csv.run",
  result: "platform.meeting-csv.result",
} as const;
export const MEETING_CSV_ROUTES = {
  preview: "imports/csv/meetings/preview:POST",
  import: "imports/csv/meetings:POST",
  result: "imports/csv/meetings:GET",
} as const;

export const BUSINESS_ACTION_ROUTES: Readonly<Record<string, string>> = Object.freeze({
  "evolution/delta-events:GET": "platform.evolution-delta-events.list",
  [CONTACT_CSV_ROUTES.preview]: CONTACT_CSV_CAPABILITIES.preview,
  [CONTACT_CSV_ROUTES.import]: CONTACT_CSV_CAPABILITIES.import,
  [CONTACT_CSV_ROUTES.result]: CONTACT_CSV_CAPABILITIES.result,
  [OPPORTUNITY_CSV_ROUTES.preview]: OPPORTUNITY_CSV_CAPABILITIES.preview,
  [OPPORTUNITY_CSV_ROUTES.import]: OPPORTUNITY_CSV_CAPABILITIES.import,
  [OPPORTUNITY_CSV_ROUTES.result]: OPPORTUNITY_CSV_CAPABILITIES.result,
  [MEETING_CSV_ROUTES.preview]: MEETING_CSV_CAPABILITIES.preview,
  [MEETING_CSV_ROUTES.import]: MEETING_CSV_CAPABILITIES.import,
  [MEETING_CSV_ROUTES.result]: MEETING_CSV_CAPABILITIES.result,
  "evolution/insights:GET": "platform.evolution-insights.list",
  "evolution/patterns:GET": "platform.evolution-patterns.list",
  "evolution/skill-suggestions:GET": "platform.skill-suggestion.list",
  "evolution/strategy-suggestions:GET": "platform.strategy-suggestion.list",
  "blockers:GET": "platform.blocker.list",
  "commitments:GET": "platform.commitment.list",
  "blockers/[id]/terminal-status:GET": "platform.blocker.status-read",
  "blockers/[id]/terminal-status:POST": "platform.blocker.change-status",
  "blockers/[id]/terminal-resolve:POST": "platform.blocker.resolve",
  "blockers/references:GET": "platform.blocker.references",
  "commitments/[id]/terminal-status:GET": "platform.commitment.status-read",
  "commitments/[id]/terminal-status:POST": "platform.commitment.change-status",
  "commitments/references:GET": "platform.commitment.references",
  "meetings/[id]/blockers:POST": "platform.meeting-blocker.create",
  "meetings/[id]/commitments:POST": "platform.meeting-commitment.create",
  "meetings/[id]/memory-result:GET": "platform.meeting-memory.result",
  "conversation-capture/[sessionId]:GET": "platform.conversation-capture.get",
  "conversation-capture/[sessionId]/results:GET": "platform.conversation-capture.get",
  "helm-v2/runtime/cache-health:GET": "platform.runtime-cache.health",
  "helm-v2/runtime/consolidation/jobs:GET": "platform.runtime-consolidation-job.list",
  "helm-v2/runtime/memory/promote:POST": "platform.runtime-memory.promote-meeting",
  "helm-v2/runtime/memory/promote:GET": "platform.runtime-memory.promotion-result",
  "helm-v2/runtime/player-coach/queue:GET": "platform.runtime-player-coach.queue",
  "helm-v2/runtime/problem-spaces:GET": "platform.runtime-problem-space.list",
  "helm-v2/runtime/problem-spaces/[id]/brief:GET": "platform.runtime-problem-space.brief",
  "helm-v2/runtime/problem-spaces/[id]/brief/generate:POST": "platform.runtime-problem-space.brief-generate",
  "helm-v2/runtime/problem-spaces/[id]/brief/generate:GET": "platform.runtime-problem-space.brief-generation-result",
  "helm-v2/runtime/reflection/jobs:GET": "platform.runtime-reflection-job.list",
  "helm-v2/runtime/session-trace:GET": "platform.runtime-session.trace",
  "llm/logs:GET": "platform.llm-log.list",
  "memory/facts:GET": "platform.memory-fact.list",
  "memory/timeline:GET": "platform.memory.timeline",
  "settings/member-agent-connections/mine:GET": "platform.ai-access.list",
  "settings/member-agent-connections/session-receipt:GET": "platform.ai-access.session-receipt",
  "settings/org-admin/support-pack/guide:GET": "platform.support-pack.export-guide",
  "settings/org-admin/support-pack/receipt:GET": "platform.support-pack.export-receipt",
  "recommendations/[id]/explanation:GET": "platform.recommendation.explanation",
  "billing/v1/wallet:GET": "money.wallet.query",
  "billing/v1/topup-orders/[id]:GET": "money.topup-order.query",
});

// Outward codes, a closed set. A precise reason never leaves the server: it goes
// to the refusal audit row once the caller is identified, else to one log line.
const STATUS = { sign_in_required: 401, route_not_allowed: 403, cli_channel_misconfigured: 503, temporarily_unavailable: 503 } as const;
type OutwardCode = keyof typeof STATUS;
// null answers a bodiless 404: the channel or the route is off.
const REFUSALS = {
  channel_disabled: null, route_not_listed: null,
  token_invalid: "sign_in_required", token_expired: "sign_in_required", credential_revoked: "sign_in_required",
  standing_lost: "sign_in_required", malformed: "sign_in_required",
  route_unknown: "route_not_allowed", browser_context: "route_not_allowed", scope_missing: "route_not_allowed",
  role_refused: "route_not_allowed",
  misconfigured: "cli_channel_misconfigured",
} as const satisfies Record<string, OutwardCode | null>;
type RefusalReason = keyof typeof REFUSALS;
const BROWSER_CONTEXTS = new Set(["same-origin", "same-site", "cross-site"]);

export type BusinessActionRouteCaller =
  | { kind: "browser" }
  // The session's three records, read now; nothing else of the session (no
  // auth session, no access state), so a route needing more fails to compile.
  | { kind: "business_action"; user: Pick<User, "id" | "name">; membership: Membership; workspace: Workspace; connectionId: string; capability: string; route: string }
  | { kind: "refused"; response: Response };

const BROWSER = { kind: "browser" } as const;

// HELM_BUSINESS_ACTION_ROUTES: comma-separated route keys, empty by default. A
// value that is not a key misconfigures the entry instead of being ignored.
export function readBusinessActionRoutes(
  env: Readonly<Record<string, string | undefined>> = process.env,
  table: Readonly<Record<string, string>> = BUSINESS_ACTION_ROUTES,
): readonly string[] | null {
  const list = (env.HELM_BUSINESS_ACTION_ROUTES ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  return list.every((value) => Object.hasOwn(table, value)) ? list : null;
}

function answer(code: OutwardCode | null) {
  const headers = { "Cache-Control": "no-store" };
  if (code === null) return new Response(null, { status: 404, headers });
  return Response.json({ error: { code } }, { status: STATUS[code], headers });
}

// Fixed fields only: never a token, a request value or an error message.
function log(event: string, fields: Record<string, string>) {
  console.warn("[business-action]", JSON.stringify({ event, ...fields }));
}

function refuse(reason: RefusalReason, route: string): Extract<BusinessActionRouteCaller, { kind: "refused" }> {
  log("call_refused", { reason, route });
  return { kind: "refused", response: answer(REFUSALS[reason]) };
}

// After the caller is identified a refusal leaves one audit row. A failed row
// is logged and never turns the refusal into something else.
async function refuseIdentified(
  reason: "scope_missing" | "standing_lost" | "role_refused",
  caller: Pick<BusinessActionCaller, "workspaceId" | "userId" | "connectionId">, route: string, capability: string,
  client?: Prisma.TransactionClient,
): Promise<Response> {
  try {
    const input = {
      workspaceId: caller.workspaceId, userId: caller.userId, actor: "Operator terminal", actorType: ActorType.USER,
      actionType: "BUSINESS_ACTION_CALL_REFUSED", targetType: "MemberAgentConnection", targetId: caller.connectionId,
      summary: "拒绝业务操作终端调用", payload: { route, capability, code: reason },
    };
    if (client) await writeAuditLog(input, { client });
    else await writeAuditLog(input);
  } catch (error) {
    log("refusal_audit_failed", { route, error: errorForm(error) });
  }
  return answer(REFUSALS[reason]);
}

/**
 * Return a terminal read only after recording its identified access. A route
 * whose terminal answer has its own established shape passes `respond`; the
 * default is the `{ success, data }` envelope.
 */
export async function auditedBusinessActionRead<Data>(
  caller: Extract<BusinessActionRouteCaller, { kind: "business_action" }>,
  read: () => Promise<Data>,
  notFound?: () => Response,
  client?: Prisma.TransactionClient,
  respond: (data: Data) => Response = (data) => Response.json({ success: true, data }, { headers: { "Cache-Control": "no-store" } }),
): Promise<Response> {
  let event = "read_failed";
  try {
    const data = await read();
    if (data === null && notFound) return notFound();
    event = "read_audit_failed";
    const input = {
      workspaceId: caller.workspace.id, userId: caller.user.id, actor: "Operator terminal", actorType: ActorType.USER,
      actionType: "BUSINESS_ACTION_READ_SUCCEEDED", targetType: "MemberAgentConnection", targetId: caller.connectionId,
      summary: client ? "Operator terminal read" : "业务操作终端读取", payload: { route: caller.route, capability: caller.capability },
    };
    // Inside the read's transaction the row is inserted without reading it back, so a
    // narrowly scoped database identity needs INSERT on AuditLog and nothing more.
    if (client) await insertAuditLog(input, { client });
    else await writeAuditLog(input);
    return respond(data);
  } catch (error) {
    log(event, { route: caller.route, error: errorForm(error) });
    return answer("temporarily_unavailable");
  }
}

/** The closed set's bodiless 404, for a terminal caller asking for a record that is not there. */
export function businessActionNotFound(): Response {
  return answer(null);
}

export function businessActionUnavailable(): Response {
  return answer("temporarily_unavailable");
}

/**
 * A route's own role check turned down an operator terminal caller. The
 * terminal gets the closed set's 403 and one audit row, as for a missing
 * capability; a browser caller keeps the route's own refusal.
 */
export function refuseBusinessActionRole(
  caller: Extract<BusinessActionRouteCaller, { kind: "business_action" }>,
  client?: Prisma.TransactionClient,
): Promise<Response> {
  const identified = { workspaceId: caller.workspace.id, userId: caller.user.id, connectionId: caller.connectionId };
  return refuseIdentified("role_refused", identified, caller.route, caller.capability, client);
}

// The class name and a driver code such as P2024 only, both fixed shapes.
function errorForm(error: unknown) {
  const name = error instanceof Error && /^[A-Za-z]{1,64}$/.test(error.name) ? error.name : "unknown";
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,16}$/.test(code) ? `${name}:${code}` : name;
}

type CallerOptions = { table?: Readonly<Record<string, string>>; client?: Prisma.TransactionClient };
type IdentifiedRefusal = "scope_missing" | "standing_lost" | "role_refused";
type RefusalIdentity = Pick<BusinessActionCaller, "workspaceId" | "userId" | "connectionId">;

async function identifyBusinessAction(request: Request, route: string, options: CallerOptions):
  Promise<Extract<BusinessActionRouteCaller, { kind: "browser" | "refused" }> |
    { kind: "identified"; caller: BusinessActionCaller; capability: string }> {
  if (!readBusinessActionConfig()) return BROWSER;
  const header = request.headers.get("authorization");
  if (header === null) return BROWSER;
  const table = options.table ?? BUSINESS_ACTION_ROUTES;
  const routes = readBusinessActionRoutes(process.env, table);
  if (routes === null) return refuse("misconfigured", route);
  if (!Object.hasOwn(table, route)) return refuse("route_unknown", route);
  if (!routes.includes(route)) return refuse("route_not_listed", route);
  if (request.headers.has("cookie") || request.headers.has("origin")
    || BROWSER_CONTEXTS.has(request.headers.get("sec-fetch-site") ?? "")) return refuse("browser_context", route);
  const bearer = /^Bearer (hba_\S+)$/.exec(header);
  if (!bearer) return refuse("malformed", route);
  const caller = options.client ? await classifyBusinessActionAccessToken(bearer[1], { client: options.client })
    : await classifyBusinessActionAccessToken(bearer[1]);
  return caller.ok ? { kind: "identified", caller, capability: table[route] } : refuse(caller.code, route);
}

/**
 * Who is calling a route. With the channel off, or without an Authorization
 * header, the caller is the browser and the route resolves its session as
 * before. With one, the request is a business-action call and never falls back
 * to the browser session: the key must be both in the code's table and on the
 * deployment's list, a browser context (Cookie, Origin, or sec-fetch-site
 * same-origin / same-site / cross-site) is refused, and only `Bearer hba_…` is
 * classified. The connection must hold the key's capability, and the member's
 * records, role included, are read at this moment.
 *
 * `table` replaces the code's route table in tests only. `client` keeps the
 * authorization reads in the business action's transaction.
 */
export async function resolveBusinessActionCaller(
  request: Request, route: string, options: CallerOptions = {},
): Promise<BusinessActionRouteCaller> {
  try {
    const identity = await identifyBusinessAction(request, route, options);
    if (identity.kind !== "identified") return identity;
    const { caller, capability } = identity;
    if (!caller.scopes.includes(capability)) {
      return { kind: "refused", response: await refuseIdentified("scope_missing", caller, route, capability, options.client) };
    }
    const membership = await (options.client ?? db).membership.findUnique({
      // Handlers name the caller by ID and name; nothing more of the user is loaded.
      where: { id: caller.membershipId, workspaceId: caller.workspaceId, userId: caller.userId }, include: { user: { select: { id: true, name: true } }, workspace: true },
    });
    // The same live re-read the browser session makes before it seats a member.
    if (!membership || membership.status !== MembershipStatus.ACTIVE || externalScopeOf(membership) !== null) {
      return { kind: "refused", response: await refuseIdentified("standing_lost", caller, route, capability, options.client) };
    }
    const { user, workspace, ...member } = membership;
    return { kind: "business_action", user, membership: member, workspace, connectionId: caller.connectionId, capability, route };
  } catch (error) {
    console.error("[business-action]", JSON.stringify({ event: "call_failed", route, error: errorForm(error) }));
    return { kind: "refused", response: answer("temporarily_unavailable") };
  }
}

/** Implemented by the dedicated authenticator's independent refusal audit sink.
 * This data is emitted only after Core has identified the terminal. */
export type DedicatedMeetingRefusalAudit = (event: Readonly<RefusalIdentity & {
  route: typeof MEETING_CSV_ROUTES.import;
  capability: typeof MEETING_CSV_CAPABILITIES.import;
  code: IdentifiedRefusal;
}>) => Promise<void>;

async function refuseDedicatedMeetingCaller(
  code: IdentifiedRefusal, { workspaceId, userId, connectionId }: RefusalIdentity, audit?: DedicatedMeetingRefusalAudit,
): Promise<Extract<BusinessActionRouteCaller, { kind: "refused" }>> {
  const route = MEETING_CSV_ROUTES.import;
  if (!audit) log("refusal_audit_failed", { route, error: "dedicated_audit_unavailable" });
  else {
    try {
      await audit({ workspaceId, userId, connectionId, route, capability: MEETING_CSV_CAPABILITIES.import, code });
    } catch (error) {
      log("refusal_audit_failed", { route, error: errorForm(error) });
    }
  }
  return { kind: "refused", response: answer(REFUSALS[code]) };
}

type DedicatedMeetingCaller = Extract<BusinessActionRouteCaller, { kind: "browser" | "refused" }> | {
  kind: "business_action";
  user: { id: string };
  workspace: { id: string };
  membership: { id: string };
  connectionId: string;
  capability: string;
};

/** The private meeting preparation service uses a column-limited reader.
 * It never falls back to Core's app database or inserts into AuditLog. */
export async function resolveDedicatedMeetingCaller(
  request: Request, client: Prisma.TransactionClient, audit?: DedicatedMeetingRefusalAudit,
): Promise<DedicatedMeetingCaller> {
  const route = MEETING_CSV_ROUTES.import;
  if (!client) return { kind: "refused" as const, response: answer("temporarily_unavailable") };
  try {
    const identity = await identifyBusinessAction(request, route, { client });
    if (identity.kind !== "identified") return identity;
    const { caller, capability } = identity;
    if (!caller.scopes.includes(capability)) return await refuseDedicatedMeetingCaller("scope_missing", caller, audit);
    const membership = await client.membership.findUnique({
      where: { id: caller.membershipId, workspaceId: caller.workspaceId, userId: caller.userId },
      select: { id: true, role: true, status: true, accessScope: true },
    });
    if (!membership || membership.status !== MembershipStatus.ACTIVE || externalScopeOf(membership) !== null) {
      return await refuseDedicatedMeetingCaller("standing_lost", caller, audit);
    }
    if (membership.role !== "ADMIN" && membership.role !== "OWNER") {
      return await refuseDedicatedMeetingCaller("role_refused", caller, audit);
    }
    return {
      kind: "business_action" as const, user: { id: caller.userId }, workspace: { id: caller.workspaceId },
      membership: { id: membership.id }, connectionId: caller.connectionId, capability,
    };
  } catch (error) {
    console.error("[business-action]", JSON.stringify({ event: "call_failed", route, error: errorForm(error) }));
    return { kind: "refused" as const, response: answer("temporarily_unavailable") };
  }
}
