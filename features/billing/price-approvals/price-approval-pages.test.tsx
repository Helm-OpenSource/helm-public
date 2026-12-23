import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

// The server pages decide gate and workspace (via the runtime viewer), role-dependent controls and which state to show; the service
// is replaced by fixed answers here (its rules are tested against MySQL).
const state = vi.hoisted(() => ({
  viewer: { authSessionId: "as-1", userId: "u-checker", workspaceId: "ws-r", reserved: true } as null | { userId: string },
  english: false, checker: true, list: null as unknown, read: null as unknown, error: null as unknown,
}));
vi.mock("next/navigation", () => ({ notFound: () => { throw new Error("NEXT_NOT_FOUND"); }, useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/components/shared/public-locale-switcher", () => ({ PublicLocaleSwitcher: () => null }));
vi.mock("@/components/shared/theme-toggle", () => ({ ThemeToggle: () => null }));
vi.mock("@/lib/billing/platform/price-page-runtime", () => ({
  pricePageViewer: async () => state.viewer, pricePageEnglish: async () => state.english, pricePageIsChecker: async () => state.checker,
  pricePageNow: async () => Date.now(), pricePageMetadata: async (title: (english: boolean) => string) => ({ guarded: title(false) }),
}));
vi.mock("@/lib/billing/platform/price-page", () => ({
  listPriceOperations: async () => { if (state.error) throw state.error; return state.list; },
  readPriceOperation: async () => { if (state.error) throw state.error; return state.read; },
}));
import { PlatformOperationRefusal } from "@/lib/billing/platform/platform-operations";
import { formatBeijing } from "@/lib/billing/platform/price-page-format";
import ListPage, { generateMetadata as listMetadata } from "@/app/admin/billing/price-approvals/page";
import NewPage, { generateMetadata as newMetadata } from "@/app/admin/billing/price-approvals/new/page";
import DetailPage, { generateMetadata as detailMetadata } from "@/app/admin/billing/price-approvals/[id]/page";

const DAY = 86_400_000;
const iso = (days: number) => new Date(Math.floor(Date.now() / DAY) * DAY + days * DAY - 8 * 3_600_000).toISOString();
const request = (extra: object = {}) => ({ kind: "price_publish", productCode: "synthetic.call", version: 2, billingEventRef: "event:synthetic-call",
  meterUnit: "minute", acceptanceRef: "acceptance:synthetic", unitPriceFenNumerator: "25", unitPriceDenominator: "2",
  effectiveFrom: iso(10), effectiveUntil: iso(40), approvalRef: "pricing-basis:synthetic", priceLabel: "approved_billing_price", ...extra });
const operation = (extra: object = {}) => ({ id: "op-1", state: "drafted", channel: "page", mine: false, draftedByUserId: "u-maker",
  reviewedByUserId: null, reviewEvidenceRef: null, rejectReason: null, reviewedAt: null, createdAt: iso(-1), contentHash: "a".repeat(64),
  intact: true, request: request(), examples: [{ quantity: "1", chargeFen: "13" }, { quantity: "60", chargeFen: "750" }], firstPrice: false, ...extra });
const listOf = (operations: object[], roles = { maker: true, checker: true }) => ({ roles, operations, products: [
  { productCode: "synthetic.call", billingEventRef: "event:synthetic-call", meterUnit: "minute", supported: true, nextVersion: 3,
    latest: { version: 2, unitPriceFenNumerator: "9", unitPriceDenominator: "1", effectiveFrom: iso(1), effectiveUntil: iso(20) },
    current: { version: 1, unitPriceFenNumerator: "9", unitPriceDenominator: "1", effectiveFrom: iso(-5), effectiveUntil: iso(20) } },
  { productCode: "synthetic.doc", billingEventRef: "event:doc", meterUnit: "document", supported: false, nextVersion: 2,
    latest: { version: 1, unitPriceFenNumerator: "9", unitPriceDenominator: "1", effectiveFrom: iso(1), effectiveUntil: null }, current: null }] });
const html = async (page: Promise<ReactElement>) => renderToStaticMarkup(await page);
const detail = () => html(DetailPage({ params: Promise.resolve({ id: "op-1" }) }));
afterEach(() => Object.assign(state, { viewer: { authSessionId: "as-1", userId: "u-checker", workspaceId: "ws-r", reserved: true },
  english: false, checker: true, list: null, read: null, error: null }));

describe("approved-price pages", () => {
  it("are not found while the gate is closed or outside the reserved workspace", async () => {
    state.viewer = null;
    await expect(ListPage()).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(NewPage()).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(DetailPage({ params: Promise.resolve({ id: "op-1" }) })).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("take their title from the guarded metadata, which leaves it out for anyone who does not get the page", async () => {
    expect([await listMetadata(), await detailMetadata(), await newMetadata()]).toEqual([{ guarded: "正式价提交与审批" },
      { guarded: "正式价提交与审批" }, { guarded: "提交新的正式价" }]);
  });

  it("shows no access to a reserved member without a grant, and an error state on any other failure", async () => {
    state.error = new PlatformOperationRefusal("platform_operation_forbidden");
    for (const page of [ListPage(), NewPage(), DetailPage({ params: Promise.resolve({ id: "op-1" }) })]) {
      expect(await html(page)).toContain("你的账号没有提交或审批正式价的权限");
    }
    vi.spyOn(console, "error").mockImplementation(() => {});
    state.error = new Error("boom");
    expect(await html(ListPage())).toContain("页面没有加载出来");
    state.error = new PlatformOperationRefusal("platform_operation_unavailable");
    await expect(DetailPage({ params: Promise.resolve({ id: "op-1" }) })).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("lists pending prices in Beijing time with the latest approval time and the reasons a row can only be rejected", async () => {
    state.list = listOf([operation(), operation({ id: "op-2", mine: true, request: request({ effectiveUntil: null }) }),
      operation({ id: "op-4", intact: false, request: request({ productCode: "synthetic.tampered", unitPriceFenNumerator: "77777" }) }),
      operation({ id: "op-3", state: "applied", reviewedByUserId: "u-checker" })]);
    const page = await html(ListPage());
    expect(page).toContain("12.5 分/分钟");
    expect(page).toContain("最晚批准时间");
    expect(page).toContain(formatBeijing(iso(10))); // the latest approval time is the start, in Beijing time
    expect(page).toContain("没有结束时间，只能驳回");
    expect(page).toContain("内容校验不一致，不能批准");
    expect(page).not.toContain("synthetic.tampered");
    expect(page).not.toContain("77777");
    expect(page).toContain("你提交的");
    expect(page).toContain("已批准（已入库）");
    expect(page).toContain('data-boundary-bar="ok"');
    expect(page).toContain('data-testid="price-new"');
    state.list = listOf([], { maker: false, checker: true });
    const empty = await html(ListPage());
    expect(empty).toContain("现在没有待审批的价格。");
    expect(empty).not.toContain('data-testid="price-new"');
    state.english = true;
    expect(await html(ListPage())).toContain("Nothing is waiting for review.");
  });

  it("offers the form only to a maker, and only products the page can convert", async () => {
    state.list = listOf([operation()], { maker: false, checker: true });
    expect(await html(NewPage())).toContain("你的账号没有提交或审批正式价的权限");
    state.list = listOf([], { maker: true, checker: false });
    const form = await html(NewPage());
    expect(form).toContain("synthetic.call · 当前在用 9 分/分钟");
    expect(form).not.toContain("synthetic.doc");
    expect(form).toContain("系统自动编为第 3 版");
  });
});

describe("approved-price detail page", () => {
  it("shows the stored record, server example charges and both controls to a checker who did not submit it", async () => {
    state.read = operation();
    const page = await detail();
    expect(page).toContain("synthetic.call 第 2 版");
    expect(page).toContain("25/2 分/分钟");
    expect(page).toContain("12.5 分 = 0.125 元");
    expect(page).toContain("750 分（7.50 元）");
    expect(page).toContain("最晚批准时间：北京时间");
    expect(page).toContain(`UTC ${request().effectiveFrom}`);
    expect(page).toContain('data-testid="price-approve"');
    expect(page).toContain('data-testid="price-reject"');
    for (const line of ["批准后不能撤销。", "不等于已经开始按这个价格扣费", "最晚须在生效时间之前批准。"]) expect(page).toContain(line);
  });

  it("hides the controls from the submitter and from a viewer without review rights", async () => {
    state.read = operation({ mine: true, draftedByUserId: "u-checker" });
    let page = await detail();
    expect(page).toContain("这是你提交的价格，你不能批准或驳回");
    expect(page).not.toContain('data-testid="price-decision-panel"');
    state.read = operation(); state.checker = false;
    page = await detail();
    expect(page).toContain("你的账号没有审批权限，只能查看");
    expect(page).not.toContain('data-testid="price-decision-panel"');
  });

  it("allows only rejection with no end time or a start already passed, and nothing on a record that fails its check", async () => {
    state.read = operation({ request: request({ effectiveUntil: null }) });
    let page = await detail();
    expect(page).toContain("这条价格没有结束时间，本页只能驳回。");
    expect(page).toContain('data-testid="price-reject"');
    expect(page).not.toContain('data-testid="price-approve"');
    state.read = operation({ request: request({ effectiveFrom: iso(-1) }) });
    page = await detail();
    expect(page).toContain("已过生效时间，不能批准，请驳回后重新提交。");
    expect(page).not.toContain('data-testid="price-approve"');
    state.read = operation({ intact: false, request: null, examples: [] });
    page = await detail();
    expect(page).toContain("页面内容和系统记录对不上");
    expect(page).not.toContain('data-testid="price-decision-panel"');
    // A record that parses but fails its digest shows none of its price content.
    state.read = operation({ intact: false, examples: [] });
    page = await detail();
    expect(page).toContain("页面内容和系统记录对不上");
    for (const hidden of ["25/2", "12.5", "pricing-basis:synthetic", "synthetic.call 第 2 版", "最晚批准时间"]) expect(page).not.toContain(hidden);
    expect(page).not.toContain('data-testid="price-decision-panel"');
  });

  it("points out a product's first price while it is pending, and refuses to offer approval beyond three years", async () => {
    state.read = operation();
    expect(await detail()).not.toContain('data-testid="price-first"');
    state.read = operation({ firstPrice: true });
    expect(await detail()).toContain("这是该产品的首个正式价");
    state.read = operation({ firstPrice: true, state: "applied", reviewedByUserId: "u-checker" });
    expect(await detail()).not.toContain('data-testid="price-first"');
    state.read = operation({ request: request({ effectiveUntil: iso(10 + 3 * 366) }) });
    expect(await detail()).toContain('data-testid="price-approve"');
    state.read = operation({ request: request({ effectiveUntil: iso(11 + 3 * 366) }) });
    const page = await detail();
    expect(page).toContain("有效期超过 3 年，不能批准");
    expect(page).not.toContain('data-testid="price-approve"');
    expect(page).toMatch(/<option value="wrong_dates" selected/);
    state.list = listOf([operation({ request: request({ effectiveUntil: iso(11 + 3 * 366) }) })]);
    expect(await html(ListPage())).toContain("有效期超过 3 年，只能驳回");
  });

  it("says when someone else decided it, with the reject reason", async () => {
    state.read = operation({ state: "rejected", reviewedByUserId: "u-checker2", rejectReason: "wrong_dates", reviewedAt: iso(-1) });
    const page = await detail();
    expect(page).toContain("这条记录已由其他同事处理。");
    expect(page).toContain("有效期不对");
    expect(page).toContain("已驳回");
    expect(page).not.toContain('data-testid="price-decision-panel"');
  });
});
