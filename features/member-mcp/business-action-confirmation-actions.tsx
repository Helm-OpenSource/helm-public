"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { businessActionConfirmationApiPath } from "@/lib/ai-device/business-action-confirmation-paths";

type State = "pending" | "confirmed" | "consumed" | "rejected" | "cancelled" | "expired";
const copy = {
  en: {
    confirm: "Confirm action", reject: "Reject action", password: "Re-enter your sign-in password",
    note: "Confirming lets the terminal that requested this action continue.",
    states: {
      pending: "", confirmed: "Action confirmed. Return to the terminal to continue.",
      consumed: "The terminal has used this confirmation.", rejected: "Action rejected.",
      cancelled: "The terminal cancelled this request.", expired: "This confirmation has expired.",
    },
    errors: {
      password_invalid: "The password is incorrect.",
      rate_limited: "Too many attempts. Try again later.",
      reauthentication_required: "Sign in with your password and reopen the original link.",
      unavailable: "The decision could not be verified. Reload this page before retrying.",
    },
  },
  zh: {
    confirm: "确认操作", reject: "拒绝操作", password: "重新输入登录密码",
    note: "确认后，发起请求的终端可继续执行此操作。",
    states: {
      pending: "", confirmed: "操作已确认。请返回发起终端继续。",
      consumed: "终端已使用这次确认。", rejected: "操作已拒绝。",
      cancelled: "终端已取消这次请求。", expired: "这次确认已过期。",
    },
    errors: {
      password_invalid: "登录密码不正确。",
      rate_limited: "尝试次数过多，请稍后重试。",
      reauthentication_required: "请用密码登录后重新打开原链接。",
      unavailable: "暂时无法核实结果，请先刷新页面再重试。",
    },
  },
} satisfies Record<string, { confirm: string; reject: string; password: string; note: string; states: Record<State, string>; errors: Record<string, string> }>;

function confirmationState(value: unknown): value is State {
  return typeof value === "string" && Object.hasOwn(copy.en.states, value);
}

export function BusinessActionConfirmationActions({ confirmationRef, initialState, reauth, english }: {
  confirmationRef: string; initialState: State; reauth: boolean; english: boolean;
}) {
  const text = english ? copy.en : copy.zh;
  const [state, setState] = useState(initialState);
  const [password, setPassword] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function decide(kind: "confirm" | "reject") {
    if (pending || state !== "pending" || (kind === "confirm" && reauth && !password)) return;
    setPending(true);
    setError("");
    const decision = kind === "confirm" && reauth ? { kind, password } : { kind };
    setPassword("");
    try {
      const response = await fetch(businessActionConfirmationApiPath(confirmationRef), {
        method: "POST", credentials: "same-origin", cache: "no-store",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(decision),
      });
      const result = response.status === 404 ? null : await response.json();
      if (response.ok && (result?.state === "confirmed" || result?.state === "rejected")) {
        setState(result.state);
      } else {
        const code = result?.error?.code;
        const nextState = typeof code === "string" && code.startsWith("confirmation_") ? code.slice(13) : null;
        if (confirmationState(nextState) && nextState !== "pending") setState(nextState);
        else if (typeof code === "string" && Object.hasOwn(text.errors, code)) {
          setError(text.errors[code as keyof typeof text.errors]);
        } else setError(text.errors.unavailable);
      }
    } catch {
      setError(text.errors.unavailable);
    } finally {
      setPending(false);
    }
  }

  return <>
    {state === "pending" && <form className="space-y-4" onSubmit={event => { event.preventDefault(); void decide("confirm"); }}>
      <p className="text-sm text-muted-foreground">{text.note}</p>
      {reauth && <label className="block space-y-2 text-sm font-medium">
        <span>{text.password}</span>
        <Input type="password" autoComplete="current-password" maxLength={256} required disabled={pending}
          value={password} onChange={event => setPassword(event.target.value)} />
      </label>}
      <div className="flex flex-col gap-2 sm:flex-row">
        <Button type="submit" disabled={pending}>{text.confirm}</Button>
        <Button type="button" variant="outline" disabled={pending} onClick={() => { void decide("reject"); }}>{text.reject}</Button>
      </div>
    </form>}
    <p role="status" className={state === "pending" && !error ? "sr-only" : "text-sm"}>{error || text.states[state]}</p>
  </>;
}
