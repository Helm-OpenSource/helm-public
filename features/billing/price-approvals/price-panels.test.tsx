// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
import { PriceDecisionPanel } from "./price-decision-panel";
import { PriceSubmitPanel, type PriceSubmitProduct } from "./price-submit-panel";

let root: Root | null = null, container: HTMLElement | null = null;
async function render(element: React.ReactElement) {
  container = document.createElement("div"); document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(element));
  return container;
}
afterEach(async () => {
  await act(async () => root?.unmount()); container?.remove(); root = null;
  vi.unstubAllGlobals(); vi.restoreAllMocks(); router.push.mockReset(); router.refresh.mockReset();
});
const json = (body: object, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const settle = () => act(async () => new Promise(resolve => setTimeout(resolve, 0)));
const click = async (element: Element | null) => { await act(async () => { (element as HTMLElement).click(); }); await settle(); };
const button = (view: HTMLElement, text: string) => [...view.querySelectorAll("button")].find(b => b.textContent?.includes(text)) ?? null;
/** Sets a controlled input or select the way a person does (React listens to the native input event). */
async function type(element: Element | null, value: string) {
  const target = element as HTMLInputElement;
  const proto = target instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(target, value);
  await act(async () => { target.dispatchEvent(new Event(target instanceof HTMLSelectElement ? "change" : "input", { bubbles: true })); });
}

const NOW = Date.parse("2030-03-10T04:00:00.000Z"); // 12:00 Beijing time
const PRODUCTS: PriceSubmitProduct[] = [
  { productCode: "synthetic.call", meterUnit: "second", nextVersion: 3, hasPending: false, latestUntil: "2030-04-01T16:00:00.000Z", currentText: "9 分/分钟" },
  { productCode: "synthetic.busy", meterUnit: "minute", nextVersion: 2, hasPending: true, latestUntil: null, currentText: null },
];
async function filledForm() {
  const view = await render(<PriceSubmitPanel english={false} products={PRODUCTS} nowMs={NOW} />);
  await type(view.querySelector("#price-fen"), "12.5");
  await type(view.querySelector("#price-until"), "2030-06-30");
  await type(view.querySelector("#price-basis"), "pricing-basis:synthetic");
  return view;
}
const bodies = (fetchMock: ReturnType<typeof vi.fn>) => (fetchMock.mock.calls as unknown as Array<[string, RequestInit]>)
  .filter(call => call[1]?.method === "POST").map(call => JSON.parse(String(call[1].body)));

describe("price submit panel", () => {
  it("previews what the server records without any amount, and sends only the page fields with one request id", async () => {
    const view = await filledForm();
    const preview = view.querySelector('[data-testid="price-preview"]')!.textContent!;
    expect(preview).toContain("5/24 分/秒"); // 12.5 fen per minute stored per second
    expect(preview).toContain("12.5 分 = 0.125 元");
    expect(preview).toContain("北京时间 2030-04-02 00:00 · UTC 2030-04-01T16:00:00.000Z");
    expect(preview).toContain("北京时间 2030-07-01 00:00 · UTC 2030-06-30T16:00:00.000Z");
    expect(preview).not.toMatch(/示例金额：|[0-9]+ 分（/);
    expect(view.querySelector('option[value="synthetic.busy"]')?.hasAttribute("disabled")).toBe(true);
    let release: (value: Response) => void = () => {};
    const fetchMock = vi.fn(() => new Promise<Response>(resolve => { release = resolve; }));
    vi.stubGlobal("fetch", fetchMock);
    await click(button(view, "提交审批"));
    await click(button(view, "正在提交"));
    expect(fetchMock).toHaveBeenCalledTimes(1); // the second click lands while the first is in flight
    await act(async () => release(json({ operation: { id: "op 1" }, replayed: false }, 201)));
    await settle();
    const [body] = bodies(fetchMock);
    expect(Object.keys(body).sort()).toEqual(["approvalRef", "clientRequestId", "effectiveFromDate", "effectiveUntilDate", "fenPerMinute",
      "productCode", "version"]);
    expect(body).toMatchObject({ productCode: "synthetic.call", version: 3, fenPerMinute: "12.5", effectiveFromDate: null,
      effectiveUntilDate: "2030-06-30", approvalRef: "pricing-basis:synthetic" });
    expect(router.push).toHaveBeenCalledWith("/admin/billing/price-approvals/op%201");
  });

  it("retries a dropped submission with the same request id, and uses a new one once the content changes", async () => {
    const view = await filledForm();
    const fetchMock = vi.fn(async () => { throw new TypeError("network"); });
    vi.stubGlobal("fetch", fetchMock);
    await click(button(view, "提交审批"));
    expect(view.textContent).toContain("网络中断，结果未确认");
    await click(button(view, "提交审批"));
    await type(view.querySelector("#price-fen"), "13");
    await click(button(view, "提交审批"));
    const ids = bodies(fetchMock).map(body => body.clientRequestId);
    expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it("treats a cut-off receipt or a server failure as unconfirmed, and retries with the same request id", async () => {
    const view = await filledForm();
    const answers = [() => new Response('{"operation":{"id":', { status: 201 }), () => json({ error: { code: "price_page_unavailable" } }, 503)];
    const fetchMock = vi.fn(async () => answers[(fetchMock.mock.calls.length - 1) % 2]());
    vi.stubGlobal("fetch", fetchMock);
    for (let i = 0; i < 2; i++) {
      await click(button(view, "提交审批"));
      expect(view.textContent).toContain("结果未确认");
      expect(view.textContent).not.toContain("操作没有完成");
    }
    const ids = bodies(fetchMock).map(body => body.clientRequestId);
    expect(ids[1]).toBe(ids[0]);
    expect(router.push).not.toHaveBeenCalled();
  });

  it("stays usable when no request id can be made", async () => {
    const view = await filledForm();
    const fetchMock = vi.fn(async () => json({ operation: { id: "op-1" } }, 201));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(crypto, "randomUUID").mockImplementationOnce(() => { throw new TypeError("unavailable"); });
    await click(button(view, "提交审批"));
    expect(fetchMock).not.toHaveBeenCalled();
    await click(button(view, "提交审批"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("shows the server's refusal in plain words, a chosen date instead of following, and blocks an invalid form", async () => {
    const view = await filledForm();
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: { code: "price_page_pending_exists" } }, 409)));
    await click(button(view, "提交审批"));
    expect(view.textContent).toContain("已有一条待审批的草稿");
    await click(view.querySelector('input[value="date"]'));
    await type(view.querySelector("#price-from-date"), "2030-03-10");
    expect(button(view, "提交审批")?.hasAttribute("disabled")).toBe(true); // today: tomorrow at the earliest
    await type(view.querySelector("#price-from-date"), "2030-05-01");
    expect(button(view, "提交审批")?.hasAttribute("disabled")).toBe(false);
    await type(view.querySelector("#price-until"), "2033-05-03"); // start 2030-05-01: 1099 days, more than 3 x 366
    expect(view.textContent).toContain("结束日期最多为生效后 3 年");
    expect(button(view, "提交审批")?.hasAttribute("disabled")).toBe(true);
    await type(view.querySelector("#price-until"), "2033-05-02"); // exactly 3 x 366 days
    expect(button(view, "提交审批")?.hasAttribute("disabled")).toBe(false);
    await type(view.querySelector("#price-fen"), "0");
    expect(view.textContent).toContain("单价要大于 0，最多 4 位小数。");
    expect(button(view, "提交审批")?.hasAttribute("disabled")).toBe(true);
  });

  it("spells the English preview with its unit, and keeps the end date's picker at or after a chosen start", async () => {
    const view = await render(<PriceSubmitPanel english products={PRODUCTS} nowMs={NOW} />);
    await type(view.querySelector("#price-fen"), "12.5");
    expect(view.querySelector('[data-testid="price-preview"]')!.textContent).toContain("5/24 fen per second");
    expect(view.querySelector("#price-until")!.getAttribute("min")).toBe("2030-03-11");
    await click(view.querySelector('input[value="date"]'));
    await type(view.querySelector("#price-from-date"), "2030-05-01");
    expect(view.querySelector("#price-until")!.getAttribute("min")).toBe("2030-05-01");
  });

  it("says when no product can take a new price", async () => {
    const view = await render(<PriceSubmitPanel english products={[]} nowMs={NOW} />);
    expect(view.textContent).toContain("Operations enter a product's first price.");
  });
});

describe("price decision panel", () => {
  const HASH = "b".repeat(64);
  it("approves only after the acknowledgement and the password, once, and clears the password", async () => {
    const view = await render(<PriceDecisionPanel english={false} operationId="op-1" contentHash={HASH} rejectOnly={null} />);
    const approve = () => button(view, "批准");
    expect(approve()?.hasAttribute("disabled")).toBe(true);
    await type(view.querySelector("#price-password"), "synthetic-pass");
    expect(approve()?.hasAttribute("disabled")).toBe(true);
    await click(view.querySelector('input[type="checkbox"]'));
    expect(approve()?.hasAttribute("disabled")).toBe(false);
    let release: (value: Response) => void = () => {};
    const fetchMock = vi.fn(() => new Promise<Response>(resolve => { release = resolve; }));
    vi.stubGlobal("fetch", fetchMock);
    await click(approve());
    await click(button(view, "正在批准"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((view.querySelector("#price-password") as HTMLInputElement).value).toBe("");
    await act(async () => release(json({ operation: { id: "op-1", state: "applied" }, replayed: false })));
    await settle();
    expect(fetchMock.mock.calls[0]).toEqual(["/api/billing/v1/platform/price-operations/op-1/decision", expect.objectContaining({ method: "POST" })]);
    expect(bodies(fetchMock)[0]).toEqual({ decision: "approve", contentHash: HASH, password: "synthetic-pass" });
    expect(view.textContent).toContain("已批准，价格版本已入库。");
    expect(view.textContent).not.toContain("synthetic-pass");
    expect(router.refresh).toHaveBeenCalled();
  });

  it("after a wrong password both actions are usable again and nothing reloads", async () => {
    const view = await render(<PriceDecisionPanel english={false} operationId="op-1" contentHash={HASH} rejectOnly={null} />);
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: { code: "password_invalid" } }, 400)));
    await type(view.querySelector("#price-password"), "synthetic-wrong");
    await click(view.querySelector('input[type="checkbox"]'));
    await click(button(view, "批准"));
    expect(view.textContent).toContain("密码不正确");
    expect(button(view, "驳回")?.hasAttribute("disabled")).toBe(false);
    await type(view.querySelector("#price-password"), "synthetic-pass");
    expect(button(view, "批准")?.hasAttribute("disabled")).toBe(false);
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("re-reads the record after a dropped approval: still pending allows a retry, decided reloads", async () => {
    const view = await render(<PriceDecisionPanel english={false} operationId="op-1" contentHash={HASH} rejectOnly={null} />);
    const approveWith = async () => {
      await type(view.querySelector("#price-password"), "synthetic-pass");
      if (!(view.querySelector('input[type="checkbox"]') as HTMLInputElement).checked) await click(view.querySelector('input[type="checkbox"]'));
      await click(button(view, "批准"));
    };
    let decided = false;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") throw new TypeError("network");
      return json({ id: "op-1", state: decided ? "applied" : "drafted" });
    }));
    await approveWith();
    expect(view.textContent).toContain("核对完成：这条价格仍待审批，可以重试。");
    expect(router.refresh).not.toHaveBeenCalled();
    decided = true;
    await approveWith();
    expect(router.refresh).toHaveBeenCalled();
  });

  it("re-reads the record when the server fails after an approval, since the price may already be stored", async () => {
    const view = await render(<PriceDecisionPanel english={false} operationId="op-1" contentHash={HASH} rejectOnly={null} />);
    let answer = () => json({ id: "op-1", state: "applied" });
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => init?.method === "POST"
      ? json({ error: { code: "price_page_unavailable" } }, 503) : answer()));
    await type(view.querySelector("#price-password"), "synthetic-pass");
    await click(view.querySelector('input[type="checkbox"]'));
    await click(button(view, "批准"));
    expect(router.refresh).toHaveBeenCalledTimes(1);
    expect(view.textContent).not.toContain("操作没有完成");
    // The session can end in between: the re-read then answers a bare 404, which says nothing about the approval.
    for (const failed of [() => json({ error: { code: "price_page_unavailable" } }, 503), () => new Response(null, { status: 404 }),
      () => json({ error: { code: "platform_operation_forbidden" } }, 403)]) {
      answer = failed;
      await type(view.querySelector("#price-password"), "synthetic-pass");
      await click(button(view, "批准"));
      expect(view.textContent).toContain("核对没有完成，请刷新页面查看最新状态。");
      expect(view.textContent).not.toContain("操作没有完成");
    }
    expect(router.refresh).toHaveBeenCalledTimes(1);
  });

  it.each([["approve", "批准", "已批准，价格版本已入库。", "applied", "rejected"], ["reject", "驳回", "已驳回。", "rejected", "applied"]])(
    "never reports success for %s without a receipt of this record in its final state", async (decision, label, done, decided, other) => {
      const view = await render(<PriceDecisionPanel english={false} operationId="op-1" contentHash={HASH} rejectOnly={null} />);
      const decideOnce = async () => {
        if (decision === "approve") {
          await type(view.querySelector("#price-password"), "synthetic-pass");
          if (!(view.querySelector('input[type="checkbox"]') as HTMLInputElement).checked) await click(view.querySelector('input[type="checkbox"]'));
        }
        await click(button(view, label));
      };
      const cutOff = () => new Response(`{"operation":{"id":"op-1","state":"${decided}"`, { status: 200 });
      const receipts = [cutOff, () => json({}), () => json({ operation: { id: "op-2", state: decided } }),
        () => json({ operation: { id: "op-1", state: "drafted" } }), () => json({ operation: { id: "op-1", state: other } })];
      // What the re-read answers, what the page then says, and whether it reloads the stored record.
      const reads: Array<[() => Response, string, number]> = [
        [() => json({ id: "op-1", state: "drafted" }), "核对完成：这条价格仍待审批，可以重试。", 0],
        [() => json({ id: "op-1", state: decided }), "结果未确认，正在核对…", 1],
        [() => new Response('{"id":"op-1"', { status: 200 }), "核对没有完成，请刷新页面查看最新状态。", 0],
        [() => json({ id: "op-2", state: decided }), "核对没有完成，请刷新页面查看最新状态。", 0],
        [() => json({ id: "op-1", state: "unknown" }), "核对没有完成，请刷新页面查看最新状态。", 0]];
      for (const receipt of receipts) for (const [read, text, reloads] of reads) {
        router.refresh.mockReset();
        const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => init?.method === "POST" ? receipt() : read());
        vi.stubGlobal("fetch", fetchMock);
        await decideOnce();
        expect(fetchMock).toHaveBeenCalledTimes(2); // the decision, then exactly one re-read
        expect(view.querySelector('[role="status"]')!.textContent).toBe(text);
        expect(view.textContent).not.toContain(done);
        expect(router.refresh).toHaveBeenCalledTimes(reloads);
      }
    });

  it("confirms a rejection on its own receipt", async () => {
    const view = await render(<PriceDecisionPanel english={false} operationId="op-1" contentHash={HASH} rejectOnly={null} />);
    vi.stubGlobal("fetch", vi.fn(async () => json({ operation: { id: "op-1", state: "rejected" }, replayed: true })));
    await click(button(view, "驳回"));
    expect(view.querySelector('[role="status"]')!.textContent).toBe("已驳回。");
    expect(router.refresh).toHaveBeenCalledTimes(1);
  });

  it("reloads an outdated page, which then offers rejection with that reason", async () => {
    const view = await render(<PriceDecisionPanel english={false} operationId="op-1" contentHash={HASH} rejectOnly={null} />);
    for (const code of ["price_effective_time_passed", "price_page_until_required", "price_page_effective_until_too_far", "price_page_content_mismatch"]) {
      router.refresh.mockReset();
      vi.stubGlobal("fetch", vi.fn(async () => json({ error: { code } }, 409)));
      await type(view.querySelector("#price-password"), "synthetic-pass");
      if (!(view.querySelector('input[type="checkbox"]') as HTMLInputElement).checked) await click(view.querySelector('input[type="checkbox"]'));
      await click(button(view, "批准"));
      expect(router.refresh, code).toHaveBeenCalledTimes(1);
    }
    await act(async () => root!.render(<PriceDecisionPanel english={false} operationId="op-1" contentHash={HASH} rejectOnly="effective_time_passed" />));
    expect((view.querySelector("#price-reason") as HTMLSelectElement).value).toBe("effective_time_passed");
  });

  it("rejects with a fixed reason and no password, and offers only rejection when approval is impossible", async () => {
    const view = await render(<PriceDecisionPanel english={false} operationId="op-1" contentHash={HASH} rejectOnly="missing_end_date" />);
    expect(view.querySelector('[data-testid="price-approve"]')).toBeNull();
    expect((view.querySelector("#price-reason") as HTMLSelectElement).value).toBe("missing_end_date");
    const fetchMock = vi.fn(async () => json({ error: { code: "platform_operation_not_pending" } }, 409));
    vi.stubGlobal("fetch", fetchMock);
    await click(button(view, "驳回"));
    expect(bodies(fetchMock)[0]).toEqual({ decision: "reject", contentHash: HASH, reasonCode: "missing_end_date" });
    await type(view.querySelector("#price-reason"), "wrong_price"); // the reviewer's own choice wins over the preselected reason
    await click(button(view, "驳回"));
    expect(bodies(fetchMock)[1]).toMatchObject({ reasonCode: "wrong_price" });
    expect(view.textContent).toContain("这条记录已由其他同事处理");
    expect(router.refresh).toHaveBeenCalled();
  });
});
