export type CustomerIntakeEntry = Readonly<{
  label: string;
  href: string;
  pendingCount: number;
}>;

export type CustomerIntakeSource = (viewer: Readonly<{
  workspaceId: string;
  userId: string;
  english: boolean;
}>) => Promise<CustomerIntakeEntry | null>;

const CUSTOMER_INTAKE_TIMEOUT_MS = 750;

async function readIntakeSource(source: CustomerIntakeSource, viewer: Parameters<CustomerIntakeSource>[0]) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), CUSTOMER_INTAKE_TIMEOUT_MS); });
  try {
    return await Promise.race([source(viewer), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Only already-authorized, counted intake routes may be displayed on customer advancement. */
export async function loadCustomerIntakeEntries(
  sources: readonly CustomerIntakeSource[],
  viewer: Parameters<CustomerIntakeSource>[0],
) {
  const settled = await Promise.allSettled(sources.map(source => readIntakeSource(source, viewer)));
  const visible = new Map<string, CustomerIntakeEntry>();
  for (const result of settled) {
    const entry = result.status === "fulfilled" ? result.value : null;
    if (!entry || typeof entry.label !== "string" || !entry.label.trim() || entry.label.length > 100 ||
        typeof entry.href !== "string" || !/^\/[A-Za-z0-9][A-Za-z0-9/_-]{0,179}$/.test(entry.href) ||
        !Number.isSafeInteger(entry.pendingCount) || entry.pendingCount < 0 || visible.has(entry.href)) continue;
    visible.set(entry.href, entry);
  }
  return [...visible.values()];
}
