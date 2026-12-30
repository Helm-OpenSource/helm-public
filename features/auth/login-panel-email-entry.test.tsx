/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const login = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }), usePathname: () => "/" }));
vi.mock("@/features/auth/actions", () => ({ loginAction: login }));

import { LoginPanel } from "./login-panel";

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it.each(["zh-CN", "en-US"] as const)("offers email entry only where the page turns it on (%s)", locale => {
  render(<LoginPanel locale={locale} surface="landing" prefillCompatibilityEmail="invited@example.com" autoContinueCompatibility />);
  expect(screen.queryByTestId("public-login-email")).toBeNull();
  expect(screen.queryByText(/窄兼容入口|Narrow compatibility path/)).toBeNull();
  expect(login).not.toHaveBeenCalled();
  cleanup();
  render(<LoginPanel locale={locale} surface="landing" allowEmailEntry />);
  expect(screen.getByTestId("public-login-email")).toBeTruthy();
  expect(screen.getByText(/窄兼容入口|Narrow compatibility path/)).toBeTruthy();
});
