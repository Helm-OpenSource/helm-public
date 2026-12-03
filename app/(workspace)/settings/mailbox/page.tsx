import { notFound } from "next/navigation";

import { MailboxSettingsClient, type MailboxSettingsProps } from "@/features/mail/mailbox-settings-client";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { isMemberMailEnabledForUser } from "@/lib/feature-flags";
import { MailConfigError, readMailConfig } from "@/lib/mail/config";
import { getMyMailboxConnection } from "@/lib/mail/connect";
import { buildMailConsentText } from "@/lib/mail/consent";

export const dynamic = "force-dynamic";
export const metadata = { title: "我的邮箱", robots: { index: false, follow: false }, referrer: "no-referrer" };

// The member's own mailbox: connect with consent, reconnect, confirm a changed consent text, disconnect. With the
// switch off (or the member outside the rollout list) a member who still has a mailbox sees only its state and the
// disconnect button, because turning the switch off must not take away a member's way out; everyone else gets a 404.
export default async function MailboxSettingsPage() {
  const session = await getCurrentWorkspaceSession();
  const english = session.workspace.defaultLocale === "en-US";
  const canConnect = isMemberMailEnabledForUser(session.user.id);
  const connection = await getMyMailboxConnection(db, { workspaceId: session.workspace.id, userId: session.user.id });
  if (!canConnect && !connection) notFound();

  let consent: MailboxSettingsProps["consent"] = null;
  let configInvalid = false;
  if (canConnect) {
    try {
      consent = buildMailConsentText(readMailConfig(), english ? "en-US" : "zh-CN");
    } catch (error) {
      if (!(error instanceof MailConfigError)) throw error;
      configInvalid = true;
    }
  }

  return (
    <section className="p-6">
      <MailboxSettingsClient
        english={english}
        canConnect={canConnect}
        configInvalid={configInvalid}
        consent={consent}
        connection={connection && {
          id: connection.id,
          address: connection.address,
          status: connection.status,
          consentVersion: connection.consentVersion,
          lastSyncAt: connection.lastSyncAt?.toISOString() ?? null,
          lastSyncErrorCode: connection.lastSyncErrorCode,
        }}
      />
    </section>
  );
}
