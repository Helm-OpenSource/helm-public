import { notFound } from "next/navigation";

import { MailClient } from "@/features/mail/mail-client";
import { loadMailPage, type MailPageData } from "@/features/mail/page-loader";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { isMemberMailEnabledForUser } from "@/lib/feature-flags";
import { MailConfigError } from "@/lib/mail/config";

export const dynamic = "force-dynamic";
// The address carries mailbox and thread ids; no-referrer keeps them from leaving with a followed link.
export const metadata = { title: "公司邮件", robots: { index: false, follow: false }, referrer: "no-referrer" };

type SearchParams = Record<string, string | string[] | undefined>;

/** A repeated parameter is ignored rather than guessed at. */
function single(value: string | string[] | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

// Read only. With the switch off for this member the page does not exist and no mail function runs; with it on and
// the mail configuration invalid, the member sees a plain unavailable notice, never the key or the reason.
export default async function MailPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const session = await getCurrentWorkspaceSession();
  if (!isMemberMailEnabledForUser(session.user.id)) notFound();
  const english = session.workspace.defaultLocale === "en-US";
  const params = await searchParams;
  const cursor = single(params.cursor);

  let data: MailPageData | null;
  try {
    data = await loadMailPage(db, { workspaceId: session.workspace.id, userId: session.user.id }, {
      mailboxId: single(params.mailboxId),
      threadKey: single(params.threadKey),
      cursor,
    });
  } catch (error) {
    if (!(error instanceof MailConfigError)) throw error;
    // Closed code only: the message names the configuration key.
    console.warn(JSON.stringify({ event: "mail_page_unavailable", code: error.code }));
    data = null;
  }

  return <MailClient english={english} data={data} cursor={cursor ?? null} />;
}
