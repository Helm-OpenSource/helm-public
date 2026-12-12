import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { ActorType, WorkspaceRole } from "@prisma/client";
import { db } from "@/lib/db";
import {
  ORG_ADMIN_SUPPORT_PACK_DISPOSITION as disposition,
  ORG_ADMIN_SUPPORT_PACK_FILENAME as filename,
  ORG_ADMIN_SUPPORT_PACK_PATH as exportPath,
  ORG_ADMIN_SUPPORT_PACK_RECEIPT_HEADER as receiptHeader,
} from "@/lib/auth/org-admin-support-pack-download";

async function openSupportPackSettings(page: Page) {
  await page.goto("/demo");
  await expect(page.locator("html")).toHaveAttribute("data-workspace-density", /comfortable|compact/);
  await page.getByTestId("demo-entry-founder").click();
  await expect(page).toHaveURL(/\/dashboard/);
  await page.goto("/settings?tab=permissions");
  await page.getByRole("button", {
    name: /Governance support pack and sessions|组织治理支持包与认证会话/,
  }).click();
}

function requestExports(page: Page, count: number) {
  return page.evaluate(({ count, exportPath, receiptHeader }) =>
    Promise.all(Array.from({ length: count }, async () => {
      const response = await fetch(exportPath, {
        cache: "no-store",
        credentials: "same-origin",
        redirect: "manual",
      });
      return {
        status: response.status,
        receipt: response.headers.get(receiptHeader),
      };
    })),
  { count, exportPath, receiptHeader });
}

test("downloads the existing attachment with one exact, copyable audit receipt", async ({ page }) => {
  const events = { actionType: "ORGANIZATION_SUPPORT_PACK_EXPORTED" };
  const before = await db.auditLog.count({ where: events });
  const requests: string[] = [];
  page.on("request", request => {
    if (new URL(request.url()).pathname === exportPath) requests.push(request.method());
  });
  await openSupportPackSettings(page);

  const button = page.getByTestId("organization-support-pack-download");
  await expect(button).toBeVisible();
  expect(requests).toEqual([]);
  const [response, download] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === exportPath),
    page.waitForEvent("download"),
    button.click(),
  ]);

  expect(requests).toEqual(["GET"]);
  expect(response.headers()["cache-control"]).toBe("private, no-store, max-age=0");
  expect(response.headers()["content-disposition"]).toBe(disposition);
  expect(download.suggestedFilename()).toBe(filename);
  const attachment = await readFile((await download.path())!, "utf8");
  const downloaded = JSON.parse(attachment);
  expect(downloaded).toMatchObject({ version: "v1", summary: expect.any(Object) });

  const receipt = response.headers()[receiptHeader.toLowerCase()];
  expect(receipt).toBeTruthy();
  const field = page.getByTestId("organization-support-pack-receipt");
  await expect(field).toHaveValue(receipt);
  await field.focus();
  expect(await field.evaluate((input: HTMLInputElement) =>
    input.value.slice(input.selectionStart ?? 0, input.selectionEnd ?? 0),
  )).toBe(receipt);
  const row = await db.auditLog.findUniqueOrThrow({ where: { id: receipt } });
  expect(row).toMatchObject({
    ...events,
    workspaceId: downloaded.workspaceId,
    targetType: "Workspace",
    targetId: downloaded.workspaceId,
    actorType: ActorType.USER,
    userId: expect.any(String),
    sourcePage: "/settings",
  });
  expect(await db.auditLog.count({ where: events })).toBe(before + 1);

  const membership = await db.membership.findFirstOrThrow({
    where: { workspaceId: row.workspaceId, userId: row.userId! },
  });
  try {
    for (const role of [WorkspaceRole.ADMIN, WorkspaceRole.BILLING_ADMIN]) {
      await db.membership.update({ where: { id: membership.id }, data: { role } });
      // Submit two independent authorized requests together and resolve each exact row.
      const responses = await requestExports(page, 2);
      expect(responses).toEqual([
        { status: 200, receipt: expect.any(String) },
        { status: 200, receipt: expect.any(String) },
      ]);
      const refs = responses.map(response => response.receipt!);
      expect(new Set(refs).size).toBe(2);
      const rows = await db.auditLog.findMany({ where: { id: { in: refs }, ...events } });
      expect(rows).toHaveLength(2);
      for (const entry of rows) {
        expect(entry).toMatchObject({ workspaceId: row.workspaceId, userId: row.userId });
      }
    }
    expect(await db.auditLog.count({ where: events })).toBe(before + 5);
    await db.membership.update({
      where: { id: membership.id },
      data: { role: WorkspaceRole.MEMBER },
    });
    expect(await requestExports(page, 1)).toEqual([{ status: 403, receipt: null }]);
    expect(await db.auditLog.count({ where: events })).toBe(before + 5);
    await page.reload();
    await expect(button).toHaveCount(0);
    await expect(field).toHaveCount(0);
  } finally {
    await db.membership.update({ where: { id: membership.id }, data: { role: membership.role } });
  }
});

test("never fabricates a receipt for an older response or an interrupted download", async ({ page }) => {
  await openSupportPackSettings(page);
  const button = page.getByTestId("organization-support-pack-download");
  const field = page.getByTestId("organization-support-pack-receipt");
  let requests = 0;
  const downloads: string[] = [];
  page.on("download", download => downloads.push(download.suggestedFilename()));
  await page.route(exportPath, async route => {
    requests += 1;
    if (requests === 1) {
      await route.fulfill({
        headers: { "Content-Disposition": disposition, "Content-Type": "application/json" },
        body: "{}",
      });
    } else {
      await route.abort("connectionreset");
    }
  });

  const [download] = await Promise.all([page.waitForEvent("download"), button.click()]);
  expect(download.suggestedFilename()).toBe(filename);
  await expect(page.getByText(/No export receipt was returned|服务器未返回导出回执/)).toBeVisible();
  await expect(field).toHaveCount(0);
  await button.click();
  await expect(page.getByText(/Export registration could not be confirmed|无法确认本次导出是否已登记/)).toBeVisible();
  await expect(field).toHaveCount(0);
  expect(requests).toBe(2);

  await page.reload();
  await page.getByRole("button", {
    name: /Governance support pack and sessions|组织治理支持包与认证会话/,
  }).click();
  await page.evaluate(({ exportPath, disposition, receiptHeader }) => {
    const fetchResponse = window.fetch.bind(window);
    window.fetch = (input, init) => input === exportPath
      ? Promise.resolve(new Response(new ReadableStream({
          start(controller) {
            controller.error(new Error("synthetic interruption while reading the attachment"));
          },
        }), {
          headers: {
            "Content-Disposition": disposition,
            [receiptHeader]: "synthetic-partial-receipt",
          },
        }))
      : fetchResponse(input, init);
  }, { exportPath, disposition, receiptHeader });
  await button.click();
  await expect(page.getByText(/Export registration could not be confirmed|无法确认本次导出是否已登记/)).toBeVisible();
  await expect(field).toHaveCount(0);
  expect(downloads).toEqual([filename]);
  expect(requests).toBe(2);
});
