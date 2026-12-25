import { withLoginCallback } from "@/lib/auth/login-callback";
import { notFound, redirect } from "next/navigation";
import { db } from "@/lib/db";
import { getSessionId } from "@/lib/auth/session";
import { answerInvitation, explicitInvitationsEnabled, pendingInvitations } from "@/lib/auth/workspace-invitations";

const path = "/account/invitations";

async function respond(data: FormData) {
  "use server";
  const session = await getSessionId();
  const id = data.get("id");
  const action = data.get("action");
  if (!session || typeof id !== "string" || id.length !== 36 || (action !== "accept" && action !== "decline"))
    redirect(path + "?result=stale");
  const result = await db.$transaction(tx => answerInvitation(tx, session, id, action === "accept"))
    .catch(() => false);
  redirect(path + "?result=" + (result ? action : "stale"));
}

export default async function Invitations({searchParams}: {searchParams: Promise<{result?:string}>}) {
  if (!explicitInvitationsEnabled()) notFound();
  const session = await getSessionId();
  if (!session) redirect(withLoginCallback("/login", path));
  const invitations = await db.$transaction(tx => pendingInvitations(tx, session));
  const {result} = await searchParams;
  return <main className="mx-auto max-w-lg space-y-5 px-6 py-12">
    <h1 className="text-2xl font-semibold">组织邀请</h1>
    {result && <p role="status">{result === "accept" ? "已加入。当前工作区保持不变。" :
      result === "decline" ? "已拒绝邀请。" : "邀请无法处理，请刷新后重试。"}</p>}
    {!invitations.length && <p>当前账号暂无待处理的邀请。</p>}
    {invitations.map(item => <form action={respond} key={item.id} className="space-y-3 rounded-lg border p-4">
      <input type="hidden" name="id" value={item.id} />
      <h2 className="font-semibold">{item.name}</h2>
      <p>角色 {item.role} · 有效期至 {item.expiresAt.toISOString().slice(0,16).replace("T"," ")} UTC</p>
      <p>加入后，你将获得该组织的成员身份。个人工作区的数据不会转入组织。</p>
      <button className="rounded-md bg-primary px-4 py-2 text-primary-foreground" name="action" value="accept">接受邀请</button>
      <button className="ml-4 underline" name="action" value="decline">拒绝</button>
    </form>)}
  </main>;
}
