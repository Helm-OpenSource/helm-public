import { MemberCredential } from "@/features/settings/member-credential.client";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getCurrentBusinessActionConfirmationSessionOrNull } from "@/lib/auth/session";
import { readBusinessActionConfig } from "@/lib/ai-device/business-action-contract";
import { BusinessActionConfirmationError, readBusinessActionConfirmationForWebsite } from "@/lib/ai-device/business-action-confirmation";
import { isBusinessActionConfirmationRef } from "@/lib/ai-device/business-action-confirmation-paths";
import { CapabilityName } from "@/features/member-mcp/capability-name";
import { describeCapabilityForUser } from "@/lib/member-mcp/capability-names";
import { BusinessActionConfirmationActions } from "@/features/member-mcp/business-action-confirmation-actions";
import { resolveRequestUiLocale } from "@/lib/i18n/request-locale.server";

export const dynamic = "force-dynamic";
export const metadata = { title: "确认终端操作 | Review terminal action", robots: { index: false, follow: false }, referrer: "no-referrer" };

const verbs = {
  accept: ["Accept", "接受"], approve: ["Approve", "批准"], reject: ["Reject", "驳回"],
  issue: ["Issue", "签发"], submit: ["Submit", "提交"], update: ["Update", "更新"], revoke: ["Revoke", "撤销"],
} as const;

// Wording for this page only. Adding these to the capability catalog would also list them for request elsewhere.
const memberCredentialNames: Readonly<Record<string, string>> = {
  "account.member-activation.issue": "签发成员激活凭证",
  "account.member.reset-password": "重置成员登录密码",
};

// Used on the English page, since registered names are Chinese only, and on the Chinese page when this viewer has no
// registered name. The page shows the ID after it.
function derivedCapabilityName(id: string, english: boolean) {
  const parts = id.split(".");
  const action = parts.at(-1) as keyof typeof verbs;
  if (!Object.hasOwn(verbs, action)) return parts.join(" · ").replaceAll("-", " ");
  return `${verbs[action][english ? 0 : 1]} ${parts.slice(0, -1).join(" · ").replaceAll("-", " ")}`;
}

// Use the application root layout. The workspace shell can realign the
// active workspace, while this page requires the session's current binding.
export default async function BusinessActionConfirmationPage({ params }: { params: Promise<{ confirmationRef: string }> }) {
  const { confirmationRef } = await params;
  if (!readBusinessActionConfig() || !isBusinessActionConfirmationRef(confirmationRef)) notFound();
  const session = await getCurrentBusinessActionConfirmationSessionOrNull();
  if (!session) notFound();
  const ticket = await readBusinessActionConfirmationForWebsite(session, confirmationRef).catch(error => {
    if (error instanceof BusinessActionConfirmationError &&
      (error.code === "not_found" || error.code === "reauthentication_required")) notFound();
    throw error;
  });
  const locale = await resolveRequestUiLocale();
  const english = locale === "en-US";
  const registered = english ? undefined : await describeCapabilityForUser(session.workspaceId, session.userId, ticket.capability);
  const ownName = !english && Object.hasOwn(memberCredentialNames, ticket.capability) ? memberCredentialNames[ticket.capability] : undefined;
  const display = registered ?? { label: ownName ?? derivedCapabilityName(ticket.capability, english) };
  const time = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium", timeStyle: "short", timeZone: "UTC",
  });
  return <main className="mx-auto flex w-full max-w-xl flex-col gap-5 px-4 py-8 sm:px-6 sm:py-14">
    <Link href="/operator-device" prefetch={false} className="w-fit text-sm text-muted-foreground underline-offset-4 hover:underline">
      {english ? "Back to operator terminal" : "返回操作终端"}
    </Link>
    <section aria-labelledby="confirmation-title" className="space-y-6 rounded-xl border bg-card p-5 text-card-foreground sm:p-7">
      <h1 id="confirmation-title" className="text-2xl font-semibold tracking-tight">
        {english ? "Review terminal action" : "确认终端操作"}
      </h1>
      <dl className="grid grid-cols-1 gap-x-4 gap-y-4 text-sm sm:grid-cols-2">
        <div className="space-y-1 sm:col-span-2">
          <dt className="text-muted-foreground">{english ? "Action" : "操作能力"}</dt>
          <dd className="break-words font-medium"><CapabilityName id={ticket.capability} labels={{ [ticket.capability]: display }} /></dd>
        </div>
        <div className="space-y-1 rounded-md bg-muted p-3 sm:col-span-2">
          <dt className="text-muted-foreground">{english ? "Request summary" : "操作摘要"}</dt>
          <dd className="whitespace-pre-wrap break-words">{ticket.summary}</dd>
        </div>
        <div className="space-y-1">
          <dt className="text-muted-foreground">{english ? "Requesting terminal" : "发起终端"}</dt>
          <dd className="break-words">{ticket.deviceLabel}</dd>
        </div>
        <div className="space-y-1">
          <dt className="text-muted-foreground">{english ? "Requested at" : "发起时间"}</dt>
          <dd><time dateTime={ticket.createdAt}>{time.format(new Date(ticket.createdAt))} UTC</time></dd>
        </div>
      </dl>
      {["account.member.reset-password","account.member-activation.issue"].includes(ticket.capability)
        ? <MemberCredential reference={ticket.confirmationRef} reset={ticket.capability==="account.member.reset-password"}
            initial={ticket.state} english={english} />
        : <BusinessActionConfirmationActions confirmationRef={ticket.confirmationRef} initialState={ticket.state}
        reauth={ticket.reauth} english={english} />}
    </section>
  </main>;
}
