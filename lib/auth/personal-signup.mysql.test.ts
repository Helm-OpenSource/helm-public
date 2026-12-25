import { randomInt, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { verifyPassword } from "./formal-auth";
import { personalSignup, type PersonalSignupHost } from "./personal-signup";

const enabled = process.env.PERSONAL_SIGNUP_MYSQL === "1";
if (enabled) {
  const target = new URL(process.env.DATABASE_URL!);
  if (target.hostname !== "127.0.0.1" || target.pathname !== "/helm_personal_pair_test") throw new Error("Isolated test database required");
}
function fixture() {
  const phone = "+861" + randomInt(1000000000,9999999999);
  const password = randomUUID() + "A2";
  const state = { phone, password, code:"", version:"1", bind:true };
  const host: PersonalSignupHost = {
    statement:()=>({version:state.version,text:"Test declaration"}),
    deliver:vi.fn(async (_,code)=>{ state.code=code; }),
    enrollment:()=>({verifyDeclaration:async()=>"test",bind:async()=>state.bind}),
  };
  const send = () => personalSignup(host,{action:"send",phone});
  const open = (challenge:string, extra:object={}) => personalSignup(host,
    {action:"open",phone,password,code:state.code,challenge,accepted:true,...extra});
  return {state,host,send,open,phone};
}
describe.skipIf(!enabled)("controlled phone signup",()=>{
  it("serializes concurrent requests and creates one verified user, no session",async()=>{
    const {phone,host,state,send,open}=fixture();
    const attempts=await Promise.all(Array.from({length:6},send));
    const issued=attempts.find(x=>x.state==="sent");
    expect(host.deliver).toHaveBeenCalledTimes(1);
    if (issued?.state!=="sent") throw Error("Expected a challenge");
    expect(Object.keys(issued).sort()).toEqual(["challenge","state","text","version"]);
    expect((await open(issued.challenge,{accepted:false})).state).toBe("invalid_input");
    expect((await open(issued.challenge,{phone:"+8610000000000"})).state).toBe("invalid_code");
    state.version="2";
    expect((await open(issued.challenge)).state).toBe("invalid_code");
    state.version="1";
    state.bind=false;
    await expect(open(issued.challenge)).rejects.toThrow("unavailable");
    expect(await db.user.findUnique({where:{phone}})).toBeNull();
    state.bind=true;
    const replies=await Promise.all(Array.from({length:5},()=>open(issued.challenge)));
    expect(replies.filter(x=>x.state==="opened")).toHaveLength(1);
    const user=await db.user.findUniqueOrThrow({where:{phone}});
    expect(user.phoneVerifiedAt).toBeTruthy();
    expect(user.passwordSetAt).toBeTruthy();
    expect(verifyPassword(state.password,user.passwordHash)).toBe(true);
    expect(await db.workspace.count({where:{personalOwnerUserId:user.id}})).toBe(1);
    expect(await db.authSession.count({where:{userId:user.id}})).toBe(0);
  });
  it("caps parallel incorrect guesses and rejects the correct code after the cap",async()=>{
    const {send,open,state}=fixture();
    const sent=await send();
    if(sent.state!=="sent") throw Error("Expected a challenge");
    const wrong=state.code==="000000"?"000001":"000000";
    await Promise.all(Array.from({length:7},()=>open(sent.challenge,{code:wrong})));
    expect((await open(sent.challenge)).state).toBe("invalid_code");
    const row=await db.authVerificationCode.findFirstOrThrow({where:{target:"personal-enrollment-v1:"+sent.challenge}});
    expect(row.attempts).toBe(5);
  });
  it("invalidates failed delivery, expired and replaced codes",async()=>{
    const {send,host}=fixture();
    vi.mocked(host.deliver).mockImplementationOnce(async()=>{ throw new Error("delivery failed"); });
    expect(await send()).toEqual({state:"unavailable"});
    expect(await send()).toEqual({state:"rate_limited"});
    const other=fixture();
    const sent=await other.send();
    if(sent.state!=="sent") throw Error("Expected a challenge");
    const target="personal-enrollment-v1:"+sent.challenge;
    const old=other.state.code;
    await db.authVerificationCode.updateMany({where:{target},data:{createdAt:new Date(0)}});
    const next=await other.send();
    if(next.state!=="sent") throw Error("Expected a new challenge");
    expect((await other.open(sent.challenge,{code:old})).state).toBe("invalid_code");
    await db.authVerificationCode.updateMany({where:{target:"personal-enrollment-v1:"+next.challenge},data:{expiresAt:new Date(0)}});
    expect((await other.open(next.challenge)).state).toBe("invalid_code");
  });
  it.each(["existing","invited","unverified","verified","changed"])("protects existing accounts: %s",async mode=>{
    const {phone,send,open,state}=fixture();
    const user=await db.user.create({data:{phone,name:"Test",email:randomUUID()+"@example.invalid",
      phoneVerifiedAt:mode==="unverified"?null:new Date(),
      passwordHash:mode==="existing"?"preexisting":null,passwordSetAt:mode==="existing"?new Date():null}});
    const ws=await db.workspace.create({data:{name:"Test",slug:randomUUID(),memberships:{create:{
      userId:user.id,role:"OPERATOR",status:mode==="invited"?"INVITED":"ACTIVE"}}}});
    const session=await db.authSession.create({data:{userId:user.id,sessionKeyHash:randomUUID(),expiresAt:new Date(Date.now()+60000)}});
    const sent=await send();
    if(sent.state!=="sent") throw Error("Expected a challenge");
    if(mode==="changed") await db.user.update({where:{id:user.id},data:{phone:null}});
    expect((await open(sent.challenge)).state).toBe(mode==="verified"?"opened":"sign_in");
    const after=await db.user.findUniqueOrThrow({where:{id:user.id}});
    if(mode==="verified") expect(verifyPassword(state.password,after.passwordHash)).toBe(true);
    else expect(after.passwordHash).toBe(user.passwordHash);
    expect(Boolean((await db.authSession.findUniqueOrThrow({where:{id:session.id}})).revokedAt)).toBe(mode==="verified");
    expect((await db.membership.findFirstOrThrow({where:{workspaceId:ws.id}})).status).toBe(mode==="invited"?"INVITED":"ACTIVE");
  });
});
