// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ start: vi.fn(), complete: vi.fn(), success: vi.fn(), error: vi.fn(), push: vi.fn() }));
vi.mock("next/navigation", () => ({
  usePathname: () => "/login",
  useRouter: () => ({ push: mocks.push, refresh: vi.fn(), replace: vi.fn() }),
}));
vi.mock("sonner", () => ({ toast: { success: mocks.success, error: mocks.error } }));
vi.mock("@/features/auth/actions", () => ({
  beginPublicPhoneEntryAction: vi.fn(), loginAction: vi.fn(), loginWithPhoneCodeAction: vi.fn(), passwordLoginAction: vi.fn(),
  startTrialSignupAction: mocks.start, completeTrialSignupVerificationAction: mocks.complete,
}));

import { LoginPanel } from "@/features/auth/login-panel";

const email = "owner@example.test";
const copy = {
  "zh-CN": "手机号还没验证，这次不会保存。",
  "en-US": "The phone number has not been verified, so it will not be saved this time.",
} as const;

async function withPanel(
  input: { locale: keyof typeof copy; phoneUnconfirmed: boolean },
  run: (container: HTMLElement) => Promise<void>,
) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(
    <LoginPanel
      locale={input.locale} surface="login" entryIntent="new-trial" initialTab="signup"
      prefillSignup={{ email, phone: "13800000000", organizationName: "Acme", phoneUnconfirmed: input.phoneUnconfirmed }}
    />,
  ));
  try {
    await run(container);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
}
const note = (container: HTMLElement) => container.querySelector('[data-testid="signup-phone-not-saved"]')?.textContent;
const submit = (container: HTMLElement) =>
  act(async () => container.querySelector<HTMLButtonElement>('[data-testid="verified-trial-start"]')!.click());

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  Object.values(mocks).forEach((mock) => mock.mockReset());
});

it.each(["zh-CN", "en-US"] as const)("says before signup that an unverified phone is not saved: %s", async (locale) => {
  await withPanel({ locale, phoneUnconfirmed: true }, async (container) => {
    expect(note(container)).toBe(copy[locale]);
    // The provider confirmed this email only.
    const input = container.querySelector<HTMLInputElement>("#verified-trial-email")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "other@example.test");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(note(container)).toBeUndefined();
  });
  await withPanel({ locale, phoneUnconfirmed: false }, async (container) => expect(note(container)).toBeUndefined());
});

const started = {
  ok: true, step: "verify", enrollmentId: "enrollment-1",
  requiresVerificationCodes: false, requiresEmailCode: false, requiresPhoneCode: false, savesPhone: false,
  verificationPreview: { deliveryMode: "IN_APP_PREVIEW", email, phone: "+8613800000000", emailCode: null, phoneCode: null },
};

it("finishes without asking for a code and repeats that the phone was not saved", async () => {
  mocks.start.mockResolvedValue(started);
  mocks.complete.mockResolvedValue({ ok: true, redirectTo: "/setup" });
  await withPanel({ locale: "zh-CN", phoneUnconfirmed: true }, async (container) => {
    await submit(container);
    expect(mocks.complete).toHaveBeenCalledTimes(1);
    expect(mocks.success).toHaveBeenCalledWith("注册已完成", { description: copy["zh-CN"] });
    expect(mocks.push).toHaveBeenCalledWith("/setup");
  });
});

it("does not call an unverified phone confirmed when completion has to be retried", async () => {
  mocks.start.mockResolvedValue(started);
  mocks.complete.mockResolvedValue({ ok: false, error: "synthetic" });
  await withPanel({ locale: "zh-CN", phoneUnconfirmed: true }, async (container) => {
    await submit(container);
    const text = (name: string) => container.querySelector(`[data-testid="signup-${name}-code-preview"]`)?.textContent;
    expect([text("email"), text("phone")]).toEqual(["钉钉已确认", "未验证，不保存"]);
    expect(container.textContent).not.toContain("邮箱和手机号已与钉钉授权身份一致");
    expect(note(container)).toBe(copy["zh-CN"]);
  });
});

it("shows the delivery failure instead of saying the code was sent", async () => {
  mocks.start.mockResolvedValue({ ok: false, error: "验证码邮件没有发出去，请稍后重新开始注册。" });
  await withPanel({ locale: "zh-CN", phoneUnconfirmed: false }, async (container) => {
    await submit(container);
    expect(mocks.error).toHaveBeenCalledWith("验证码邮件没有发出去，请稍后重新开始注册。");
    expect(container.textContent).not.toContain("邮箱验证码已发送");
    expect(container.querySelector<HTMLButtonElement>('[data-testid="verified-trial-start"]')!.disabled).toBe(false);
  });
});
