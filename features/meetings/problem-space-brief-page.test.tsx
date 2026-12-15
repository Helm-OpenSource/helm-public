import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import ProblemSpaceBriefPage from "@/app/(workspace)/runtime/problem-spaces/[id]/brief/page";
import { ProblemSpaceReadCard } from "./problem-space-read-card";

const { read } = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("@/lib/helm-v2/runtime-upgrade", () => ({ readProblemSpaceEdgeBrief: read }));
vi.mock("@/lib/auth/session", () => ({ getCurrentWorkspace: async () => ({ id: "workspace-brief-fixture", defaultLocale: "zh-CN" }) }));
vi.mock("@/lib/i18n/request-locale.server", () => ({ getRequestUiLocaleCandidate: async () => "zh-CN", getDeploymentProfileDefaultLocaleCandidate: () => undefined }));
vi.mock("next/navigation", () => ({ notFound: () => { throw new Error("not found fixture"); } }));

const first = "problem-first-fixture";
const second = "problem-second-fixture";
const stored = (title: string) => ({ title, summary: `${title}的独立摘要`, markdown: `${title}的正文` });
const olderBrief = stored("早于概览的简报");
const secondBrief = stored("贡献者简报");
const baseProblem: ComponentProps<typeof ProblemSpaceReadCard>["problem"] = {
  id: first, title: "相同合成标题", status: "WATCHING", summary: "合成问题摘要", nextStep: "复核",
  ownerHint: null, groundingSummary: "合成来源", driSummary: null, conflictSummary: null,
};
const page = async (id: string, audience?: string) => renderToStaticMarkup(await ProblemSpaceBriefPage({
  params: Promise.resolve({ id }), searchParams: Promise.resolve({ audience }),
}));

describe("read-only problem-space brief pages", () => {
  beforeEach(() => {
    read.mockReset();
    read.mockImplementation(async ({ problemSpaceId, audience }) => {
      if (problemSpaceId === first) return { brief: olderBrief };
      if (problemSpaceId === second) return { brief: audience === "IC" ? secondBrief : null };
      return null;
    });
  });

  it("renders one on-demand link per problem even with identical display titles", () => {
    const markup = renderToStaticMarkup(<>
      <ProblemSpaceReadCard problem={baseProblem} english={false} badgeVariant="neutral" />
      <ProblemSpaceReadCard problem={{ ...baseProblem, id: second }} english={false} badgeVariant="neutral" />
    </>);
    for (const id of [first, second]) expect(markup).toContain(`href="/runtime/problem-spaces/${id}/brief?audience=PLAYER_COACH"`);
    expect(markup.match(/查看简报/g)).toHaveLength(2);
    expect(read).not.toHaveBeenCalled();
  });

  it("uses the selected workspace, object and audience without relying on a meeting preview", async () => {
    const coach = await page(first);
    expect(read).toHaveBeenLastCalledWith({ workspaceId: "workspace-brief-fixture", problemSpaceId: first, audience: "PLAYER_COACH" });
    for (const text of Object.values(olderBrief)) expect(coach).toContain(text);
    expect(coach).toContain(`href="/runtime/problem-spaces/${first}/brief?audience=IC"`);
    expect(coach).not.toContain("尚未生成");

    const missing = await page(second);
    expect(read).toHaveBeenLastCalledWith({ workspaceId: "workspace-brief-fixture", problemSpaceId: second, audience: "PLAYER_COACH" });
    expect(missing).toContain("这份问题空间简报尚未生成。");
    expect(missing).not.toContain(secondBrief.title);

    const contributor = await page(second, "IC");
    expect(read).toHaveBeenLastCalledWith({ workspaceId: "workspace-brief-fixture", problemSpaceId: second, audience: "IC" });
    expect(contributor).toContain(secondBrief.markdown);
    expect(contributor).not.toContain("尚未生成");
  });

  it("keeps invalid or inaccessible objects and read faults distinct from the ungenerated page", async () => {
    await expect(page(first, "unknown")).rejects.toThrow("not found fixture");
    expect(read).not.toHaveBeenCalled();
    await expect(page("inaccessible-fixture")).rejects.toThrow("not found fixture");
    read.mockRejectedValueOnce(new Error("read failure fixture"));
    await expect(page(first)).rejects.toThrow("read failure fixture");
  });
});
