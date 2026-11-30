import { expect, it, vi } from "vitest";
import { loadCustomerIntakeEntries } from "./customer-intake";

it("shows only authorized entries with valid counts and local routes", async () => {
  const viewer = { workspaceId: "workspace", userId: "owner", english: false };
  const entry = { label: "Website calls", href: "/integrations/inbound-calls", pendingCount: 0 };
  const authorized = vi.fn(async () => entry);
  await expect(loadCustomerIntakeEntries([
    authorized,
    async () => null,
    async () => ({ ...entry, href: "//untrusted.invalid" }),
    async () => ({ ...entry, href: "/other", pendingCount: -1 }),
    async () => ({ ...entry, pendingCount: 9 }),
    async () => { throw new Error("unavailable"); },
  ], viewer)).resolves.toEqual([entry]);
  expect(authorized).toHaveBeenCalledWith(viewer);
});

it("keeps a healthy source visible when another source stops responding", async () => {
  vi.useFakeTimers();
  try {
    const viewer = { workspaceId: "workspace", userId: "owner", english: true };
    const entry = { label: "Website calls", href: "/integrations/inbound-calls", pendingCount: 3 };
    const entries = loadCustomerIntakeEntries([() => new Promise(() => {}), async () => entry], viewer);
    await vi.runAllTimersAsync();
    await expect(entries).resolves.toEqual([entry]);
  } finally {
    vi.useRealTimers();
  }
});
