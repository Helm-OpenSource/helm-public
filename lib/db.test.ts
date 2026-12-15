import { afterEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ options: {} as { log?: unknown }, emit: (_event: { message: string }) => {} }));
vi.mock(".prisma/client", () => ({
  PrismaClient: class {
    constructor(options: typeof state.options) { state.options = options; }
    $on(level: string, emit: typeof state.emit) {
      expect(level).toBe("error");
      state.emit = emit;
    }
  },
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("replaces production Prisma stdout errors with bounded categories", async () => {
  vi.stubEnv("NODE_ENV", "production");
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  await import("./db");
  expect(state.options.log).toEqual([{ emit: "event", level: "error" }]);
  for (const [message, category] of [
    ["Inconsistent column data", "column_data"],
    ["Server has closed the connection", "connection_closed"],
    ["Timed out fetching a new connection", "pool_wait"],
    ["Transaction API error", "transaction"],
    ["Unique constraint failed", "unique_constraint"],
    ["unexpected", "other"],
  ]) {
    state.emit({ message: message + " synthetic private value" });
    expect(log).toHaveBeenLastCalledWith(JSON.stringify({ event: "database_client_error", category }));
  }
});
