import { createHash, randomUUID } from "node:crypto";
import { Prisma, WorkspaceRole } from "@prisma/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import Page from "@/app/operator-device/confirmations/[confirmationRef]/page";
import { POST } from "@/app/api/settings/operator-device/confirmations/[confirmationRef]/route";
import { hashPassword } from "@/lib/auth/formal-auth";
import { AUTH_SESSION_PROVIDER_TYPES } from "@/lib/auth/provider-seam";
import { ACTIVE_WORKSPACE_COOKIE, SESSION_ID_COOKIE } from "@/lib/auth/session-cookies";
import { db } from "@/lib/db";
import { runWithWriteConflictRetry } from "@/lib/db/conflict-aware-write";
import { UI_LOCALE_COOKIE } from "@/lib/i18n/config";
import { prepareBusinessActionConfirmation } from "./business-action-confirmation";
import { businessActionConfirmationApiPath } from "./business-action-confirmation-paths";
import { addBusinessMember, claimBusinessAccessToken, createBusinessWorkspace, databaseNow, enableBusinessActionChannel } from "./business-action.mysql-test-fixtures";

const cookie = vi.hoisted(() => ({ sessionKey: "", workspaceId: "" }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get(name: string) {
      if (name === SESSION_ID_COOKIE) return { value: cookie.sessionKey };
      if (name === ACTIVE_WORKSPACE_COOKIE) return { value: cookie.workspaceId };
      if (name === UI_LOCALE_COOKIE) return { value: "en-US" };
    },
  }),
}));

const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
if (process.env.HELM_CONFIRMATION_MYSQL_TEST === "1" && !databaseUrl) {
  throw new Error("Confirmation website tests require an isolated MySQL URL.");
}
const mysql = databaseUrl ? describe.sequential : describe.skip;
const capability = "fixture.record.approve";
const route = "fixture/records:POST";
const issuer = "https://issuer.example.test";
const summary = "Approve record ••• 1 <sample>";
const password = `Fixture-${randomUUID()}`;

mysql("operator terminal action confirmation website against MySQL", () => {
  let workspaceId: string, otherWorkspaceId: string, userId: string, membershipId: string, connectionId: string;
  let ownerKey: string, otherUserKey: string, wrongWorkspaceKey: string, nonPasswordKey: string, unseatedKey: string;
  let unseatedSessionId: string;

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== databaseUrl) throw new Error("Use the isolated fixture database.");
    enableBusinessActionChannel([route]);
    const now = await databaseNow();
    const suffix = randomUUID();
    const email = `website-operator-${suffix}@example.test`;
    workspaceId = await createBusinessWorkspace(`website-confirmation-${suffix}`, [capability]);
    otherWorkspaceId = await createBusinessWorkspace(`website-other-${suffix}`, [capability]);
    const operator = await addBusinessMember(workspaceId, email, WorkspaceRole.OPERATOR, now);
    const admin = await addBusinessMember(workspaceId, `website-admin-${suffix}@example.test`, WorkspaceRole.ADMIN, now);
    await addBusinessMember(otherWorkspaceId, email, WorkspaceRole.OPERATOR, now);
    userId = operator.actor.userId;
    membershipId = operator.membershipId;
    cookie.workspaceId = workspaceId;
    await db.user.update({ where: { id: userId }, data: { passwordHash: hashPassword(password), passwordSetAt: now } });
    ({ connectionId } = await claimBusinessAccessToken(operator, admin, [capability], now));

    async function session(subject: string, scope: string | null, providerType: string = AUTH_SESSION_PROVIDER_TYPES.PASSWORD) {
      const key = randomUUID();
      const row = await db.authSession.create({ data: {
        userId: subject, activeWorkspaceId: scope, providerType,
        sessionKeyHash: createHash("sha256").update(key).digest("hex"),
        expiresAt: new Date(now.getTime() + 3_600_000),
      } });
      return { key, id: row.id };
    }
    ownerKey = (await session(userId, workspaceId)).key;
    otherUserKey = (await session(admin.actor.userId, workspaceId)).key;
    wrongWorkspaceKey = (await session(userId, otherWorkspaceId)).key;
    nonPasswordKey = (await session(userId, workspaceId, AUTH_SESSION_PROVIDER_TYPES.EMAIL_ENTRY)).key;
    ({ key: unseatedKey, id: unseatedSessionId } = await session(userId, null));
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.$disconnect();
  });

  async function ticket(reauth = false) {
    const intent = {
      operationKey: randomUUID(), body: { reference: "synthetic-record", version: 1 }, approval: { kind: "presence" } as const, reauth,
    };
    const row = await runWithWriteConflictRetry(
      () => db.$transaction(
        tx => prepareBusinessActionConfirmation(tx, { userId, workspaceId, connectionId, capability, route }, intent, summary),
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
      { maxAttempts: 8 },
    );
    cookie.sessionKey = ownerKey;
    return row.confirmationRef;
  }

  function routeContext(confirmationRef: string) {
    return { params: Promise.resolve({ confirmationRef }) };
  }

  async function decide(ref: string, body: object, options: { origin?: string; site?: string; contentType?: string } = {}) {
    return POST(new Request(`${issuer}${businessActionConfirmationApiPath(ref)}`, {
      method: "POST",
      headers: {
        origin: options.origin ?? issuer, "sec-fetch-site": options.site ?? "same-origin",
        "content-type": options.contentType ?? "application/json",
      },
      body: JSON.stringify(body),
    }), routeContext(ref));
  }

  function stored(ref: string) {
    return db.businessActionConfirmation.findUniqueOrThrow({ where: { id: ref } });
  }

  it("closes both website entries while the channel is disabled", async () => {
    const ref = await ticket();
    vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "false");
    try {
      await expect(Page(routeContext(ref))).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
      const answer = await decide(ref, { kind: "confirm" });
      expect(answer.status).toBe(404);
      expect(await answer.text()).toBe("");
      expect(answer.headers.get("cache-control")).toBe("no-store");
      expect((await stored(ref)).status).toBe("pending");
    } finally {
      vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "true");
    }
  });

  it("checks same origin, browser site and JSON shape before deciding", async () => {
    const ref = await ticket();
    const bad = [
      await decide(ref, { kind: "confirm" }, { origin: "https://other.example.test" }),
      await decide(ref, { kind: "confirm" }, { site: "same-site" }),
      await decide(ref, { kind: "confirm" }, { contentType: "text/plain" }),
      await decide(ref, { kind: "confirm", workspaceId }),
      await decide(ref, { kind: "reject", password }),
    ];
    expect(bad.map(answer => answer.status)).toEqual([403, 403, 400, 400, 400]);
    expect(bad.map(answer => answer.headers.get("cache-control"))).toEqual(Array(5).fill("no-store"));
    expect((await stored(ref)).status).toBe("pending");
  });

  it("conceals the ticket from a different person or active workspace and refuses other providers", async () => {
    const ref = await ticket();
    const missing = await decide(randomUUID(), { kind: "confirm" });
    expect(missing.status).toBe(404);
    for (const key of [otherUserKey, wrongWorkspaceKey, nonPasswordKey, unseatedKey, ""]) {
      cookie.sessionKey = key;
      await expect(Page(routeContext(ref))).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
      const answer = await decide(ref, { kind: "confirm" });
      if (key === otherUserKey || key === wrongWorkspaceKey) {
        expect([answer.status, await answer.text()]).toEqual([missing.status, ""]);
      } else {
        expect(answer.status).toBe(401);
      }
    }
    expect((await db.authSession.findUniqueOrThrow({ where: { id: unseatedSessionId } })).activeWorkspaceId).toBeNull();
    expect((await stored(ref)).status).toBe("pending");
  });

  it("refuses an external membership on both entries", async () => {
    const ref = await ticket();
    const where = { id: membershipId };
    await db.membership.update({ where, data: { accessScope: "fixture-external" } });
    try {
      await expect(Page(routeContext(ref))).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
      const answer = await decide(ref, { kind: "confirm" });
      expect([answer.status, await answer.text()]).toEqual([404, ""]);
      expect((await stored(ref)).status).toBe("pending");
    } finally {
      await db.membership.update({ where, data: { accessScope: null } });
    }
  });

  it("renders the original summary as text and stores a password-backed confirmation without executing", async () => {
    const ref = await ticket(true);
    const before = await db.workspace.findUniqueOrThrow({ where: { id: workspaceId } });
    const html = renderToStaticMarkup(await Page(routeContext(ref)));
    expect(html).toContain("Approve fixture · record");
    expect(html).toContain("Approve record ••• 1 &lt;sample&gt;");
    expect(html).toContain("Fixture terminal");
    expect(html).toContain("<time dateTime=");
    expect(html).toContain('type="password"');
    expect(html).not.toContain(password);
    expect((await decide(ref, { kind: "confirm" })).status).toBe(401);
    expect((await decide(ref, { kind: "confirm", password: "incorrect" })).status).toBe(400);
    expect((await stored(ref)).status).toBe("pending");

    const answer = await decide(ref, { kind: "confirm", password });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ state: "confirmed" });
    expect(await stored(ref)).toMatchObject({ status: "confirmed", method: "website", passwordVerifiedAt: expect.any(Date) });
    const after = renderToStaticMarkup(await Page(routeContext(ref)));
    expect(after).toContain("Action confirmed.");
    expect(after).not.toContain('type="password"');
    expect((await db.workspace.findUniqueOrThrow({ where: { id: workspaceId } })).name).toBe(before.name);
  });

  it("does not ask for a password on a session-only action", async () => {
    const ref = await ticket();
    const html = renderToStaticMarkup(await Page(routeContext(ref)));
    expect(html).toContain("Confirm action");
    expect(html).not.toContain('type="password"');
    const answer = await decide(ref, { kind: "confirm" });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ state: "confirmed" });
    expect((await stored(ref)).passwordVerifiedAt).toBeNull();
  });

  it("allows refusal without the password even when confirmation requires it", async () => {
    const ref = await ticket(true);
    const answer = await decide(ref, { kind: "reject" });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ state: "rejected" });
    expect((await stored(ref)).status).toBe("rejected");
  });
});
