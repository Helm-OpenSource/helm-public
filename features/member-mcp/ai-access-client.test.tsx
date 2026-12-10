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
    runtimeEnabled: true, approvedClients: ["codex"], sharedApprovedClients: ["codex"], sharedDevicePairingAvailable: true,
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
  };
}

async function render(businessOn: boolean) {
  const fetch = vi.fn(async (_url: string, init?: RequestInit) => new Response(
    JSON.stringify(init?.method === "POST" ? {} : overview(businessOn)), { status: 200 },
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

describe("member connection settings", () => {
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
});
