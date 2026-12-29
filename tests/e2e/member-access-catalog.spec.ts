import { createHash, randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { expect, test } from "@playwright/test";
import { FIRST_PARTY_CORE_WORKERS, FUTURE_ADD_ON_WORKERS } from "../../lib/billing/add-on-worker-commercial";

const url = new URL(process.env.DATABASE_URL!);
if (url.hostname !== "localhost" && url.hostname !== "127.0.0.1") {
  throw new Error("Disposable loopback database required");
}
if (!["/helm_password_ci", "/helm_browser_ci", "/helm_access_catalog_fixture"].includes(url.pathname)) {
  throw new Error("Disposable catalog database required");
}

const db = new PrismaClient();
const workspaces: string[] = [];
const users: string[] = [];
const now = new Date();
const future = new Date(now.getTime() + 3_600_000);
const yesterday = new Date(now.getTime() - 86_400_000);
const policy = {
  memberMcp: true,
  memberMcpApprovedClients: ["codex"],
  sharedBusinessAiAccess: true,
  sharedBusinessAiDestinationPolicies: { codex: "synthetic-destination" },
  businessActionAccess: true,
  businessActionCapabilities: [
    "platform.blocker.list", "platform.commitment.list", "platform.llm-log.list",
    "platform.conversation-capture.get", "fixture.internal.catalog",
    "platform.blocker.status-read", "platform.blocker.change-status",
    "platform.commitment.status-read", "platform.commitment.change-status",
  ],
};

test.afterAll(async () => {
  await db.auditLog.deleteMany({ where: { workspaceId: { in: workspaces } } });
  await db.memberAgentConnection.deleteMany({ where: { workspaceId: { in: workspaces } } });
  await db.authSession.deleteMany({ where: { userId: { in: users } } });
  await db.membership.deleteMany({ where: { userId: { in: users } } });
  await db.user.deleteMany({ where: { id: { in: users } } });
  await db.workspace.deleteMany({ where: { id: { in: workspaces } } });
  await db.$disconnect();
});

test("members see their own workspace capabilities and explicitly request unapproved access", async ({ page, context, baseURL }) => {
  const addWorkspace = async (name: string) => {
    const workspace = await db.workspace.create({ data: {
      name, slug: `catalog-${randomUUID()}`, defaultLocale: "zh-CN", featureFlagsJson: JSON.stringify(policy),
    } });
    workspaces.push(workspace.id);
    await db.billingAccount.create({ data: { workspaceId: workspace.id, currentPlan: "helm_team_v1", baseFeeCents: 0, activeSeatPriceCents: 0 } });
    await db.trialState.create({ data: { workspaceId: workspace.id, trialStartedAt: now, trialEndsAt: future, graceEndsAt: future } });
    await db.workerEntitlement.createMany({ data: [...FIRST_PARTY_CORE_WORKERS, ...FUTURE_ADD_ON_WORKERS].map(worker => ({
      workspaceId: workspace.id, workerKey: worker.key, entitlementType: worker.entitlementType,
      status: worker.defaultStatus, effectiveFrom: now,
    })) });
    return workspace.id;
  };
  const addUser = async (name: string) => {
    const user = await db.user.create({ data: { name, email: `catalog-${randomUUID()}@example.test`, emailVerifiedAt: now, lastLoginAt: now } });
    users.push(user.id);
    return user.id;
  };
  const workspaceId = await addWorkspace("Synthetic workspace");
  const otherWorkspaceId = await addWorkspace("Other synthetic workspace");
  const userId = await addUser("Synthetic member");
  const otherUserId = await addUser("Other member");
  const member = (workspaceId: string, userId: string, role: "MEMBER" | "ADMIN" = "MEMBER") => db.membership.create({ data: {
    workspaceId, userId, role, status: "ACTIVE", joinedAt: now,
  } });
  const mine = await member(workspaceId, userId);
  const otherMine = await member(otherWorkspaceId, userId);
  const other = await member(workspaceId, otherUserId, "ADMIN");
  const connection = async (
    m: typeof mine, capability: string | string[], status: string,
    overrides: { decidedAt?: Date; claimDeadlineAt?: Date; destinationPolicyRef?: string; deviceLabel?: string } = {},
  ) => {
    const isShared = status.startsWith("shared_");
    return db.memberAgentConnection.create({ data: {
      workspaceId: m.workspaceId, userId: m.userId, membershipId: m.id,
      clientType: isShared ? "codex" : "operator_cli",
      deviceLabel: m.id === mine.id ? "Previous synthetic device" : "Other private device",
      deviceRef: `fixture:${randomUUID()}`,
      resourceType: isShared ? "shared_business_read" : "business_action",
      scopesJson: JSON.stringify(Array.isArray(capability) ? capability : [capability]), status, requestedAt: now, decidedAt: now, claimDeadlineAt: future,
      ...(isShared && { destinationPolicyRef: "synthetic-destination" }),
      ...overrides,
    } });
  };
  // One approved device can hold multiple scopes. Keep room for the new application.
  await connection(mine, [
    "platform.blocker.list", "platform.blocker.status-read", "platform.blocker.resolve",
  ], "action_approved");
  await connection(mine, "platform.blocker.change-status", "action_requested");
  await connection(otherMine, "platform.commitment.change-status", "action_approved");
  await connection(mine, "platform.conversation-capture.get", "action_approved", { claimDeadlineAt: yesterday });
  await connection(mine, "platform.commitment.list", "action_approved", { decidedAt: yesterday });
  await connection(otherMine, "platform.commitment.list", "action_approved");
  await connection(other, "platform.llm-log.list", "action_approved");
  await connection(mine, "platform.llm-log.list", "revoked");
  const longScope = "fixture.long-visible-scope.from-an-existing-connection-record";
  await connection(mine, longScope, "revoked");
  await connection(mine, "identity.read", "shared_approved", { deviceLabel: "Current period shared device" });
  await connection(mine, "ops.followup.read", "shared_approved", {
    decidedAt: yesterday, deviceLabel: "Previous period shared device",
  });
  await connection(mine, "principal.read", "shared_requested");
  await connection(mine, "management.report.read", "shared_approved", { destinationPolicyRef: "old-destination" });
  await connection(mine, "ops.followup.read", "action_approved");

  const makeSession = async (userId: string) => {
    const key = randomUUID();
    await db.authSession.create({ data: {
      userId, activeWorkspaceId: workspaceId, providerType: "PASSWORD",
      sessionKeyHash: createHash("sha256").update(key).digest("hex"), expiresAt: future,
    } });
    return key;
  };
  const useSession = (key: string) => context.addCookies([
    { name: "helm-auth-session", value: key, url: baseURL! },
    { name: "helm-active-workspace", value: workspaceId, url: baseURL! },
  ]);
  const applicantSession = await makeSession(userId);
  const approverSession = await makeSession(otherUserId);
  await useSession(applicantSession);
  const expectNoPageOverflow = () => expect.poll(() => page.evaluate(() =>
    document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )).toBeLessThanOrEqual(1);
  await page.setViewportSize({ width: 390, height: 844 });
  const response = page.waitForResponse((r) => r.url().endsWith("/api/settings/member-agent-connections") && r.request().method() === "GET");
  await page.goto("/settings/ai-access");
  const overview = await response;
  expect(overview.status()).toBe(200);
  expect(overview.headers()["cache-control"]).toBe("no-store");
  const { capabilityCatalog, approvable } = await overview.json();
  expect(JSON.stringify(capabilityCatalog)).not.toMatch(/fixture.internal.catalog|Previous synthetic device|Other private device/);
  expect(approvable).toEqual({ scope: "none", connections: [] });

  const catalog = page.getByRole("region", { name: "本工作区可申请能力" });
  const row = (label: string) => catalog.getByRole("listitem").filter({ hasText: label });
  await expect(row("查询阻碍状态")).toContainText("已批准");
  await expect(row("更改阻碍状态")).toContainText("审批中");
  await expect(row("查询承诺状态")).toContainText("未授权");
  await expect(row("更改承诺状态")).toContainText("未授权");
  await expect(row("解决阻碍")).toHaveCount(0);
  await expect(row("查询阻碍状态").locator("code")).toHaveText("platform.blocker.status-read");
  await expect(catalog).not.toContainText("platform.blocker.resolve");
  await expect(row("查看阻碍")).toContainText("已批准");
  await expect(row("查看承诺")).toContainText("未授权");
  await expect(row("查看会话采集")).toContainText("未授权");
  await expect(row("查看模型调用日志")).toContainText("未授权");
  await expect(row("查看接入身份")).toContainText("已批准");
  await expect(row("查询本金")).toContainText("审批中");
  await expect(row("查询本金").locator("> span").first()).toHaveClass(/text-muted-foreground/);
  await expect(row("查询本金").getByText("审批中")).toHaveCSS("background-color", "rgb(254, 243, 199)");
  await expect(row("查询本金").getByRole("button")).toHaveCount(0);
  await expect(row("查询案件跟进")).toContainText("未授权");
  await expect(row("查看管理报告")).toContainText("未授权");
  await expect(row("查看模型调用日志").locator("> span").first()).toHaveClass(/text-muted-foreground/);
  await expectNoPageOverflow();
  const records = page.getByRole("region", { name: "本人接入记录" });
  await expect(records).toHaveCSS("overflow-x", "auto");
  const record = (device: string) => records.locator("tbody tr").filter({ hasText: device });
  const oldRecord = record("Previous period shared device");
  const currentRecord = record("Current period shared device");
  await expect(records.locator("thead")).toBeHidden();
  await expect(currentRecord).toHaveCSS("display", "block");
  for (const label of ["客户端", "设备", "状态", "申请时间", "到期", "最近使用"]) {
    await expect(currentRecord.getByText(`${label}：`, { exact: true })).toBeVisible();
  }
  await expect.poll(() => records.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  const longScopeText = records.getByText(longScope, { exact: true });
  await expect(longScopeText).toBeVisible();
  await expect.poll(() => longScopeText.evaluate((el) => {
    const bounds = el.getBoundingClientRect();
    const text = document.createRange();
    text.selectNodeContents(el);
    return Array.from(text.getClientRects()).every(rect =>
      rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1,
    );
  })).toBe(true);
  const columns = await catalog.evaluate((region) => ({
    states: [...region.querySelectorAll("li > span:nth-child(2)")].map(node => Math.round(node.getBoundingClientRect().left)),
    actions: [...region.querySelectorAll("li > button")].map(node => Math.round(node.getBoundingClientRect().left)),
  }));
  expect(new Set(columns.states).size).toBe(1);
  expect(new Set(columns.actions).size).toBe(1);
  await page.screenshot({ path: test.info().outputPath("catalog-mobile.png"), fullPage: true });

  await expect(oldRecord).toContainText("成员期已变更，需重新申请");
  await expect(oldRecord.getByRole("link", { name: "确认设备配对" })).toHaveCount(0);
  const pairingLink = currentRecord.getByRole("link", { name: "确认设备配对" });
  await pairingLink.scrollIntoViewIfNeeded();
  await expect(pairingLink).toBeInViewport({ ratio: 1 });
  await pairingLink.click();
  await expect(page).toHaveURL(/\/ai-device$/);
  const approved = page.getByLabel("已批准的接入");
  await expect(approved.getByRole("option", { name: /Current period shared device/ })).toHaveCount(1);
  await expect(approved.getByRole("option", { name: /Previous period shared device/ })).toHaveCount(0);
  await page.goto("/settings/ai-access");

  const requests: unknown[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/api/settings/member-agent-connections")) {
      requests.push(request.postDataJSON());
    }
  });
  await catalog.getByRole("button", { name: "申请查看管理报告" }).click();
  await expect(page.getByLabel("接入用途")).toHaveValue("shared_business_read");
  await expect(page.getByRole("checkbox", { name: "查看管理报告" })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: "查看接入身份" })).not.toBeChecked();
  await catalog.getByRole("button", { name: "申请查看模型调用日志" }).click();
  await expect(page.getByLabel("接入用途")).toHaveValue("business_action");
  await expect(page.getByRole("checkbox", { name: "查看模型调用日志" })).toBeChecked();
  for (const label of ["查询阻碍状态", "更改阻碍状态", "查询承诺状态", "更改承诺状态"]) {
    const capability = page.getByRole("checkbox", { name: label });
    await expect(capability).toBeVisible();
    await expect(capability).not.toBeChecked();
  }
  await expect(page.getByRole("checkbox", { name: "解决阻碍" })).toHaveCount(0);
  await expect(page.getByPlaceholder("例如：办公室 MacBook")).toBeFocused();
  expect(requests).toEqual([]);
  await expect(row("查看模型调用日志")).toContainText("未授权");

  await page.getByPlaceholder("例如：办公室 MacBook").fill("Synthetic applicant device");
  await page.getByRole("button", { name: "申请接入", exact: true }).click();
  await expect(row("查看模型调用日志")).toContainText("审批中");
  expect(requests).toEqual([{
    action: "request", clientType: "operator_cli", resourceType: "business_action", deviceLabel: "Synthetic applicant device",
    scopeIds: ["platform.llm-log.list"],
  }]);
  await expect(row("查看模型调用日志").getByRole("button")).toHaveCount(0);
  await page.setViewportSize({ width: 1280, height: 850 });
  await page.reload();
  await expect(row("查看模型调用日志")).toContainText("审批中");
  await expect(row("查询阻碍状态")).toContainText("已批准");
  await expect(row("更改阻碍状态")).toContainText("审批中");
  await expect(row("查询承诺状态")).toContainText("未授权");
  await expect(row("更改承诺状态")).toContainText("未授权");
  await expect(row("解决阻碍")).toHaveCount(0);
  await expect(row("查询阻碍状态").locator("code")).toHaveText("platform.blocker.status-read");
  await expect(catalog).not.toContainText("platform.blocker.resolve");
  await expect(row("查看阻碍")).toContainText("已批准");
  await expectNoPageOverflow();
  const recordsTable = records.getByRole("table");
  await expect(recordsTable).toHaveCSS("display", "table");
  await expect(recordsTable.getByRole("columnheader")).toHaveText([
    "客户端", "设备", "状态", "申请时间", "到期", "最近使用", "操作",
  ]);
  await expect(currentRecord).toHaveCSS("display", "table-row");
  await expect(currentRecord.getByText("客户端：", { exact: true })).toBeHidden();
  await page.screenshot({ path: test.info().outputPath("catalog-desktop.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });

  await catalog.getByRole("button", { name: "申请查看管理报告" }).click();
  await page.getByLabel("客户端").selectOption("codex");
  await page.getByPlaceholder("例如：办公室 MacBook").fill("Synthetic read-only device");
  await page.getByRole("button", { name: "申请接入", exact: true }).click();
  await expect(row("查看管理报告")).toContainText("审批中");
  expect(requests[1]).toEqual({
    action: "request", clientType: "codex", resourceType: "shared_business_read", deviceLabel: "Synthetic read-only device",
    scopeIds: ["management.report.read"],
  });

  await useSession(approverSession);
  await page.reload();
  const approvals = page.getByRole("region", { name: "接入审批记录" });
  const request = approvals.getByRole("row").filter({ hasText: "Synthetic applicant device" });
  await expect(request).toContainText("待审批");
  await expectNoPageOverflow();
  expect(await approvals.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  await request.getByRole("button", { name: "批准", exact: true }).click();
  await expect(request).toContainText("已批准");
  expect(await approvals.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
  await expectNoPageOverflow();
  await page.screenshot({ path: test.info().outputPath("catalog-approval-mobile.png"), fullPage: true });

  await useSession(applicantSession);
  await page.reload();
  await expect(row("查看模型调用日志")).toContainText("已批准");
  await record("Synthetic applicant device")
    .getByRole("button", { name: "吊销" }).click();
  await expect(row("查看模型调用日志")).toContainText("未授权");
  await expect(row("查看管理报告")).toContainText("审批中");
  await expectNoPageOverflow();
});
