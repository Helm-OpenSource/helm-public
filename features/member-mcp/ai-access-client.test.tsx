// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AiAccessClient } from "./ai-access-client";

const row = (id: string, userId: string, resourceType: string, status: string, clientType = "operator_cli") => ({
  id, userId, clientType, deviceLabel: id, resourceType, destinationPolicyRef: null,
  scopes: resourceType === "business_action" ? ["fixture.record.read"] : ["identity.read"], status,
  requestedAt: "2026-12-10T08:00:00.000Z", decisionReason: null, claimDeadlineAt: null, tokenPrefix: null,
  expiresAt: null, lastUsedAt: null, lastClientName: null, lastFailureCode: null, memberName: userId, memberEmail: null,
});

function overview(businessOn: boolean) {
  return {
    runtimeEnabled: true, approvedClients: ["codex"], writeEnabled: true, sharedApprovedClients: ["codex"], sharedDevicePairingAvailable: true,
    endpointPath: "/api/mcp/member", viewerUserId: "owner",
    businessAction: businessOn ? { capabilities: ["fixture.record.read", "fixture.record-change.submit"] } : null,
    businessSessions: businessOn ? { "other-live-terminal": "2026-12-10T20:00:00.000Z" } : {},
    mine: [row("own-terminal", "owner", "business_action", "requested")],
    approvable: { scope: "workspace", connections: [
      row("own-terminal", "owner", "business_action", "requested"),
      row("other-terminal", "member", "business_action", "requested"),
      row("own-ai-client", "owner", "shared_business_read", "requested", "codex"),
      row("other-live-terminal", "member", "business_action", "approved"),
    ] },
    canManageApprovers: false, grants: null, groupTags: null, members: null, needsHuman: null,
    // The shared request form lists only what the workspace offers now (the API's capability catalogue).
    capabilityCatalog: { business: [], shared: [
      ["identity.read", "查看接入身份"], ["principal.read", "查询本金"], ["ops.followup.read", "查询案件跟进"],
      ["management.report.read", "查看管理报告"], ["ops.lines.read", "查询线路外呼提交量"],
    ].map(([id, label]) => ({ id, label, state: "unapproved" as const })) },
  };
}

async function render(businessOn: boolean, data: ReturnType<typeof overview> & {
  ownBusinessSessionRefs?: Record<string, string>;
  ownBusinessSessionReceipts?: Array<{ receiptRef: string; endedAt: string }>;
  capabilityDisplays?: Record<string, { label: string; description?: string }>;
} = overview(businessOn)) {
  const fetch = vi.fn(async (_url: string, init?: RequestInit) => new Response(
    JSON.stringify(init?.method === "POST" ? {} : data), { status: 200 },
  ));
  vi.stubGlobal("fetch", fetch);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<AiAccessClient />));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  const approvals = [...container.querySelectorAll("section")].find((section) => section.querySelector("h2")?.textContent?.startsWith("审批"))!;
  const buttons = (label: string) => [...approvals.querySelectorAll("tr")].find((tr) => tr.textContent?.includes(label))!
    .querySelectorAll("button");
  const names = (label: string) => [...buttons(label)].map((button) => button.textContent);
  return { container, fetch, approvals, buttons, names, done: async () => { await act(async () => root.unmount()); container.remove(); } };
}

afterEach(() => vi.unstubAllGlobals());

function setValue(element: HTMLInputElement | HTMLSelectElement, value: string) {
  const prototype = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
}
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

describe("member connection settings", () => {
  it("shows the bound external scope and requested capabilities on the approval row", async () => {
    const data = overview(true);
    const external = { ...row("external-terminal", "external", "business_action", "requested"), externalMemberScope: "fixture-surface" };
    data.approvable.connections.push(external);
    const view = await render(true, data);
    const approval = [...view.approvals.querySelectorAll("tr")].find((tr) => tr.textContent?.includes("external-terminal"));
    expect(approval?.cells[0]?.querySelector("div")?.textContent).toBe("外部成员 · fixture-surface");
    expect(approval?.nextElementSibling?.textContent).toContain("未登记说明 fixture.record.read");
    expect(view.names("external-terminal")).toEqual(["批准", "驳回"]);
    await view.done();
  });

  it("names every capability in the request form and both connection tables, and says so when a name is missing", async () => {
    const data = { ...overview(true), capabilityDisplays: {
      "fixture.record.read": { label: "查看示例记录", description: "查看本人的示例记录，不修改数据。" },
    } };
    data.mine[0]!.scopes = ["fixture.record.read", "fixture.unnamed.read"];
    const view = await render(true, data);
    try {
      const named = "查看示例记录 fixture.record.read查看本人的示例记录，不修改数据。";
      const mine = view.container.querySelector('[aria-label="本人接入记录"]')!;
      expect(mine.querySelector("details")?.open).toBe(true);
      expect(mine.textContent).toContain(named + "未登记说明 fixture.unnamed.read");
      expect(view.approvals.textContent).toContain(named);
      const form = view.container.querySelector("form")!;
      await act(async () => setValue(form.querySelector("select")!, "business_action"));
      expect([...form.querySelectorAll("fieldset label")].map((label) => label.textContent))
        .toEqual([named, "未登记说明 fixture.record-change.submit"]);
      expect([...form.querySelectorAll("fieldset code")].map((code) => code.textContent))
        .toEqual(["fixture.record.read", "fixture.record-change.submit"]);
    } finally {
      await view.done();
    }
  });

  it("never offers a member a decision on their own business request, and leaves other decisions as they were", async () => {
    const view = await render(true);
    expect(view.names("own-terminal")).toEqual([]);
    expect(view.approvals.textContent).toContain("本人申请，须由他人审批");
    expect(view.names("other-terminal")).toEqual(["批准", "驳回"]);
    // The owner exception for the read-only AI resources is unchanged.
    expect(view.names("own-ai-client")).toEqual(["批准", "驳回"]);
    await view.done();
  });

  it("lets an approver end another member's live terminal session without revoking the approval", async () => {
    const view = await render(true);
    expect(view.names("other-live-terminal")).toEqual(["结束会话", "吊销"]);
    const end = [...view.buttons("other-live-terminal")].find((button) => button.textContent === "结束会话")!;
    await act(async () => { end.click(); });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    const post = view.fetch.mock.calls.find(([, init]) => init?.method === "POST");
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ action: "end_session", connectionId: "other-live-terminal" });
    await view.done();
  });

  it("offers no write option while the workspace serves reads only", async () => {
    const view = await render(true, { ...overview(true), writeEnabled: false });
    expect(view.container.textContent).not.toContain("同时申请写入");
    expect(view.container.textContent).toContain("同时申请任务（只能查看一把手派给我的工作包）");
    await view.done();
  });

  it("offers the operator terminal only while its channel is on", async () => {
    const on = await render(true);
    const options = [...on.container.querySelectorAll("option")].map((option) => option.textContent);
    expect(options).toContain("业务操作终端");
    await on.done();
    const off = await render(false);
    expect([...off.container.querySelectorAll("option")].map((option) => option.textContent)).not.toContain("业务操作终端");
    expect(off.names("other-live-terminal")).toEqual(["吊销"]);
    await off.done();
  });

  it("says AI access is read-only and the terminal acts only within approved capabilities", async () => {
    const on = await render(true);
    const header = () => on.container.querySelector("header")!.textContent;
    expect(header()).toContain("AI 工具接入只读");
    expect(header()).toContain("业务操作终端只能办理已批准的能力；需要审批或确认的事项，仍由有权限的人完成。");
    expect(header()).not.toContain("当前阶段只读");
    await on.done();
    const off = await render(false);
    expect(off.container.querySelector("header")!.textContent).not.toContain("业务操作终端");
    await off.done();
  });

  it("drops stale permissions when switching request purpose", async () => {
    const view = await render(true);
    try {
      const form = view.container.querySelector("form")!;
      const purpose = form.querySelector("select")!;
      const scope = (label: string) => [...form.querySelectorAll("label")]
        .find((element) => element.textContent?.startsWith(label))!
        .querySelector<HTMLInputElement>('input[type="checkbox"]')!;
      const switchPurpose = (value: string) => act(async () => setValue(purpose, value));

      await act(async () => {
        scope("同时申请写入").click();
        scope("同时申请任务").click();
      });
      expect(scope("同时申请写入").checked).toBe(true);
      expect(scope("同时申请任务").checked).toBe(true);

      await switchPurpose("shared_business_read");
      await act(async () => scope("查看管理报告").click());
      expect(scope("查看管理报告").checked).toBe(true);

      await switchPurpose("business_action");
      await act(async () => scope("未登记说明 fixture.record.read").click());
      expect(scope("未登记说明 fixture.record.read").checked).toBe(true);

      await switchPurpose("shared_business_read");
      expect(scope("查看管理报告").checked).toBe(false);
      expect(scope("查看接入身份").checked).toBe(true);

      await switchPurpose("business_action");
      expect(scope("未登记说明 fixture.record.read").checked).toBe(false);

      await switchPurpose("member_collaboration");
      expect(scope("同时申请写入").checked).toBe(false);
      expect(scope("同时申请任务").checked).toBe(false);
      expect(view.fetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
    } finally {
      await view.done();
    }
  });

  it("preserves a failed shared request and restores its default after success", async () => {
    const view = await render(true);
    try {
      const form = view.container.querySelector("form")!;
      const [purpose, client] = [...form.querySelectorAll("select")];
      const device = form.querySelector<HTMLInputElement>('input[placeholder="例如：办公室 MacBook"]')!;
      const scope = (label: string) => [...form.querySelectorAll("fieldset label")]
        .find((element) => element.textContent?.startsWith(`${label} `))!
        .querySelector<HTMLInputElement>('input[type="checkbox"]')!;

      await act(async () => setValue(purpose, "shared_business_read"));
      await act(async () => setValue(client, "codex"));
      await act(async () => setValue(device, "Fixture laptop"));
      await act(async () => {
        scope("查看接入身份").click();
        scope("查看管理报告").click();
      });
      view.fetch.mockResolvedValueOnce(Response.json({ error: "TOO_MANY_OPEN" }, { status: 409 }));
      await act(async () => form.requestSubmit());
      await settle();
      expect(scope("查看管理报告").checked).toBe(true);
      expect(scope("查看接入身份").checked).toBe(false);
      expect(device.value).toBe("Fixture laptop");

      await act(async () => form.requestSubmit());
      await settle();
      expect(view.fetch.mock.calls.filter(([, init]) => init?.method === "POST").map(([, init]) => JSON.parse(String(init?.body))))
        .toEqual(Array.from({ length: 2 }, () => ({
          action: "request", clientType: "codex", deviceLabel: "Fixture laptop",
          resourceType: "shared_business_read", scopeIds: ["management.report.read"],
        })));
      expect(scope("查看管理报告").checked).toBe(false);
      expect(scope("查看接入身份").checked).toBe(true);
      expect(device.value).toBe("");
    } finally {
      await view.done();
    }
  });

  it("offers in the shared request form only the scopes the workspace offers now", async () => {
    const data = overview(true);
    data.capabilityCatalog.shared = [
      ...data.capabilityCatalog.shared,
      { id: "ops.alerts.read", label: "查看运营告警", state: "unapproved" as const },
      { id: "cases.material.list", label: "查看案件材料状态", state: "unapproved" as const },
      { id: "seat.call-note.list", label: "查看通话记录列表（不含录音和催记正文）", state: "unapproved" as const },
      { id: "management.funnel.read", label: "查看经营漏斗汇总", state: "unapproved" as const },
      { id: "ops.dispatch-coverage.read", label: "查看外呼覆盖率账", state: "unapproved" as const },
      { id: "ops.dispatch-why.read", label: "查询案件派单原因", state: "unapproved" as const },
      { id: "ops.dispatch-plans.read", label: "查看派单计划", state: "unapproved" as const },
      { id: "ops.dispatch-queue.read", label: "查看派单队列", state: "unapproved" as const },
      { id: "ops.dispatch-health.read", label: "查看派单健康状态", state: "unapproved" as const },
    ];
    const view = await render(true, data);
    try {
      const form = view.container.querySelector("form")!;
      await act(async () => setValue(form.querySelector("select")!, "shared_business_read"));
      const offered = [...form.querySelectorAll("fieldset label")].map((label) => label.querySelector("span > span")?.textContent);
      expect(offered).toEqual(["查看接入身份", "查询本金", "查询案件跟进", "查看管理报告", "查询线路外呼提交量", "查看运营告警", "查看案件材料状态", "查看通话记录列表（不含录音和催记正文）", "查看经营漏斗汇总",
        "查看外呼覆盖率账", "查询案件派单原因", "查看派单计划", "查看派单队列", "查看派单健康状态"]);
      expect(offered).not.toContain("查询租户案件快照");
    } finally {
      await view.done();
    }
  });

  it("clears the requested capabilities once a terminal request is submitted", async () => {
    const view = await render(true);
    const form = view.container.querySelector("form")!;
    const purpose = [...form.querySelectorAll("label")].find((label) => label.textContent?.startsWith("接入用途"))!.querySelector("select")!;
    await act(async () => setValue(purpose, "business_action"));
    await act(async () => setValue(form.querySelector('input[placeholder="例如：办公室 MacBook"]')!, "Fixture laptop"));
    const box = () => [...form.querySelectorAll("label")].find((label) => label.textContent === "未登记说明 fixture.record.read")!
      .querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await act(async () => { box().click(); });
    expect(box().checked).toBe(true);
    await act(async () => { form.requestSubmit(); });
    await settle();
    const post = view.fetch.mock.calls.find(([, init]) => init?.method === "POST");
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({
      action: "request", clientType: "operator_cli", deviceLabel: "Fixture laptop",
      resourceType: "business_action", scopeIds: ["fixture.record.read"],
    });
    expect(view.container.textContent).toContain("已提交申请，等待批准。");
    expect(box().checked).toBe(false);
    await view.done();
  });
});

it.each([true, false])("requires personal selection and confirmation with the business channel open=%s", async (businessOn) => {
  const selectedRef = "a".repeat(64);
  const view = await render(businessOn, {
    ...overview(businessOn),
    mine: [
      { ...row("own-other-terminal", "owner", "business_action", "approved"), deviceLabel: "Same terminal" },
      { ...row("own-live-terminal", "owner", "business_action", "approved"), deviceLabel: "Same terminal" },
    ],
    ownBusinessSessionRefs: { "own-other-terminal": "b".repeat(64), "own-live-terminal": selectedRef },
    ownBusinessSessionReceipts: [{ receiptRef: "synthetic-ended-session", endedAt: "2026-12-13T07:00:00.000Z" }],
  });
  const own = [...view.container.querySelectorAll("tr")].find((tr) => tr.textContent?.includes("own-live-terminal"))!;
  expect(Boolean(own.querySelector('a[href="/operator-device"]'))).toBe(businessOn);
  const start = [...own.querySelectorAll("button")].find((button) => button.textContent === "结束会话")!;
  const dialog = () => document.body.querySelector('[aria-label="确认结束本人终端会话"]');
  const select = async () => act(async () => start.click());
  const postCalls = () => view.fetch.mock.calls.filter(([, init]) => init?.method === "POST");
  await select();
  expect(own.textContent).toContain("Same terminal");
  expect(dialog()?.textContent).toContain("Same terminal");
  expect(dialog()?.textContent).toContain("own-live-terminal");
  expect(dialog()?.textContent).not.toContain("own-other-terminal");
  expect(dialog()?.textContent).toContain("原批准会保留");
  if (!businessOn) expect(dialog()?.textContent).toContain("通道开启后可使用本人密码重新配对");
  expect(postCalls()).toHaveLength(0);
  const cancel = [...dialog()!.querySelectorAll("button")].find((btn) => btn.textContent === "取消")!;
  await act(async () => cancel.click());
  expect(dialog()).toBeNull();
  expect(postCalls()).toHaveLength(0);
  await select();
  const confirm = [...dialog()!.querySelectorAll("button")].find((btn) => btn.textContent === "确认结束")!;
  await act(async () => confirm.click());
  await settle();
  expect(postCalls()).toHaveLength(1);
  expect(JSON.parse(String(postCalls()[0][1]?.body))).toEqual({
    action: "end_own_session", connectionId: "own-live-terminal", sessionRef: selectedRef,
  });
  expect(view.container.textContent).toContain("synthetic-ended-session");
  await view.done();
});

it.each([true, false])("discards a rejected selection and shows the modal error even when reload succeeds=%s", async (reloadSucceeds) => {
  const selection = { connectionId: "stale-terminal", sessionRef: "a".repeat(64) };
  const data = {
    ...overview(false),
    mine: [row(selection.connectionId, "owner", "business_action", "approved"), row("other-terminal", "owner", "business_action", "approved")],
    ownBusinessSessionRefs: { [selection.connectionId]: selection.sessionRef, "other-terminal": "b".repeat(64) },
  };
  const view = await render(false, data);
  view.fetch.mockResolvedValueOnce(Response.json({ error: "STATE_CONFLICT" }, { status: 409 }));
  if (reloadSucceeds) {
    view.fetch.mockResolvedValueOnce(Response.json({ ...data, ownBusinessSessionRefs: { "other-terminal": "b".repeat(64) } }));
  } else {
    view.fetch.mockRejectedValueOnce(new Error("Fixture overview unavailable"));
  }
  const myTable = view.container.querySelector("table")!;
  const endButton = (ref: string) => [...[...myTable.querySelectorAll("tr")]
    .find((tr) => tr.textContent?.includes(ref))!.querySelectorAll("button")].find((button) => button.textContent === "结束会话");
  const dialog = () => document.body.querySelector('[aria-label="确认结束本人终端会话"]')!;
  await act(async () => endButton(selection.connectionId)!.click());
  const confirm = [...dialog().querySelectorAll("button")].find((button) => button.textContent === "确认结束")!;
  await act(async () => confirm.click());
  expect(dialog().querySelector('[role="alert"]')?.textContent).toContain("状态已变化");
  expect(confirm.disabled).toBe(true);
  expect(endButton(selection.connectionId)).toBeUndefined();
  expect(endButton("other-terminal")).toBeDefined();
  await act(async () => confirm.click());
  expect(view.fetch.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual(["GET", "POST", "GET"]);
  await view.done();
});
