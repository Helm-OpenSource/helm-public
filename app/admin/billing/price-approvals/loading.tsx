// Shown while any approved-price page loads; neutral bilingual text because the locale is not read yet.
export default function Loading() {
  return <p role="status" className="mx-auto max-w-[1180px] px-6 py-10 text-sm text-[color:var(--muted-foreground)] lg:px-10">
    正在加载… / Loading…</p>;
}
