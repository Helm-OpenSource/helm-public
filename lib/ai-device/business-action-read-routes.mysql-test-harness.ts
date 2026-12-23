import { WorkspaceRole } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { db } from "@/lib/db";
import { MEMBER_MCP_TOKEN_PREFIX } from "@/lib/member-mcp/contract";
import { revokeMemberAgentConnection } from "@/lib/member-mcp/connection-service";
import { mintAiDeviceSecret } from "./device-contract";
import {
  addBusinessMember,
  businessRequest,
  claimBusinessAccessToken,
  createBusinessWorkspace,
  databaseNow,
  enableBusinessActionChannel,
  type FixtureMember,
} from "./business-action.mysql-test-fixtures";

// One real-database suite for read routes behind the business-action entry.
// Two workspaces get the same rows, each carrying its own marker; every key
// is called by the website and by the terminal for the same member, and by
// each refused credential.

export type OperatorReadRoute<Seeded> = {
  key: string;
  capability: string;
  // Calls the handler for `seeded`, the rows of one workspace.
  get: (request: Request, seeded: Seeded) => Promise<Response>;
  path: (seeded: Seeded) => string;
  // A call-counter on code the handler runs only once past the entry.
  reached: Mock;
  // When the browser and terminal reach different services, count both.
  terminalReached?: Mock;
  // Text the answer shows for one workspace's rows. Defaults to the marker itself.
  shows?: (marker: Marker) => string;
  // For a route that hands the terminal a summary: the terminal's answer, given
  // the website's to the same member. Defaults to the website's answer itself.
  terminal?: (website: unknown) => unknown;
  // Text the website shows for one workspace's rows and the terminal must not.
  withheld?: (marker: Marker) => string[];
  // For a route that reads one record: rows that name a record that is not there.
  missing?: Seeded;
  // false: the terminal writes none of the website's analytics events.
  terminalEvents?: false;
};
type Marker = "alpha" | "beta";
// The session functions a route's website path calls, wrapped call-counters on the real ones.
export type WebsiteSession = Partial<Record<
  "requireCurrentUser" | "getCurrentWorkspace" | "getCurrentWorkspaceSession" | "getCurrentWorkspaceSessionOrNull", Mock>>;

const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
const write = "fixture.record-change.submit";
// Another read, offered but behind no route, so a one-route suite still has a read that is not the route's.
const spareRead = "fixture.record.read";
const site = "https://site.example.test";
let fixtureSequence = 0;

export function describeOperatorReadRoutes<Seeded>(title: string, options: {
  routes: OperatorReadRoute<Seeded>[];
  seed: (workspaceId: string, marker: Marker, suffix: string) => Promise<Seeded>;
  website: WebsiteSession;
  // A role the routes themselves refuse: its member, holding the reads, gets the closed set's refusal
  // on the terminal and the route's own answer on the website.
  refusedRole?: WorkspaceRole;
  // The role of the member who reads, in both workspaces. Defaults to OPERATOR; a route
  // limited to admins is read by an admin, and its refusal covered with `refusedRole`.
  readerRole?: WorkspaceRole;
}) {
  const { routes, website, readerRole = WorkspaceRole.OPERATOR } = options;
  const suffix = `${process.pid.toString(36)}-${Date.now().toString(36)}-${++fixtureSequence}`;
  // Several routes may share one capability.
  const reads = [...new Set(routes.map((route) => route.capability))];
  const offer = (capabilities: string[]) => JSON.stringify({ memberMcp: true, businessActionAccess: true, businessActionCapabilities: capabilities });

  (databaseUrl ? describe.sequential : describe.skip)(title, () => {
    let home: string;
    let other: string;
    const seeded = {} as Record<Marker, Seeded>;
    const member = {} as Record<"operator" | "approver" | "second" | "refused" | "otherOperator" | "otherApprover", FixtureMember>;
    const tokens = {} as Record<"full" | "writeOnly" | "firstOnly" | "secondOnly" | "revoked" | "aiClient" | "refused" | "other", string>;
    const connections = {} as Record<keyof typeof tokens, string>;

    beforeAll(async () => {
      if (process.env.DATABASE_URL !== databaseUrl) throw new Error("Use the isolated fixture database.");
      enableBusinessActionChannel(routes.map((route) => route.key));
      const now = await databaseNow();
      home = await createBusinessWorkspace(`business-reads-home-${suffix}`, [...reads, spareRead, write]);
      other = await createBusinessWorkspace(`business-reads-other-${suffix}`, [...reads, spareRead, write]);
      seeded.alpha = await options.seed(home, "alpha", suffix);
      seeded.beta = await options.seed(other, "beta", suffix);
      const email = (label: string) => `business-reads-${label}-${suffix}@example.test`;
      member.operator = await addBusinessMember(home, email("operator"), readerRole, now);
      member.approver = await addBusinessMember(home, email("approver"), WorkspaceRole.ADMIN, now);
      member.second = await addBusinessMember(home, email("second"), WorkspaceRole.OPERATOR, now);
      // The same person as the operator, in another workspace.
      member.otherOperator = await addBusinessMember(other, email("operator"), readerRole, now);
      member.otherApprover = await addBusinessMember(other, email("other-approver"), WorkspaceRole.ADMIN, now);
      const claim = async (name: keyof typeof tokens, who: FixtureMember, approver: FixtureMember, scopes: string[]) => {
        const claimed = await claimBusinessAccessToken(who, approver, scopes, now);
        tokens[name] = claimed.accessToken;
        connections[name] = claimed.connectionId;
      };
      await claim("full", member.operator, member.approver, reads);
      await claim("writeOnly", member.operator, member.approver, [write]);
      await claim("firstOnly", member.operator, member.approver, [reads[0]!]);
      await claim("secondOnly", member.operator, member.approver, [reads[1] ?? spareRead]);
      await claim("revoked", member.second, member.approver, reads);
      await revokeMemberAgentConnection({ workspaceId: home, connectionId: connections.revoked, actor: member.second.actor, now });
      // A business credential whose connection is not the operator terminal's.
      await claim("aiClient", member.second, member.approver, reads);
      await db.memberAgentConnection.update({ where: { id: connections.aiClient }, data: { clientType: "codex" } });
      await claim("other", member.otherOperator, member.otherApprover, [...reads, write]);
      if (options.refusedRole) {
        member.refused = await addBusinessMember(home, email("refused"), options.refusedRole, now);
        await claim("refused", member.refused, member.approver, reads);
      }
    });
    beforeEach(() => {
      for (const spy of [...Object.values(website), ...routes.flatMap((route) => [route.reached, route.terminalReached])]) spy?.mockClear();
    });
    afterAll(async () => {
      vi.unstubAllEnvs();
      await db.$disconnect();
    });

    const get = (route: OperatorReadRoute<Seeded>, rows: Seeded, token: string | null, headers: Record<string, string> = {}) =>
      route.get(businessRequest(`${site}${route.path(rows)}`, token, headers), rows);
    const shows = (route: OperatorReadRoute<Seeded>, marker: Marker) => (route.shows ?? ((value: Marker) => value))(marker);
    const auditRows = (workspaceId: string) => db.auditLog.count({ where: { workspaceId } });
    const events = (workspaceId: string) => db.eventLog.findMany({ where: { workspaceId }, select: { id: true } });
    // The event rows written since `before`, without their IDs and times, in a stable order.
    async function eventsSince(workspaceId: string, before: Array<{ id: string }>) {
      const seen = new Set(before.map((row) => row.id));
      const rows = await db.eventLog.findMany({
        where: { workspaceId, id: { notIn: [...seen] } },
        select: { userId: true, eventName: true, eventCategory: true, targetType: true, targetId: true, metadata: true, sessionId: true, sourcePage: true },
      });
      return rows.map((row) => JSON.stringify(row)).sort();
    }
    const refusalRows = (connectionId: string) => db.auditLog.findMany({
      where: { targetId: connectionId, actionType: "BUSINESS_ACTION_CALL_REFUSED" }, select: { payload: true },
    });
    // The website path, signed in as `who`: the session functions answer with the member's own records.
    async function asWebsite<T>(who: FixtureMember, call: () => Promise<T>) {
      const membership = await db.membership.findUniqueOrThrow({
        where: { id: who.membershipId },
        include: { user: { include: { memberships: { include: { workspace: true } } } }, workspace: { include: { billingAccount: true, trialState: true, workerEntitlements: true } } },
      });
      website.requireCurrentUser?.mockResolvedValue(membership.user);
      website.getCurrentWorkspace?.mockResolvedValue(membership.workspace);
      const session = {
        authSessionId: `fixture-${suffix}`, user: membership.user, membership, workspace: membership.workspace, accessState: "ACTIVE",
      };
      website.getCurrentWorkspaceSession?.mockResolvedValue(session);
      website.getCurrentWorkspaceSessionOrNull?.mockResolvedValue(session);
      try {
        return await call();
      } finally {
        // Back to the real session functions, call counts cleared.
        for (const spy of Object.values(website)) spy?.mockReset();
      }
    }
    const neitherReached = (route: OperatorReadRoute<Seeded>) => {
      for (const spy of Object.values(website)) expect(spy).not.toHaveBeenCalled();
      expect(route.reached).not.toHaveBeenCalled();
      if (route.terminalReached) expect(route.terminalReached).not.toHaveBeenCalled();
    };

    describe.each(routes)("$key", (route) => {
      it("answers the terminal what the website answers the same member, and writes the same rows", async () => {
        const beforeWebsite = await events(home);
        const browser = await asWebsite(member.operator, () => get(route, seeded.alpha, null));
        const websiteEvents = await eventsSince(home, beforeWebsite);
        expect(route.reached).toHaveBeenCalledTimes(1);
        if (route.terminalReached) expect(route.terminalReached).not.toHaveBeenCalled();
        const beforeTerminal = await events(home);
        const terminal = await get(route, seeded.alpha, tokens.full);
        const terminalEvents = await eventsSince(home, beforeTerminal);
        for (const spy of Object.values(website)) expect(spy).not.toHaveBeenCalled();
        expect(route.reached).toHaveBeenCalledTimes(route.terminalReached ? 1 : 2);
        if (route.terminalReached) expect(route.terminalReached).toHaveBeenCalledTimes(1);
        expect([browser.status, terminal.status]).toEqual([200, 200]);
        const body = await terminal.json();
        const websiteBody = await browser.json();
        expect(body).toEqual(route.terminal ? route.terminal(websiteBody) : websiteBody);
        for (const text of route.withheld?.("alpha") ?? []) {
          expect(JSON.stringify(websiteBody)).toContain(text);
          expect(JSON.stringify(body)).not.toContain(text);
        }
        expect(JSON.stringify(body)).toContain(shows(route, "alpha"));
        expect(JSON.stringify(body)).not.toContain(shows(route, "beta"));
        expect(terminalEvents).toEqual(route.terminalEvents === false ? [] : websiteEvents);
      });

      const { missing: absent } = route;
      if (absent) it("answers the terminal the closed set's bodiless 404 for a record that is not there", async () => {
        const missing = (token: string | null) => get(route, absent, token);
        const before = await auditRows(home);
        const browser = await asWebsite(member.operator, () => missing(null));
        expect(browser.status).toBe(404);
        expect(await browser.text()).not.toBe("");
        const terminal = await missing(tokens.full);
        expect([terminal.status, terminal.headers.get("cache-control"), await terminal.text()]).toEqual([404, "no-store", ""]);
        expect(await auditRows(home)).toBe(before);
      });

      it("reads only the credential's own workspace, and refuses there once its workspace stops offering the read", async () => {
        const own = JSON.stringify(await (await get(route, seeded.beta, tokens.other)).json());
        expect(own).toContain(shows(route, "beta"));
        expect(own).not.toContain(shows(route, "alpha"));
        // Asked for the other workspace's rows by their IDs, the route answers from the caller's workspace only.
        const across = await get(route, seeded.alpha, tokens.other);
        expect(await across.text()).not.toContain(shows(route, "alpha"));
        const audits = await auditRows(other);
        const eventsBefore = (await events(other)).length;
        await db.workspace.update({ where: { id: other }, data: { featureFlagsJson: offer([write]) } });
        try {
          route.reached.mockClear();
          route.terminalReached?.mockClear();
          const refused = await get(route, seeded.beta, tokens.other);
          expect([refused.status, await refused.text()]).toEqual([403, JSON.stringify({ error: { code: "route_not_allowed" } })]);
          neitherReached(route);
          expect(await auditRows(other)).toBe(audits + 1);
          expect(await events(other)).toHaveLength(eventsBefore);
        } finally {
          await db.workspace.update({ where: { id: other }, data: { featureFlagsJson: offer([...reads, spareRead, write]) } });
        }
      });

      const notAllowed = [403, JSON.stringify({ error: { code: "route_not_allowed" } })];
      const signInAgain = [401, JSON.stringify({ error: { code: "sign_in_required" } })];
      // Capabilities are exact: another read does not open this one.
      const otherRead = route.capability === reads[0] ? "secondOnly" : "firstOnly";
      // `audited`: the connection that gets the one refusal row, once the caller is identified.
      const refusals: Array<{ name: string; token: () => string; headers?: Record<string, string>; answer: (string | number)[]; audited?: keyof typeof tokens }> = [
        { name: "a credential holding another read only", token: () => tokens[otherRead], answer: notAllowed, audited: otherRead },
        { name: "a write-only credential", token: () => tokens.writeOnly, answer: notAllowed, audited: "writeOnly" },
        { name: "a revoked credential", token: () => tokens.revoked, answer: signInAgain },
        { name: "a credential sent with a browser Cookie", token: () => tokens.full, headers: { cookie: "fixture=1" }, answer: notAllowed },
        { name: "a credential sent from a page", token: () => tokens.full, headers: { "sec-fetch-site": "same-origin" }, answer: notAllowed },
        { name: "a business credential of an AI client connection", token: () => tokens.aiClient, answer: signInAgain },
        { name: "a member AI client credential", token: () => `${MEMBER_MCP_TOKEN_PREFIX}${"A".repeat(43)}`, answer: signInAgain },
        { name: "a read-only AI device credential", token: () => mintAiDeviceSecret("access").value, answer: signInAgain },
      ];

      it.each(refusals)("refuses $name with no read, no event and the expected audit rows", async ({ token, headers, answer, audited }) => {
        const before = await auditRows(home);
        const eventsBefore = (await events(home)).length;
        const rowsBefore = audited ? (await refusalRows(connections[audited])).length : 0;
        const response = await get(route, seeded.alpha, token(), headers);
        expect([response.status, await response.text()]).toEqual(answer);
        expect(response.headers.get("cache-control")).toBe("no-store");
        neitherReached(route);
        expect(await events(home)).toHaveLength(eventsBefore);
        expect(await auditRows(home)).toBe(before + (audited ? 1 : 0));
        if (audited) {
          const rows = (await refusalRows(connections[audited])).map((row) => JSON.parse(row.payload ?? "null"));
          expect(rows).toHaveLength(rowsBefore + 1);
          expect(rows.filter((row) => row.route === route.key)).toEqual([{ route: route.key, capability: route.capability, code: "scope_missing" }]);
        }
      });
    });

    // The route's own role check refuses the terminal as the entry refuses a missing
    // capability: the closed set's 403 and one audit row. The website keeps the route's answer.
    if (options.refusedRole) describe.each(routes)("$key for a role the route refuses", (route) => {
      it("refuses the terminal from the closed set with one audit row, and keeps the website's own refusal", async () => {
        const beforeWebsite = await auditRows(home);
        const browser = await asWebsite(member.refused, () => get(route, seeded.alpha, null));
        const websiteBody = await browser.text();
        expect(browser.status).toBe(403);
        expect(websiteBody).not.toContain("route_not_allowed");
        expect(await auditRows(home)).toBe(beforeWebsite);
        route.reached.mockClear();
        route.terminalReached?.mockClear();
        const beforeTerminal = await auditRows(home);
        const terminal = await get(route, seeded.alpha, tokens.refused);
        expect([terminal.status, terminal.headers.get("cache-control"), await terminal.text()])
          .toEqual([403, "no-store", JSON.stringify({ error: { code: "route_not_allowed" } })]);
        neitherReached(route);
        expect(await auditRows(home)).toBe(beforeTerminal + 1);
        const rows = (await refusalRows(connections.refused)).map((row) => JSON.parse(row.payload ?? "null"));
        expect(rows.filter((row) => row.route === route.key)).toEqual([{ route: route.key, capability: route.capability, code: "role_refused" }]);
      });
    });

    it("leaves the website path unchanged while the channel is off", async () => {
      vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "false");
      try {
        for (const route of routes) {
          const answer = await asWebsite(member.operator, async () => {
            const response = await get(route, seeded.alpha, tokens.full);
            expect(Object.values(website).some((spy) => spy && spy.mock.calls.length > 0)).toBe(true);
            return response;
          });
          expect(answer.status).toBe(200);
          expect(JSON.stringify(await answer.json())).toContain(shows(route, "alpha"));
        }
      } finally {
        vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "true");
      }
    });
  });
}
