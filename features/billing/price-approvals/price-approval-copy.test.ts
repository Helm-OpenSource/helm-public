import { describe, expect, it } from "vitest";
import { PRICE_PAGE_STATUS } from "@/lib/billing/platform/price-page-http";
import { PRICE_REJECT_REASONS } from "@/lib/billing/platform/price-page-format";
import { PRICE_COPY, priceErrorText } from "./copy";
import { beijingDayAfter, beijingText, fractionDecimal, perMinuteFen, yuanTextOfFen } from "./format";

describe("approved-price page copy", () => {
  it("has the same keys in both languages and no empty text", () => {
    const flat = (value: unknown, prefix = ""): string[] => typeof value === "object" && value !== null
      ? Object.entries(value).flatMap(([key, inner]) => flat(inner, `${prefix}${key}.`)) : [prefix];
    expect(flat(PRICE_COPY.en).sort()).toEqual(flat(PRICE_COPY.zh).sort());
    for (const copy of [PRICE_COPY.zh, PRICE_COPY.en]) {
      expect(JSON.stringify(copy)).not.toMatch(/"\s*"/);
    }
  });

  it("explains every answer code in both languages, with a fallback for anything else", () => {
    for (const code of Object.keys(PRICE_PAGE_STATUS)) {
      for (const english of [false, true]) {
        const text = priceErrorText(code, english);
        expect(text, code).not.toBe(priceErrorText("not_a_code", english));
        expect(text, code).not.toContain("_");
      }
    }
    expect(priceErrorText(undefined, false)).toBe("操作没有完成，请稍后再试。");
    expect(priceErrorText("price_page_unavailable", false)).toBe("操作没有完成，请稍后再试。");
    expect(priceErrorText({ code: "rate_limited" }, true)).toBe(priceErrorText("rate_limited", true));
    expect(priceErrorText("price_page_effective_until_too_far", false)).toContain("批准后不能缩短");
    expect(priceErrorText("price_page_pending_exists", false)).toContain("命令行");
  });

  it("names every fixed reject reason and states the approval boundaries", () => {
    for (const reason of PRICE_REJECT_REASONS) {
      expect(PRICE_COPY.zh.reasons[reason]).toBeTruthy();
      expect(PRICE_COPY.en.reasons[reason]).toBeTruthy();
    }
    expect(PRICE_COPY.zh.approve.warnings.join("")).toContain("不能撤销");
    expect(PRICE_COPY.zh.approve.warnings.join("")).toContain("不等于已经开始");
    expect(PRICE_COPY.zh.approve.warnings.join("")).toContain("生效时间之前");
  });
});

describe("approved-price page display helpers", () => {
  it("writes an exact decimal or nothing", () => {
    expect(fractionDecimal(BigInt(25), BigInt(2))).toBe("12.5");
    expect(fractionDecimal(BigInt(9), BigInt(1))).toBe("9");
    expect(fractionDecimal(BigInt(1), BigInt(1_000_000))).toBe("0.000001");
    expect(fractionDecimal(BigInt(1), BigInt(3))).toBeNull();
    expect(fractionDecimal(BigInt(1), BigInt(0))).toBeNull();
  });

  it("converts a stored unit price back to fen and yuan per minute", () => {
    expect(perMinuteFen("25", "2", "minute")).toEqual({ fen: "12.5", yuan: "0.125" });
    expect(perMinuteFen("5", "24", "second")).toEqual({ fen: "12.5", yuan: "0.125" });
    expect(perMinuteFen("1", "7", "minute")).toEqual({ fen: null, yuan: null });
    expect(perMinuteFen("1", "1", "document")).toBeNull();
  });

  it("formats only a valid instant", () => {
    expect(beijingText("2030-01-01T16:00:00.000Z")).toBe("2030-01-02 00:00");
    for (const bad of ["", "not a time", null]) expect(beijingText(bad)).toBeNull();
  });

  it("shows whole fen as yuan and counts Beijing days", () => {
    expect(yuanTextOfFen("45000")).toBe("450.00");
    expect(yuanTextOfFen("13")).toBe("0.13");
    expect(yuanTextOfFen("x")).toBeNull();
    // 2030-01-01T16:30Z is already 2030-01-02 in Beijing.
    expect(beijingDayAfter(Date.parse("2030-01-01T16:30:00.000Z"), 0)).toBe("2030-01-02");
    expect(beijingDayAfter(Date.parse("2030-01-01T15:59:00.000Z"), 1)).toBe("2030-01-02");
  });
});
