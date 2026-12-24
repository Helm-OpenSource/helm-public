// @vitest-environment jsdom
import { act, isValidElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import nextConfig from "@/next.config";

const state = vi.hoisted(() => ({ enabled: true }));
vi.mock("next/navigation", () => ({ notFound: () => { throw new Error("NEXT_NOT_FOUND"); } }));
vi.mock("@/lib/auth/session", () => ({
  getCurrentWorkspaceSession: async () => ({ workspace: { id: "work", name: "Fixture workspace" }, user: { id: "member" } }),
}));
vi.mock("@/lib/ai-device/unified-contract", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai-device/unified-contract")>()),
  readUnifiedLoginConfig: () => (state.enabled ? { issuer: "https://issuer.example.test" } : null),
}));
import UnifiedDevicePage from "@/app/(workspace)/ai-device/unified/page";
import { UnifiedConfirmClient } from "./unified-confirm-client";

afterEach(() => {
  state.enabled = true;
  vi.unstubAllGlobals();
});

const lookup = (oneClick: boolean) => ({
  pairingId: "pairing-1", clientType: "codex", deviceLabel: "Fixture laptop", requestedAt: "2026-12-16T08:00:00.000Z",
  callbackRegistered: true, sameNetwork: true,
  shared: [{ connectionId: "shared-1", scopes: ["identity.read"], destinationPolicyRef: "fixture.managed.v1", oneClick: false }],
  business: [{ connectionId: "business-1", scopes: ["fixture.record.read"], oneClick }],
});

function setValue(element: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

async function render(answers: Array<{ status: number; body: unknown }>, linkCode = "ABCD-EFGH") {
  const fetch = vi.fn(async () => {
    const next = answers.shift() ?? { status: 500, body: {} };
    return new Response(JSON.stringify(next.body), { status: next.status });
  });
  vi.stubGlobal("fetch", fetch);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<UnifiedConfirmClient workspaceId="work" workspaceName="Fixture workspace" linkCode={linkCode} />));
  const button = (label: string) => [...container.querySelectorAll("button")].find((b) => b.textContent?.startsWith(label))!;
  const click = async (label: string) => { await act(async () => button(label).click()); await settle(); };
  // Picks the radio whose label shows this scope.
  const choose = async (scope: string) => {
    const radio = [...container.querySelectorAll("label")].find((label) => label.textContent?.startsWith(scope))!.querySelector("input")!;
    await act(async () => radio.click());
  };
  const bodies = () => fetch.mock.calls.map((call) => JSON.parse(String((call as unknown as [string, RequestInit])[1].body)));
  // The member types what the terminal shows.
  const digits = () => container.querySelector<HTMLInputElement>("input[inputmode=numeric]");
  const typeDigits = async (value: string) => { await act(async () => setValue(digits()!, value)); };
  const typeCode = async (value: string) => {
    await act(async () => setValue(container.querySelector<HTMLInputElement>("input:not([type]), input[type=text]")!, value));
  };
  return { container, fetch, click, choose, button, bodies, digits, typeDigits, typeCode, done: async () => { await act(async () => root.unmount()); container.remove(); } };
}

describe("unified terminal sign-in confirmation page", () => {
  it("is not found while unified sign-in is off, and refuses framing and caching", async () => {
    state.enabled = false;
    await expect(UnifiedDevicePage({ searchParams: Promise.resolve({}) })).rejects.toThrow("NEXT_NOT_FOUND");
    const rules = (await nextConfig.headers?.()) ?? [];
    expect(rules.find((rule) => rule.source === "/ai-device/unified")?.headers).toEqual(expect.arrayContaining([
      { key: "X-Frame-Options", value: "DENY" },
      { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
      { key: "Cache-Control", value: "no-store, private" },
      { key: "Referrer-Policy", value: "no-referrer" },
    ]));
  });

  it("passes on only a well-formed pairing code from the address, as link-borne", async () => {
    const props = async (code: unknown) => {
      const page = await UnifiedDevicePage({ searchParams: Promise.resolve({ code } as { code?: string }) }) as ReactElement<{ children: ReactElement<Parameters<typeof UnifiedConfirmClient>[0]> }>;
      expect(isValidElement(page.props.children)).toBe(true);
      return page.props.children.props;
    };
    expect(await props("ABCD-EFGH")).toEqual({ workspaceId: "work", workspaceName: "Fixture workspace", linkCode: "ABCD-EFGH" });
    expect((await props("<script>")).linkCode).toBe("");
    expect((await props(["A", "B"])).linkCode).toBe("");
    expect((await props(undefined)).linkCode).toBe("");
  });

  it("asks for the terminal's two digits, shows the two scope groups, and asks for the password unless every choice may skip it", async () => {
    const view = await render([{ status: 200, body: lookup(true) }]);
    await view.click("核对设备");
    const text = view.container.textContent ?? "";
    expect(text).toContain("终端显示的两位核对数字");
    expect(view.digits()!.value).toBe("");
    expect(text).toContain("只读访问");
    expect(text).toContain("业务操作");
    expect(text).toContain("identity.read");
    expect(text).toContain("fixture.record.read");
    // Business access may write: it starts unbound, and only the shared-read choice is made.
    const skips = [...view.container.querySelectorAll("label")].filter((label) => label.textContent === "这次不绑定");
    expect(skips[1]!.querySelector("input")!.checked).toBe(true);
    // The shared-read choice is not one-click eligible: the password is needed.
    expect(view.container.querySelector("input[type=password]")).not.toBeNull();
    // Leaving shared-read unbound and choosing business, which alone may skip it.
    await act(async () => skips[0]!.querySelector("input")!.click());
    await view.choose("fixture.record.read");
    expect(view.container.querySelector("input[type=password]")).toBeNull();
    expect(view.button("确认登录").textContent).toBe("确认登录（无需密码）");
    // Not before the two digits are typed.
    expect(view.button("确认登录").disabled).toBe(true);
    await view.typeDigits("47");
    expect(view.button("确认登录").disabled).toBe(false);
    await view.done();
  });

  it("hands a one-click confirmation back to the terminal through the server-built loopback address only", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    const redirectUri = `http://127.0.0.1:53682/callback?receipt=hur_${"R".repeat(43)}&state=${"C".repeat(43)}`;
    const view = await render([
      { status: 200, body: { ...lookup(true), shared: [] } },
      { status: 200, body: { status: "bound", oneClick: true, redirectUri } },
    ]);
    await view.click("核对设备");
    await view.choose("fixture.record.read");
    await view.typeDigits("47");
    await view.click("确认登录");
    expect(view.bodies()[0]).toEqual({ workspaceId: "work", userCode: "ABCD-EFGH", action: "lookup", viaLink: true });
    expect(view.bodies()[1]).toEqual({
      workspaceId: "work", userCode: "ABCD-EFGH", action: "bind", pairingId: "pairing-1", matchCode: "47", businessConnectionId: "business-1",
    });
    expect(assign).toHaveBeenCalledWith(redirectUri);
    expect(view.container.textContent).toContain("改用配对码加密码");
    // The receipt is handed over by navigation, never rendered.
    expect(view.container.textContent).not.toContain("hur_");
    await view.done();
  });

  it("follows no address other than a loopback receipt", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    const receipt = "hur_" + "R".repeat(43) + "&state=" + "C".repeat(43);
    for (const redirectUri of [`https://elsewhere.example.test/callback?receipt=${receipt}`,
      `http://127.0.0.1:53682/callback?receipt=${receipt}&next=x`, `http://localhost:53682/callback?receipt=${receipt}`,
      `http://[::1]:53682/callback?receipt=${receipt}`,
      `http://127.0.0.1:1023/callback?receipt=${receipt}`, `http://127.0.0.1:70000/callback?receipt=${receipt}`,
      // Without the state, or with a short one.
      `http://127.0.0.1:53682/callback?receipt=hur_${"R".repeat(43)}`, `http://127.0.0.1:53682/callback?receipt=hur_${"R".repeat(43)}&state=short`]) {
      const view = await render([
        { status: 200, body: { ...lookup(true), shared: [] } },
        { status: 200, body: { status: "bound", oneClick: true, redirectUri } },
      ]);
      await view.click("核对设备");
      await view.choose("fixture.record.read");
      await view.typeDigits("47");
      await view.click("确认登录");
      expect(view.container.textContent).toContain("请在终端重新登录，改用配对码加密码");
      await view.done();
    }
    expect(assign).not.toHaveBeenCalled();
  });

  it("falls back to the password when the server requires it, and sends the password only then", async () => {
    const view = await render([
      { status: 200, body: { ...lookup(true), shared: [] } },
      { status: 403, body: { error: { code: "password_required" } } },
      { status: 200, body: { status: "bound", oneClick: false } },
    ]);
    await view.click("核对设备");
    await view.choose("fixture.record.read");
    await view.typeDigits("47");
    await view.click("确认登录");
    expect(view.container.textContent).toContain("需要重新输入登录密码");
    const password = view.container.querySelector<HTMLInputElement>("input[type=password]")!;
    await act(async () => setValue(password, "FIXTURE_PASSWORD_PLACEHOLDER"));
    await view.click("确认登录");
    expect(view.bodies()[1]).not.toHaveProperty("password");
    expect(view.bodies()[2]).toMatchObject({ action: "bind", password: "FIXTURE_PASSWORD_PLACEHOLDER" });
    expect(view.container.textContent).toContain("请回到终端完成登录");
    await view.done();
  });

  it("never puts a code from the address in the field, and asks for it by hand when the server will not take it from a link", async () => {
    const view = await render([
      { status: 400, body: { error: { code: "pairing_code_invalid" } } },
      { status: 200, body: { ...lookup(false), callbackRegistered: false } },
    ]);
    // Nothing prefilled: the code from the address is only offered as link-borne.
    expect(view.container.querySelector("input:not([type]), input[type=text]")).toBeNull();
    await view.click("核对设备");
    expect(view.container.textContent).toContain("请手动输入终端显示的配对码");
    const field = view.container.querySelector<HTMLInputElement>("input:not([type]), input[type=text]")!;
    expect(field.value).toBe("");
    await view.typeCode("WXYZ-2345");
    await view.click("核对设备");
    expect(view.bodies()).toEqual([
      { workspaceId: "work", userCode: "ABCD-EFGH", action: "lookup", viaLink: true },
      { workspaceId: "work", userCode: "WXYZ-2345", action: "lookup" },
    ]);
    expect(view.digits()).not.toBeNull();
    await view.done();
  });

  it("warns plainly when the browser and the terminal are on different networks, without blocking", async () => {
    const view = await render([
      { status: 200, body: { ...lookup(true), shared: [], sameNetwork: false } },
      { status: 200, body: { status: "bound", oneClick: false } },
    ]);
    await view.click("核对设备");
    expect(view.container.querySelector("[role=alert]")?.textContent).toContain("不在同一网络");
    await view.choose("fixture.record.read");
    await view.typeDigits("47");
    await view.click("确认登录");
    expect(view.container.textContent).toContain("请回到终端完成登录");
    const same = await render([{ status: 200, body: lookup(true) }]);
    await same.click("核对设备");
    expect(same.container.querySelector("[role=alert]")).toBeNull();
    await same.done();
    await view.done();
  });

  it("clears the digits after a wrong entry and keeps the pairing open for another try", async () => {
    const view = await render([
      { status: 200, body: { ...lookup(false), shared: [] } },
      { status: 400, body: { error: { code: "pairing_code_invalid" } } },
    ]);
    await view.click("核对设备");
    await view.choose("fixture.record.read");
    await view.typeDigits("12");
    const password = view.container.querySelector<HTMLInputElement>("input[type=password]")!;
    await act(async () => setValue(password, "FIXTURE_PASSWORD_PLACEHOLDER"));
    await view.click("确认登录");
    expect(view.container.textContent).toContain("配对码或核对数字不正确");
    expect(view.digits()!.value).toBe("");
    expect(view.container.textContent).toContain("Fixture laptop");
    await view.done();
  });
});
