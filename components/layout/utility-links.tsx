"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { isNavLinkActive } from "@/components/layout/nav-link-active";
import { cn } from "@/lib/utils";

type UtilityItem = {
  href: string;
  label: string;
  icon?: React.ReactNode;
  trailing?: React.ReactNode;
};

export function UtilityLinks({
  items,
  onNavigate,
}: {
  items: readonly UtilityItem[];
  onNavigate?: () => void;
}) {
  const pathname = usePathname();
  const currentQuery = useSearchParams()?.toString();
  // A more specific destination takes precedence over its parent route.
  let selected: UtilityItem | undefined;
  for (const item of items) {
    if (isNavLinkActive(pathname, item.href, { currentQuery }) &&
        (!selected || item.href.length > selected.href.length)) {
      selected = item;
    }
  }

  return items.map((item) => (
    <Link
      key={item.href}
      href={item.href}
      aria-current={selected === item ? "page" : undefined}
      onClick={onNavigate}
      className={cn(
        "flex items-center gap-3 rounded-[20px] px-3 py-2.5 text-sm font-medium transition",
        selected === item
          ? "theme-primary-action"
          : "text-[color:var(--foreground)] hover:bg-[color:var(--surface-subtle)]",
      )}
    >
      {item.icon}
      <span>{item.label}</span>
      {item.trailing && <span className="ml-auto">{item.trailing}</span>}
    </Link>
  ));
}
