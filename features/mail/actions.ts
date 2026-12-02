"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { isMemberMailEnabledForUser } from "@/lib/feature-flags";
import {
  connectPersonalMailbox,
  reconfirmMailConsent,
  requestMailboxDisconnect,
  type MailConnectErrorCode,
} from "@/lib/mail/connect";
import { MAIL_CONSENT_VERSION } from "@/lib/mail/consent";

// Every action acts for the signed-in member only: no input carries a user id, and the viewer comes from the session.
const SETTINGS_PATH = "/settings/mailbox";

const connectInput = z.object({ address: z.string(), appPassword: z.string(), consentVersion: z.string() });
const disconnectInput = z.object({ mailboxId: z.string().min(1) });

const CONNECT_ERRORS: Record<MailConnectErrorCode | "consent_outdated" | "not_active" | "invalid_input", { zh: string; en: string }> = {
  feature_disabled: { zh: "你的账号还没有开通邮箱接入。", en: "Mailbox connection is not available for your account yet." },
  address_invalid: { zh: "请输入有效的邮箱地址。", en: "Enter a valid email address." },
  domain_not_allowed: { zh: "只能接入公司邮箱，这个地址的域名不在允许范围内。", en: "Only company mailboxes can be connected; this address's domain is not allowed." },
  password_shape_invalid: {
    zh: "专用密码不能为空，中间也不能有空格或换行。请从企业邮箱网页端重新复制专用密码，不要填登录密码。",
    en: "The app password must not be empty or contain spaces or line breaks. Copy it again from the mail web console; do not use your login password.",
  },
  already_connected: { zh: "你已经接入了一个邮箱。要换邮箱，请先断开现在这个。", en: "You already have a mailbox connected. Disconnect it before connecting another." },
  address_unavailable: { zh: "这个邮箱地址已被他人接入。", en: "This address is already connected by someone else." },
  disconnect_in_progress: { zh: "上一次断开还在处理，完成后才能重新接入。", en: "Your previous disconnect is still being processed. Try again once it finishes." },
  reconnect_pending: { zh: "上一次重新接入还在处理，请稍后再试。", en: "Your previous reconnect is still being processed. Try again later." },
  vault_unavailable: { zh: "暂时无法保存专用密码，请稍后再试。", en: "The app password cannot be stored right now. Try again later." },
  config_invalid: { zh: "邮箱接入的部署配置有误，请联系管理员。", en: "The mailbox deployment settings are invalid. Contact your administrator." },
  consent_outdated: { zh: "同意文本已更新，请刷新页面后重新阅读并确认。", en: "The consent text has changed. Reload the page, read it and confirm again." },
  not_active: { zh: "只有在职成员可以接入邮箱。", en: "Only active members can connect a mailbox." },
  invalid_input: { zh: "提交的内容不完整，请刷新页面后重试。", en: "The request was incomplete. Reload the page and try again." },
};

function connectError(code: keyof typeof CONNECT_ERRORS, english: boolean) {
  return { ok: false, error: english ? CONNECT_ERRORS[code].en : CONNECT_ERRORS[code].zh };
}

export async function connectMyMailboxAction(input: { address: string; appPassword: string; consentVersion: string }): Promise<{ ok: boolean; error?: string }> {
  const session = await getCurrentWorkspaceSession();
  const english = session.workspace.defaultLocale === "en-US";
  const parsed = connectInput.safeParse(input);
  if (!parsed.success) return connectError("invalid_input", english);
  if (session.membership.status !== "ACTIVE") return connectError("not_active", english);
  // The page showed one version of the consent text; a member who agreed to an older one must read the new one.
  if (parsed.data.consentVersion !== MAIL_CONSENT_VERSION) return connectError("consent_outdated", english);

  const result = await connectPersonalMailbox(db, {
    viewer: { workspaceId: session.workspace.id, userId: session.user.id },
    actorName: session.user.name,
    address: parsed.data.address,
    appPassword: parsed.data.appPassword,
    consentVersion: parsed.data.consentVersion,
  });
  revalidatePath(SETTINGS_PATH);
  return result.ok ? { ok: true } : connectError(result.code, english);
}

/** Not gated by the feature switch (R-H3): a member can always disconnect their own mailbox. */
export async function disconnectMyMailboxAction(input: { mailboxId: string }): Promise<{ ok: boolean; error?: string }> {
  const session = await getCurrentWorkspaceSession();
  const english = session.workspace.defaultLocale === "en-US";
  const parsed = disconnectInput.safeParse(input);
  if (!parsed.success) return connectError("invalid_input", english);

  const result = await requestMailboxDisconnect(db, {
    viewer: { workspaceId: session.workspace.id, userId: session.user.id },
    actorName: session.user.name,
    mailboxId: parsed.data.mailboxId,
  });
  revalidatePath(SETTINGS_PATH);
  if (result.ok) return { ok: true };
  return { ok: false, error: english ? "Mailbox not found." : "没有找到这个邮箱。" };
}

export async function reconfirmMyMailConsentAction(): Promise<{ ok: boolean }> {
  const session = await getCurrentWorkspaceSession();
  if (!isMemberMailEnabledForUser(session.user.id)) return { ok: false };
  const result = await reconfirmMailConsent(db, {
    viewer: { workspaceId: session.workspace.id, userId: session.user.id },
    actorName: session.user.name,
    consentVersion: MAIL_CONSENT_VERSION,
  });
  revalidatePath(SETTINGS_PATH);
  return result;
}
