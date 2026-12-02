import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

// While member mail is on, the old workspace-visible mail connector must not be connectable: its mail would bypass
// the per-member access path (design §5.6). Only the session, the connector store and side effects are stubbed.
const mocks = vi.hoisted(() => ({
  configureAliyunMailConnector: vi.fn(),
  ensureWorkspaceProcessingAllowed: vi.fn(),
  writeAuditLog: vi.fn(),
  revalidatePath: vi.fn(),
  session: {
    user: { id: "user-1", name: "Owner" },
    workspace: { id: "workspace-1", defaultLocale: "zh-CN" },
    membership: { role: "OWNER" },
  },
}));

vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("@/lib/auth/session", () => ({ getCurrentWorkspaceSession: async () => mocks.session }));
vi.mock("@/lib/audit", () => ({ writeAuditLog: mocks.writeAuditLog }));
vi.mock("@/lib/billing/foundation", () => ({
  ensureWorkspaceProcessingAllowed: mocks.ensureWorkspaceProcessingAllowed,
  recordUsageLedgerEntry: vi.fn(),
}));
vi.mock("@/lib/connectors/google", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/connectors/google")>()),
  configureAliyunMailConnector: mocks.configureAliyunMailConnector,
}));

import { connectAliyunFounderDefaultAction, connectAliyunMailConnectorAction } from "@/features/connectors/actions";
import { getLegacyMailConnectRefusedMessage } from "@/features/connectors/action-copy";

const ENV_KEYS = ["HELM_MEMBER_MAIL_ENABLED", "ALIYUN_MAIL_FOUNDER_EMAIL", "ALIYUN_MAIL_FOUNDER_PASSWORD"] as const;

describe("legacy mail connector gate", () => {
  const previous: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) previous[key] = process.env[key];
    delete process.env.HELM_MEMBER_MAIL_ENABLED;
    process.env.ALIYUN_MAIL_FOUNDER_EMAIL = "founder@example.com";
    process.env.ALIYUN_MAIL_FOUNDER_PASSWORD = "founder-pass";
    mocks.session.workspace.defaultLocale = "zh-CN";
    mocks.configureAliyunMailConnector.mockReset().mockResolvedValue({ id: "connector-1", provider: "ALIYUN_MAIL" });
    mocks.ensureWorkspaceProcessingAllowed.mockReset().mockResolvedValue(undefined);
    mocks.writeAuditLog.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });

  it("the legacy mail connect action is refused while member mail is enabled", async () => {
    process.env.HELM_MEMBER_MAIL_ENABLED = "true";
    await expect(connectAliyunMailConnectorAction({ email: "someone@example.com", password: "client-pass" })).resolves.toEqual({
      ok: false,
      error: getLegacyMailConnectRefusedMessage(false),
    });
    mocks.session.workspace.defaultLocale = "en-US";
    await expect(connectAliyunMailConnectorAction({ email: "someone@example.com", password: "client-pass" })).resolves.toEqual({
      ok: false,
      error: getLegacyMailConnectRefusedMessage(true),
    });
    expect(mocks.configureAliyunMailConnector).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("the founder-default action is refused the same way", async () => {
    process.env.HELM_MEMBER_MAIL_ENABLED = "true";
    await expect(connectAliyunFounderDefaultAction()).resolves.toEqual({ ok: false, error: getLegacyMailConnectRefusedMessage(false) });
    expect(mocks.configureAliyunMailConnector).not.toHaveBeenCalled();
  });

  it("with the flag unset the legacy action behaves as before", async () => {
    await expect(connectAliyunMailConnectorAction({ email: " someone@example.com ", password: " client-pass " })).resolves.toEqual({
      ok: true,
      message: "阿里邮箱账号已连接",
    });
    expect(mocks.configureAliyunMailConnector).toHaveBeenCalledWith({
      workspaceId: "workspace-1",
      userId: "user-1",
      email: "someone@example.com",
      password: "client-pass",
      manualSendEnabled: false,
    });
    await expect(connectAliyunFounderDefaultAction()).resolves.toMatchObject({ ok: true });
    expect(mocks.configureAliyunMailConnector).toHaveBeenCalledTimes(2);
  });

  it("the refusal is localized", () => {
    expect(getLegacyMailConnectRefusedMessage(false)).toContain("我的邮箱");
    expect(getLegacyMailConnectRefusedMessage(true)).toContain("My mailbox");
  });
});
