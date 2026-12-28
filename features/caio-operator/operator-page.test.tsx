import { WorkspaceRole } from "@prisma/client";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const getCurrentCaioOperatorSession = vi.hoisted(() => vi.fn());
const getCaioOperatorReadout = vi.hoisted(() => vi.fn());

vi.mock("@/lib/auth/session", () => ({ getCurrentCaioOperatorSession }));
vi.mock("@/features/caio-operator/queries", () => ({ getCaioOperatorReadout }));
vi.mock("@/lib/i18n/request-locale.server", () => ({
  resolveWorkspaceUiLocaleForRequest: vi.fn(async ({ workspaceDefaultLocale }) => workspaceDefaultLocale),
}));
vi.mock("next/navigation", () => ({
  notFound: () => { throw new Error("not found"); },
  usePathname: () => "/caio/operator",
  useRouter: () => ({ refresh: vi.fn() }),
}));

import CaioOperatorPage from "@/app/caio/operator/page";

// The page sits outside the workspace shell, so nothing above it supplies WorkspaceUiProvider.
describe("/caio/operator page", () => {
  beforeEach(() => {
    getCurrentCaioOperatorSession.mockReset();
    getCaioOperatorReadout.mockReset().mockResolvedValue(null);
  });

  it.each([["zh-CN", "Helm CAIO 运营登记"], ["en-US", "Helm CAIO operator registration"]])(
    "renders without the workspace shell in %s", async (defaultLocale, title) => {
      getCurrentCaioOperatorSession.mockResolvedValue({
        membership: { role: WorkspaceRole.OWNER }, workspace: { id: "w1", defaultLocale }, user: { id: "u1" },
      });
      const html = renderToStaticMarkup(await CaioOperatorPage());
      expect(html).toContain(title);
      expect(html).toContain('data-caio-operator-state="true"');
      // The trail links to workspace pages this standalone surface does not serve.
      expect(html).not.toContain("data-breadcrumb-trail");
    });

  it("still refuses a member who is not the owner before any read", async () => {
    getCurrentCaioOperatorSession.mockResolvedValue({
      membership: { role: WorkspaceRole.ADMIN }, workspace: { id: "w1", defaultLocale: "zh-CN" }, user: { id: "u1" },
    });
    await expect(CaioOperatorPage()).rejects.toThrow("not found");
    expect(getCaioOperatorReadout).not.toHaveBeenCalled();
  });
});
