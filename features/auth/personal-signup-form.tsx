"use client";

import Link from "next/link";
import { useRef, useState, type FormEvent } from "react";

type Challenge = { challenge: string; version: string; text: string };
const input = "mt-1 block w-full rounded-md border bg-transparent px-3 py-2";
const unavailable = "暂时无法开通，请稍后重试。";

export function PersonalSignupForm() {
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [phone, setPhone] = useState("");
  const [sent, setSent] = useState<Challenge | null>(null);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (lock.current) return;
    const data = new FormData(event.currentTarget);
    if (sent && data.get("password") !== data.get("confirm")) {
      setError("两次输入的密码不一致。");
      return;
    }
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      const body = sent ? { action: "open", phone, challenge: sent.challenge, code: data.get("code"),
        password: data.get("password"), accepted: data.has("accepted") } : { action: "send", phone };
      const result = await (await fetch("/api/auth/personal-signup", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
        redirect: "error", signal: AbortSignal.timeout(15000),
      })).json();
      switch (result.state) {
        case "sent": setSent(result); break;
        case "opened": setDone("个人工作区已开通。请使用手机号和密码登录。"); break;
        case "sign_in": setDone("未设置新密码。请用原账号登录后再开通，或联系管理员确认账号状态。"); break;
        case "invalid_code": setError("验证码有误或已失效，请核对或重新获取。"); break;
        case "invalid_input": setError("请检查手机号、验证码和密码格式。"); break;
        case "rate_limited": setError("操作频繁，请稍后重新获取验证码。"); break;
        default: setError(unavailable);
      }
    } catch {
      setError(sent ? "未能确认开通结果，请先尝试登录。" : unavailable);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  // Keep sensitive inputs out of the URL even before hydration.
  return <>
    <p className="text-sm">{done || "已有密码请直接登录后开通。这里仅设置首次登录密码。"}{" "}
      <Link className="underline" href="/login">去登录</Link></p>
    {!done && <form method="post" onSubmit={submit}>
      <fieldset disabled={busy} className="min-w-0 space-y-4">
        <label className="block">手机号<input type="tel" autoComplete="tel" required maxLength={24}
          readOnly={!!sent} value={phone} onChange={e => setPhone(e.target.value)} className={input} /></label>
        {sent && <>
          <label className="block">短信验证码<input className={input} name="code" inputMode="numeric"
            autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required /></label>
          <button type="button" className="text-sm underline" onClick={() => { setSent(null); setError(""); }}>
            修改号码或重新获取验证码</button>
          <label className="block">首次设置密码（8 至 128 位，包含字母和数字）
            <input className={input} name="password" type="password" autoComplete="new-password" required
              minLength={8} maxLength={128} pattern="(?=.*[a-zA-Z])(?=.*[0-9]).+" /></label>
          <label className="block">确认密码<input className={input} name="confirm" type="password"
            autoComplete="new-password" required maxLength={128} /></label>
          <section className="rounded-md border p-3 text-sm">
            <h2 className="font-medium [overflow-wrap:anywhere]">开通声明 · {sent.version}</h2>
            <p className="mt-2 whitespace-pre-wrap [overflow-wrap:anywhere]">{sent.text}</p>
          </section>
          <label className="block"><input type="checkbox" name="accepted" required /> 我已阅读并同意以上声明</label>
        </>}
        <p role="alert" className="text-sm text-destructive">{error}</p>
        <button className="w-full rounded-md bg-primary py-2 text-primary-foreground disabled:opacity-60">
          {busy ? "处理中…" : sent ? "确认开通" : "获取验证码"}</button>
      </fieldset>
    </form>}
  </>;
}
