import Link from "next/link";
import type { ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { BoundaryBar } from "@/components/shared/boundary-bar";
import { PublicLocaleSwitcher } from "@/components/shared/public-locale-switcher";
import { ThemeToggle } from "@/components/shared/theme-toggle";
import { Button } from "@/components/ui/button";
import { formatBeijing } from "@/lib/billing/platform/price-page-format";
import { PRICE_BOUNDARY, priceCopy } from "./copy";
import { perMinuteFen } from "./format";

/** Server-rendered pieces shared by the three approved-price pages (list, submit, detail). */
export const PRICE_LIST_PATH = "/admin/billing/price-approvals";
const TONE: Record<string, string> = {
  drafted: "border border-[color:var(--accent)] bg-[color:var(--accent-soft)] text-[color:var(--accent)]",
  applied: "border border-[color:var(--border)] bg-[color:var(--status-success-bg)] text-[color:var(--status-success-text)]",
  rejected: "border border-[color:var(--border)] bg-[color:var(--status-danger-bg)] text-[color:var(--status-danger-text)]",
};
const NOTICE_TONE = {
  info: "border-[color:var(--border)] bg-[color:var(--surface-subtle)]",
  warning: "border-[color:var(--status-warning-border)] bg-[color:var(--status-warning-bg)] text-[color:var(--status-warning-text)]",
  danger: "border-[color:var(--status-danger-border)] bg-[color:var(--status-danger-bg)] text-[color:var(--status-danger-text)]",
};

export function PriceShell({ english, title, subtitle, back, actions, children }: { english: boolean; title: string; subtitle?: string;
  back?: boolean; actions?: ReactNode; children: ReactNode }) {
  const copy = priceCopy(english);
  return <div className="min-h-screen bg-[color:var(--background)] text-[color:var(--foreground)]">
    <header className="mx-auto flex w-full max-w-[1180px] flex-wrap items-center justify-between gap-3 px-6 py-5 lg:px-10">
      <p className="text-xs font-medium text-[color:var(--muted-foreground)]">{copy.eyebrow}</p>
      <div className="flex flex-wrap items-center gap-2">
        <PublicLocaleSwitcher locale={english ? "en-US" : "zh-CN"} variant="compact" />
        <ThemeToggle locale={english ? "en-US" : "zh-CN"} />
        {back && <Button asChild variant="ghost"><Link href={PRICE_LIST_PATH} data-testid="price-back">
          <ArrowLeft className="mr-2 h-4 w-4" />{copy.back}</Link></Button>}
      </div>
    </header>
    <main className="mx-auto w-full max-w-[1180px] space-y-6 px-6 pb-20 lg:px-10">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
          {subtitle && <p className="max-w-3xl text-sm text-[color:var(--muted-foreground)]">{subtitle}</p>}
        </div>
        {actions}
      </div>
      {children}
      <BoundaryBar copy={PRICE_BOUNDARY} english={english} />
    </main>
  </div>;
}

export function PriceStatePill({ english, state }: { english: boolean; state: string }) {
  const label = priceCopy(english).status[state as keyof ReturnType<typeof priceCopy>["status"]] ?? state;
  return <span className={`inline-flex items-center rounded-full px-2.5 py-1 text-[11px] font-semibold ${TONE[state] ?? ""}`}
    data-price-state={state}>{label}</span>;
}

export function PriceNotice({ tone = "info", children, testId }: { tone?: keyof typeof NOTICE_TONE; children: ReactNode; testId?: string }) {
  return <div role={tone === "info" ? "note" : "alert"} data-testid={testId}
    className={`rounded-lg border px-4 py-3 text-sm ${NOTICE_TONE[tone]}`}>{children}</div>;
}

type StoredPrice = { unitPriceFenNumerator: string; unitPriceDenominator: string; meterUnit: string };
/** Fen per minute when exact, otherwise the stored fraction per meter unit. */
export function priceText(price: StoredPrice, english: boolean) {
  const copy = priceCopy(english);
  const perMinute = perMinuteFen(price.unitPriceFenNumerator, price.unitPriceDenominator, price.meterUnit);
  if (perMinute?.fen) return english ? `${perMinute.fen} fen/min` : `${perMinute.fen} 分/分钟`;
  const unit = copy.units[price.meterUnit as keyof typeof copy.units] ?? price.meterUnit;
  return `${price.unitPriceFenNumerator}/${price.unitPriceDenominator} ${english ? "fen per " : "分/"}${unit}`;
}

/** `YYYY-MM-DD HH:mm – YYYY-MM-DD HH:mm` in Beijing time; an open end is spelled out. */
export function windowText(from: string, until: string | null, english: boolean) {
  return `${formatBeijing(from)} – ${until ? formatBeijing(until) : priceCopy(english).detail.none}`;
}
