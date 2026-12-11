import { MembershipStatus, WorkspaceRole } from "@prisma/client";
import { vi } from "vitest";
import { db } from "@/lib/db";
import {
  decideMemberAgentConnection,
  requestMemberAgentConnection,
  type MemberMcpActor,
} from "@/lib/member-mcp/connection-service";
import { claimBusinessActionDevice, requestBusinessActionPairing } from "./business-action-device";
import { digestAiDeviceSecret } from "./device-contract";

// Fixtures for real-database tests of business-action callers. Route handlers
// classify on the database clock and take no fixture time, so every fixture
// here is dated by that clock.

export function enableBusinessActionChannel(routes: readonly string[]) {
  vi.stubEnv("HELM_MEMBER_MCP_ENABLED", "true");
  vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "true");
  vi.stubEnv("HELM_BUSINESS_ACTION_RESOURCE", "https://site.example.test/business-actions");
  vi.stubEnv("APP_URL", "https://issuer.example.test");
  vi.stubEnv("HELM_BUSINESS_ACTION_ROUTES", routes.join(","));
}

export async function databaseNow() {
  const [clock] = await db.$queryRaw<Array<{ now: Date }>>`SELECT UTC_TIMESTAMP(3) AS now`;
  if (!clock) throw new Error("No database clock.");
  return clock.now;
}

export type FixtureMember = { actor: MemberMcpActor; membershipId: string; workspaceId: string };

export async function createBusinessWorkspace(slug: string, capabilities: readonly string[]) {
  const workspace = await db.workspace.create({ data: {
    name: `Fixture ${slug}`, slug,
    featureFlagsJson: JSON.stringify({ memberMcp: true, businessActionAccess: true, businessActionCapabilities: capabilities }),
  } });
  return workspace.id;
}

// Joined a day before now, which an approval decided now requires.
export async function addBusinessMember(workspaceId: string, email: string, role: WorkspaceRole, now: Date): Promise<FixtureMember> {
  const user = await db.user.findUnique({ where: { email } }) ?? await db.user.create({ data: { name: `Fixture ${role}`, email } });
  const membership = await db.membership.create({ data: {
    workspaceId, userId: user.id, status: MembershipStatus.ACTIVE, role, joinedAt: new Date(now.getTime() - 86_400_000),
  } });
  return { actor: { userId: user.id, name: user.name, role, membershipActive: true }, membershipId: membership.id, workspaceId };
}

let network = 0;

// Requested by the member, approved by someone else, then paired and claimed
// through the device flow (the website binding step is replaced by its result).
export async function claimBusinessAccessToken(member: FixtureMember, approver: FixtureMember, scopeIds: string[], now: Date) {
  const requested = await requestMemberAgentConnection({
    workspaceId: member.workspaceId, membershipId: member.membershipId, actor: member.actor, clientType: "operator_cli",
    deviceLabel: "Fixture terminal", resourceType: "business_action", scopeIds, now,
  });
  await decideMemberAgentConnection({ workspaceId: member.workspaceId, connectionId: requested.id, actor: approver.actor, decision: "approve", now });
  const connection = await db.memberAgentConnection.findUniqueOrThrow({ where: { id: requested.id } });
  // A separate source network per pairing keeps the per-source pairing limit out of the way.
  const pair = await requestBusinessActionPairing({ deviceLabel: "Fixture laptop", source: `198.51.${++network}.7`, now });
  await db.aiDevicePairing.update({ where: { pollDigest: digestAiDeviceSecret(pair.pollSecret) }, data: {
    status: "bound", boundConnectionId: connection.id, boundVersion: connection.version, codeDigest: null,
    passwordSetAt: (await db.user.findUniqueOrThrow({ where: { id: member.actor.userId } })).passwordSetAt,
    membershipJoinedAt: (await db.membership.findUniqueOrThrow({ where: { id: member.membershipId } })).joinedAt,
  } });
  const claimed = await claimBusinessActionDevice(pair.pollSecret);
  if (claimed.status !== "claimed") throw new Error(`Fixture credential not claimed: ${claimed.status}`);
  return { accessToken: claimed.accessToken, connectionId: connection.id };
}

export function businessRequest(url: string, token: string | null, headers: Record<string, string> = {}) {
  return new Request(url, { headers: { ...(token === null ? {} : { authorization: `Bearer ${token}` }), ...headers } });
}
