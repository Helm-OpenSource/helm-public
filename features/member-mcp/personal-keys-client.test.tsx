// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { PersonalKeysClient } from "./personal-keys-client";

const listing = {
  maxActive: 2,
  sources: [{ id: "source-fixture", clientType: "codex", deviceLabel: "Fixture server", scopes: ["identity.read"] }],
  keys: [{
    id: "key-fixture", label: "Fixture key", prefix: "hpk_AbCdEfGh", clientType: "codex", scopes: ["identity.read"], state: "active",
    issuedAt: "2026-12-16T08:00:00.000Z", expiresAt: "2027-01-15T08:00:00.000Z", lastUsedAt: null, revokedAt: null, hostBound: false,
  }],
};

afterEach(() => { vi.unstubAllGlobals(); document.body.innerHTML = ""; });

it("lists prefixes only and revokes only after an explicit confirmation", async () => {
  const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    return new Response(JSON.stringify(body.action === "list" ? listing : { key: { ...listing.keys[0], state: "revoked" } }), { status: 200 });
  });
  vi.stubGlobal("fetch", fetch);
  const container = document.createElement("div");
  document.body.append(container);
  await act(async () => { createRoot(container).render(<PersonalKeysClient />); });
  expect(container.textContent).toContain("hpk_AbCdEfGh…");
  const revoke = [...container.querySelectorAll("button")].find((button) => button.textContent === "吊销")!;
  await act(async () => { revoke.click(); });
  expect(fetch.mock.calls.filter(([, init]) => JSON.parse(String(init?.body)).action === "revoke")).toHaveLength(0);
  const confirm = [...document.querySelectorAll("button")].find((button) => button.textContent === "确认吊销")!;
  await act(async () => { confirm.click(); });
  const revokeCalls = fetch.mock.calls.filter(([, init]) => JSON.parse(String(init?.body)).action === "revoke");
  expect(revokeCalls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([{ action: "revoke", keyId: "key-fixture" }]);
});
