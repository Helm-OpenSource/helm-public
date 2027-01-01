import { createHash, randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { expect, test } from "@playwright/test";
import { HELM_RESERVED_WORKSPACE_SYSTEM_KEY } from "../../lib/workspace-identity";
import { hashPassword, verifyPassword } from "../../lib/auth/formal-auth";
import { FIRST_PARTY_CORE_WORKERS, FUTURE_ADD_ON_WORKERS } from "../../lib/billing/add-on-worker-commercial";

// This spec creates only synthetic identities, and is run on the migrated disposable browser database.
const url = new URL(process.env.DATABASE_URL!);
if (!["127.0.0.1", "localhost"].includes(url.hostname) || !["/password_test", "/helm_password_ci", "/helm_browser_ci"].includes(url.pathname)) throw new Error("Disposable loopback database required");
const db = new PrismaClient();
const old = "BrowserOld123", next = "BrowserNew456";
let ws: string;
const users: string[] = [];
test.beforeAll(async () => {
  const w = await db.workspace.create({ data: { name: "Synthetic password browser", slug: `pw-browser-${randomUUID()}`, defaultLocale: "zh-CN" } }); ws = w.id;
  await db.billingAccount.create({ data: { workspaceId: ws, currentPlan: "helm_team_v1", baseFeeCents: 0, activeSeatPriceCents: 0 } });
  await db.trialState.create({ data: { workspaceId: ws, trialStartedAt: new Date(), trialEndsAt: new Date(Date.now() + 86400000), graceEndsAt: new Date(Date.now() + 172800000) } });
  await db.workerEntitlement.createMany({ data: [...FIRST_PARTY_CORE_WORKERS, ...FUTURE_ADD_ON_WORKERS].map(worker => ({ workspaceId: ws, workerKey: worker.key, entitlementType: worker.entitlementType, status: worker.defaultStatus, effectiveFrom: new Date() })) });
});
test.afterAll(async () => {
  await db.auditLog.deleteMany({ where: { workspaceId: ws } });
  await db.seatDeviceAuthorization.deleteMany({ where: { workspaceId: ws } });
  await db.authSession.deleteMany({ where: { userId: { in: users } } });
  await db.membership.deleteMany({ where: { userId: { in: users } } });
  await db.user.deleteMany({ where: { id: { in: users } } });
  await db.workspace.deleteMany({ where: { id: ws } });
  await db.$disconnect();
});
async function identity(role: "OWNER" | "ADMIN" | "MEMBER") {
  const user = await db.user.create({ data: { name: `Synthetic ${role}`, email: `pw-${randomUUID()}@example.test`, passwordHash: hashPassword(old), passwordSetAt: new Date(), emailVerifiedAt: new Date(), lastLoginAt: new Date() } }); users.push(user.id);
  const membership = await db.membership.create({ data: { userId: user.id, workspaceId: ws, role } });
  const key = randomUUID();
  await db.authSession.create({ data: { userId: user.id, activeWorkspaceId: ws, providerType: "PASSWORD", sessionKeyHash: createHash("sha256").update(key).digest("hex"), expiresAt: new Date(Date.now() + 3600000) } });
  return { user, membership, key };
}
test("member changes own password at narrow width and must sign in again", async ({ page, context, baseURL }) => {
  const member = await identity("MEMBER");
  await context.addCookies([{ name: "helm-auth-session", value: member.key, url: baseURL! }, { name: "helm-active-workspace", value: ws, url: baseURL! }]);
  await page.setViewportSize({ width: 390, height: 844 });
  const accountSettings = await page.goto("/account/security");
  expect(accountSettings?.headers()["cache-control"]).toContain("no-store");
  expect(accountSettings?.headers()["referrer-policy"]).toBe("no-referrer");
  expect(accountSettings?.headers()["x-frame-options"]).toBe("DENY");
  expect(accountSettings?.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");
  await page.getByRole("button", { name: "修改密码", exact: true }).click();
  await expect(page.getByLabel(/^操作账号/)).toHaveCount(0);
  await expect(page.getByRole("dialog").locator("form")).toHaveAttribute("method", "post");
  await page.getByLabel("我的当前密码", { exact: true }).fill(old);
  await page.getByLabel("新密码（8–256 位，包含字母和数字）", { exact: true }).fill(next);
  await page.getByLabel("确认新密码", { exact: true }).fill("Mismatch789");
  await page.getByRole("button", { name: "修改我的密码" }).click();
  await expect(page.getByRole("dialog").getByRole("status")).toContainText("两次新密码不一致");
  await page.getByLabel("确认新密码", { exact: true }).fill(next);
  await page.getByRole("button", { name: "修改我的密码" }).click();
  await expect(page.getByRole("dialog").getByRole("status")).toContainText("密码已修改");
  expect(verifyPassword(next, (await db.user.findUniqueOrThrow({ where: { id: member.user.id } })).passwordHash)).toBe(true);
  await page.getByRole("link", { name: "重新登录", exact: true }).click();
  await expect(page).toHaveURL(/\/login/);
  await page.locator("#password-login-identifier").fill(member.user.email);
  await page.locator("#password-login-password").fill(next);
  await page.getByRole("button", { name: "使用密码登录", exact: true }).click();
  await page.waitForURL(url => !url.pathname.startsWith("/login"));
  await page.goto("/account/security");
  await page.getByRole("button", { name: "修改密码", exact: true }).click();
});
test("admin sees refusal on click and resets selected member", async ({ page, context, baseURL }) => {
  const admin = await identity("ADMIN"), target = await identity("MEMBER"), owner = await identity("OWNER");
  await context.addCookies([{ name: "helm-auth-session", value: admin.key, url: baseURL! }, { name: "helm-active-workspace", value: ws, url: baseURL! }]);
  await page.goto("/settings?tab=permissions");
  await expect(page.getByRole("tab", { name: "团队管理" })).toHaveAttribute("aria-selected", "true");
  const ownerRow = page.getByRole("row", { name: new RegExp(owner.user.email) });
  await expect(ownerRow.getByRole("button", { name: "编辑成员" })).toBeVisible();
  await expect(ownerRow.locator(".ant-table-row-expand-icon")).toHaveCount(0);
  await expect(page.getByRole("columnheader", { name: "加入时间" })).toBeVisible();
  await ownerRow.getByRole("button", { name: "编辑成员" }).click();
  const editor = page.getByRole("dialog");
  await editor.getByRole("button", { name: "重置密码", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("管理员无法重置所有者");
  await page.keyboard.press("Escape");
  await expect(editor).toHaveCount(0);
  const targetRow = page.getByRole("row", { name: new RegExp(target.user.email) });
  await targetRow.getByRole("button", { name: "编辑成员" }).click();
  await editor.getByLabel("姓名", { exact: true }).fill("Synthetic updated");
  await editor.getByLabel("职位", { exact: true }).fill("Agent");
  await editor.getByRole("button", { name: "保存修改" }).click();
  await expect(editor).toHaveCount(0);
  await expect(targetRow).toContainText("Synthetic updated");
  expect((await db.membership.findUniqueOrThrow({ where: { id: target.membership.id } })).title).toBe("Agent");
  await targetRow.getByRole("button", { name: "编辑成员" }).click();
  await editor.getByRole("button", { name: "重置密码", exact: true }).click();
  await expect(editor.getByText(target.user.email, { exact: true })).toHaveCount(0);
  await page.getByLabel("我的当前密码", { exact: true }).fill(old);
  await page.getByLabel("新密码（8–256 位，包含字母和数字）", { exact: true }).fill(next);
  await page.getByLabel("确认新密码", { exact: true }).fill(next);
  await page.getByRole("button", { name: "确认重置" }).click();
  await expect(page.getByRole("dialog").getByRole("status")).toContainText("成员密码已重置");
  expect(verifyPassword(next, (await db.user.findUniqueOrThrow({ where: { id: target.user.id } })).passwordHash)).toBe(true);
  await context.addCookies([{ name: "helm-ui-locale", value: "en-US", url: baseURL! }]);
  await page.reload();
  await targetRow.getByRole("button", { name: "Edit member", exact: true }).click();
  const resetPassword = page.getByRole("dialog")
    .getByRole("button", { name: "Reset password", exact: true });
  await expect(resetPassword).toBeEnabled();
  await resetPassword.click();
  const resetDialog = page.getByRole("dialog").filter({ hasText: "Edit member" });
  await expect(resetDialog.getByLabel("My current password", { exact: true })).toBeVisible();
  await expect(resetDialog.getByRole("button", { name: /^Transfer owner/ })).toHaveCount(0);

  await context.addCookies([{ name: "helm-auth-session", value: owner.key, url: baseURL! }]);
  await page.goto("/settings?tab=permissions");
  await ownerRow.getByRole("button", { name: "Edit member", exact: true }).click();
  const ownerEditor = page.getByRole("dialog", { name: "Edit member · Synthetic OWNER" });
  await ownerEditor.getByRole("button", { name: "Transfer ownership", exact: true }).click();
  const transfer = page.getByRole("dialog", { name: "Transfer ownership", exact: true });
  const confirm = transfer.getByRole("button", { name: "Confirm transfer", exact: true });
  await expect(confirm).toBeDisabled();
  const recipient = transfer.getByRole("combobox", { name: "New owner" });
  const label = `Synthetic updated · ${target.user.email}`;
  await recipient.click();
  await recipient.fill(target.user.email);
  await expect(page.getByText(label, { exact: true })).toBeVisible();
  await recipient.press("Enter");
  await expect(transfer.getByTitle(label, { exact: true })).toBeVisible();
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(transfer).toHaveCount(0);
  await expect(ownerEditor).toHaveCount(0);
  for (const [person, role] of [[admin, "ADMIN"], [owner, "ADMIN"], [target, "OWNER"]] as const) {
    expect((await db.membership.findUniqueOrThrow({ where: { id: person.membership.id } })).role).toBe(role);
  }
});

test("settings preserves tenant feature differences and tab placement", async ({ page, context, baseURL }) => {
  const admin = await identity("ADMIN");
  await context.addCookies([{ name: "helm-auth-session", value: admin.key, url: baseURL! }, { name: "helm-active-workspace", value: ws, url: baseURL! }]);
  const invited = await db.user.create({ data: { name: "Synthetic invitation", email: `pending-${randomUUID()}@example.test` } });
  users.push(invited.id);
  await db.membership.create({ data: { workspaceId: ws, userId: invited.id, role: "MEMBER", status: "INVITED" } });
  await page.setViewportSize({ width: 1280, height: 520 });
  const settings = await page.goto("/settings");
  expect(settings?.status()).toBe(200);
  // Inspect the response before client-side style insertion can mask an SSR regression.
  expect(await settings?.text()).toMatch(/<style[^>]+id="antd-cssinjs"[^>]*>[^<]*\.ant-tabs/);
  const sidebar = page.locator("aside .workspace-shell-panel");
  await expect(sidebar).toHaveCSS("position", "fixed");
  const nav = sidebar.getByRole("navigation");
  await nav.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  expect(await nav.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  const tabs = page.getByRole("tablist").first().getByRole("tab");
  await expect(tabs.first()).toHaveText("团队管理");
  await page.evaluate(() => { document.documentElement.dataset.settingsNavigationProbe = "same-document"; });
  await page.getByRole("tab", { name: "工作区", exact: true }).click();
  await expect(page.getByRole("tab", { name: "工作区", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("html")).toHaveAttribute("data-settings-navigation-probe", "same-document");
  await page.goBack();
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("html")).toHaveAttribute("data-settings-navigation-probe", "same-document");
  const invitedRow = page.getByRole("row", { name: new RegExp(invited.email) });
  const activation = invitedRow.getByRole("button", { name: "首次激活" });
  if (process.env.HELM_AUTH_MEMBER_ACTIVATION_ENABLED === "true") {
    await activation.click();
    const dialog = page.getByRole("dialog", { name: "成员首次激活" });
    await expect(dialog.getByText(invited.email, { exact: true })).toBeVisible();
    await expect(dialog.getByLabel("再次验证当前管理员密码")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  } else {
    await expect(activation).toHaveCount(0);
  }
  if (process.env.HELM_SEAT_DEVICE_AUTH_ENABLED === "true") {
    const now = new Date();
    const deviceName = "Synthetic seat desktop";
    await db.seatDeviceAuthorization.create({ data: {
      clientType: "seat-desktop",
      deviceLabel: deviceName,
      clientVersion: "1.0.0",
      status: "active",
      pollTokenHash: createHash("sha256").update(randomUUID()).digest("hex"),
      requestedAt: now,
      requestExpiresAt: new Date(now.getTime() + 60_000),
      decidedAt: now,
      lastUsedAt: now,
      expiresAt: new Date(now.getTime() + 3600_000),
      workspaceId: ws,
      userId: admin.user.id,
      membershipId: admin.membership.id,
    } });
    await expect(tabs.nth(1)).toHaveText("坐席客户端设备");
    await tabs.nth(1).click();
    await expect(page.getByRole("row", { name: /Synthetic seat desktop/ })).toHaveCount(2);
    const authorizeDevice = page.getByRole("button", { name: "授权新设备" });
    await expect(authorizeDevice).toHaveCSS("background-color", "rgb(36, 88, 211)");
    await authorizeDevice.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByLabel("配对码")).toBeVisible();
    await expect(dialog.getByRole("button", { name: "查找" })).toBeDisabled();
  } else {
    await expect(page.getByRole("tab", { name: "坐席客户端设备" })).toHaveCount(0);
  }
  await page.goto("/settings?tab=account");
  await expect(page.getByText("显示选项", { exact: true })).toHaveCount(1);
  await expect(page.locator("details[data-system-judgement]")).not.toHaveAttribute("open", "");
  await page.goto("/settings?tab=policies");
  await expect(page.getByText("显示选项", { exact: true })).toHaveCount(0);
  await expect(page.getByText("可复用做法人工确认队列", { exact: true })).toHaveCount(0);
  await db.workspace.update({
    where: { id: ws },
    data: { workspaceClass: "HELM_RESERVED", systemKey: HELM_RESERVED_WORKSPACE_SYSTEM_KEY },
  });
  try {
    await page.reload();
    await page.getByRole("button", { name: "审批", exact: true }).click();
    await expect(page.getByText("可复用做法人工确认队列", { exact: true })).toBeVisible();
  } finally {
    await db.workspace.update({ where: { id: ws }, data: { workspaceClass: "CUSTOMER", systemKey: null } });
  }
});
