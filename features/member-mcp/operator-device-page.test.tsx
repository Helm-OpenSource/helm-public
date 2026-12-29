// @vitest-environment jsdom
import { isValidElement, act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import nextConfig from "@/next.config";

const state = vi.hoisted(() => ({ enabled: true }));
vi.mock("next/navigation", () => ({ notFound: () => { throw new Error("NEXT_NOT_FOUND"); } }));
vi.mock("@/lib/auth/session", () => ({
  getCurrentWorkspaceSession: async () => ({ workspace: { id: "work", name: "Fixture workspace", status: "ACTIVE" }, user: { id: "member" },
    membership: { id: "membership", workspaceId: "work", userId: "member", role: "MEMBER", status: "ACTIVE", accessScope: null } }),
}));
vi.mock("@/lib/ai-device/business-action-contract", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai-device/business-action-contract")>()),
  readBusinessActionConfig: () => (state.enabled ? { issuer: "https://issuer.example.test" } : null),
}));
vi.mock("@/lib/member-mcp/connection-service", () => ({
  listMyMemberAgentConnections: async () => [
    { id: "business-approved", resourceType: "business_action", status: "approved", clientType: "operator_cli", deviceLabel: "Terminal",
      scopes: ["platform.blocker.list", "fixture.unnamed.read"] },
    { id: "business-requested", resourceType: "business_action", status: "requested", clientType: "operator_cli", deviceLabel: "Pending", scopes: ["platform.commitment.list"] },
    { id: "shared-approved", resourceType: "shared_business_read", status: "approved", clientType: "codex", deviceLabel: "AI client", scopes: ["identity.read"] },
  ],
}));
import OperatorDevicePage from "@/app/(workspace)/operator-device/page";
import { AiDeviceConfirmClient } from "./ai-device-confirm-client";

afterEach(() => {
  state.enabled = true;
  vi.unstubAllGlobals();
});

const displays = { "fixture.read": { label: "查看示例", description: "不修改数据。" } };

describe("operator terminal verification page", () => {
  it("is not found while the business channel is off", async () => {
    state.enabled = false;
    await expect(OperatorDevicePage()).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("offers only the member's approved business connections to the business confirmation flow", async () => {
    const page = await OperatorDevicePage() as ReactElement<{ children: ReactElement<Parameters<typeof AiDeviceConfirmClient>[0]> }>;
    const client = page.props.children;
    expect(isValidElement(client)).toBe(true);
    expect(client.props).toEqual({
      family: "business", workspaceId: "work", workspaceName: "Fixture workspace",
      approved: [{ id: "business-approved", clientType: "operator_cli", label: "Terminal" }],
      displays: { "platform.blocker.list": { label: "查看阻碍" } },
    });
  });

  it("refuses framing and caching", async () => {
    const rules = (await nextConfig.headers?.()) ?? [];
    expect(rules.find((rule) => rule.source === "/operator-device")?.headers).toEqual(expect.arrayContaining([
      { key: "X-Frame-Options", value: "DENY" },
      { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
      { key: "Cache-Control", value: "no-store, private" },
    ]));
  });

  it("names each approved connection's client the way the settings page does, in both families", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const options = () => [...container.querySelectorAll("option")].map((option) => option.textContent);
    await act(async () => root.render(<AiDeviceConfirmClient family="business" workspaceId="work" workspaceName="Fixture workspace" displays={displays}
      approved={[{ id: "business-approved", clientType: "operator_cli", label: "Terminal" }]} />));
    expect(options()).toEqual(["请选择", "Terminal · 业务操作终端"]);
    await act(async () => root.render(<AiDeviceConfirmClient workspaceId="work" workspaceName="Fixture workspace" displays={displays}
      approved={[{ id: "shared-approved", clientType: "codex", label: "AI client" }]} />));
    expect(options()).toEqual(["请选择", "AI client · Codex（ChatGPT）（境外）"]);
    await act(async () => root.unmount());
    container.remove();
  });

  it("answers a wrong code with the generic message and asks only the business endpoint", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { code: "pairing_code_invalid" } }), { status: 400 }));
    vi.stubGlobal("fetch", fetch);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<AiDeviceConfirmClient family="business" workspaceId="work" workspaceName="Fixture workspace" displays={displays}
      approved={[{ id: "business-approved", clientType: "operator_cli", label: "Terminal" }]} />));
    const setValue = (element: HTMLInputElement | HTMLSelectElement, value: string) => {
      const prototype = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
      element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
    };
    await act(async () => {
      setValue(container.querySelector("select")!, "business-approved");
      setValue(container.querySelector("input")!, "BCDF-GHJK");
    });
    const form = container.querySelector("form")!;
    await act(async () => { form.requestSubmit(); });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(fetch).toHaveBeenCalledWith("/api/settings/operator-device", expect.objectContaining({ method: "POST" }));
    expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual({
      action: "lookup", workspaceId: "work", connectionId: "business-approved", userCode: "BCDF-GHJK",
    });
    expect(container.querySelector('[role="status"]')?.textContent).toBe("配对码无效、已使用或过期。请回到原客户端重试。");
    expect(container.textContent).toContain("确认业务操作终端");
    await act(async () => root.unmount());
    container.remove();
  });

  it.each([
    ["business", "/api/settings/operator-device", "business-approved", "operator_cli"],
    ["shared", "/api/settings/ai-device", "shared-approved", "codex"],
  ] as const)("%s family: warns before the password only when the typed code binds a business terminal", async (family, endpoint, id, clientType) => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      pairingId: "pairing", clientType, deviceLabel: "Terminal", requestedAt: "2026-12-23T00:00:00.000Z", scopes: ["fixture.read"],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<AiDeviceConfirmClient family={family} workspaceId="work" workspaceName="Fixture workspace" displays={displays}
      approved={[{ id, clientType, label: "Terminal" }]} />));
    const setValue = (element: HTMLInputElement | HTMLSelectElement, value: string) => {
      const prototype = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
      element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
    };
    await act(async () => {
      setValue(container.querySelector("select")!, id);
      setValue(container.querySelector("input")!, "BCDF-GHJK");
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    await act(async () => { container.querySelector("form")!.requestSubmit(); });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(fetch).toHaveBeenCalledWith(endpoint, expect.objectContaining({ method: "POST" }));
    expect(container.querySelector("dl")!.textContent).toContain("查看示例 fixture.read不修改数据。");
    const password = container.querySelector('input[type="password"]')!;
    expect(password).not.toBeNull();
    const alerts = [...container.querySelectorAll('[role="alert"]')];
    if (family === "business") {
      expect(alerts.map((alert) => alert.textContent)).toEqual([
        "配对码是手动输入的，确认后该终端可以执行业务操作。只有你自己刚在自己的终端上发起时才继续；别人发给你的，请点“不授权”。",
      ]);
      expect(alerts[0]!.compareDocumentPosition(password) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    } else {
      expect(alerts).toEqual([]);
    }
    await act(async () => root.unmount());
    container.remove();
  });
});
