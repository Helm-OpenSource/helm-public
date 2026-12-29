import type { CapabilityDisplay } from "@/lib/member-mcp/capability-catalog";

export type CapabilityDisplays = Readonly<Record<string, CapabilityDisplay>>;

/** Name first, ID after it in small type, description below. A missing name is stated, never replaced by the bare ID: it may be unregistered or withheld from this viewer. */
export function CapabilityName({ id, labels }: { id: string; labels: CapabilityDisplays }) {
  const display = Object.hasOwn(labels, id) ? labels[id] : undefined;
  return <span className="block min-w-0 [overflow-wrap:anywhere]">
    <span>{display?.label ?? "名称未提供"}</span>{" "}
    <code className="text-xs text-muted-foreground">{id}</code>
    {display?.description && <small className="block text-xs text-muted-foreground">{display.description}</small>}
  </span>;
}

// Spans only: some callers place the list inside a form label.
export function CapabilityNames({ ids, labels }: { ids: readonly string[]; labels: CapabilityDisplays }) {
  return <span className="block space-y-1">{ids.map((id) => <CapabilityName key={id} id={id} labels={labels} />)}</span>;
}
