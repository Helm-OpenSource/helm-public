"use client";
import { useState } from "react";
import { Button, Input } from "antd";
import { confirmMemberCredential, collectMemberActivation } from "./member-credential-actions";

export function MemberCredential({reference,reset,initial,english}:{
  reference:string;reset:boolean;initial:string;english:boolean;
}) {
  const [state,setState]=useState(initial);
  const [busy,setBusy]=useState(false);
  const [failed,setFailed]=useState(false);
  const [link,setLink]=useState("");
  const t=(cn:string,en:string)=>english?en:cn;
  const pending=state==="pending";
  return <form className="grid gap-3" autoComplete="off" onSubmit={async event=>{
    event.preventDefault();
    if(busy)return;
    const form=event.currentTarget;
    const input=Object.fromEntries(new FormData(form));
    form.reset();
    setBusy(true);
    setFailed(false);
    try {
      if (pending) {
        if (!await confirmMemberCredential(reference,input)) setFailed(true);
        else setState("confirmed");
      } else {
        const token=await collectMemberActivation(reference);
        if (!token) setFailed(true);
        else setLink(window.location.origin+"/activate-member#token="+token);
      }
    } catch { setFailed(true); }
    finally { setBusy(false); }
  }}>
    {pending ? <>
      <label>{t("管理员当前密码","Current admin password")}<Input type="password" required name="currentPassword" maxLength={256}/></label>
      {reset && <>
        <label>{t("成员新密码","New member password")}<Input type="password" required minLength={8} maxLength={256} name="newPassword"/></label>
        <label>{t("确认新密码","Confirm new password")}<Input type="password" required minLength={8} maxLength={256} name="repeat"/></label>
      </>}
      <Button htmlType="submit" loading={busy}>{t("本人确认","Confirm in person")}</Button>
    </> : <p>{state==="confirmed"?t("请在两分钟内回到原终端执行，再按原操作号查询结果。","Execute on the original terminal within two minutes and check the original operation."):state}</p>}
    {!reset && ["confirmed","consumed"].includes(state) && !link &&
      <Button htmlType="submit" loading={busy}>{t("执行成功后领取一次性链接","Collect private link after execution")}</Button>}
    {link && <><input aria-label={t("仅私密交付","Private delivery only")} readOnly value={link}/>
      <Button htmlType="button" onClick={()=>setLink("")}>{t("清除","Clear")}</Button></>}
    {failed && <p role="alert">{t("无法办理，请核对输入并按原操作号查询。","Check your input and look up the original operation.")}</p>}
  </form>;
}
