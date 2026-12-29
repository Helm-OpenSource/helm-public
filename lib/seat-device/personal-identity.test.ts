import { expect, it, vi } from "vitest";
import { personalSeatIdentity, registerPersonalSeatResolver } from "./personal-identity";

it("does not fall back to organization identity for an absent or inactive personal seat", async () => {
  const scope = { workspaceId: "w", userId: "u", membershipId: "m", audiencePin: null };
  const claim = (actor = "u", role = "OWNER") => personalSeatIdentity(scope, actor, role, "Test");
  expect(await claim()).toBe("workspace_not_enabled");
  const resolve = vi.fn(async () => ({ active: false, seatRef: "s" }));
  registerPersonalSeatResolver(resolve);
  expect(await claim("other")).toBeNull();
  expect(await claim("u", "ADMIN")).toBeNull();
  expect(resolve).not.toHaveBeenCalled();
  expect(await claim()).toBe("workspace_not_enabled");
  resolve.mockResolvedValue({ active: true, seatRef: "s" });
  expect(await claim()).toEqual({ subjectId: "user:u", displayName: "Test", kind: "consumer",
    workspace: null, roles: ["collector_seat"], seat: { active: true, seatRef: "s" } });
  expect(() => registerPersonalSeatResolver(async () => null)).toThrow();
});
