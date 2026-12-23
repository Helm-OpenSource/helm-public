import { test, expect } from "@playwright/test";
import { build } from "esbuild";

test.use({trace:"off",screenshot:"off",video:"off"});
test("credential form keeps password fields private and clears delivery",async ({page})=>{
  page.on("pageerror",err=>{throw err;});
  const result=await build({
    stdin:{contents:`
      import {createRoot} from "react-dom/client";
      import {MemberCredential} from "./features/settings/member-credential.client";
      createRoot(document.body.appendChild(document.createElement("div"))).render(
        <MemberCredential reference="synthetic" reset={window.innerWidth>600} initial="pending" english={false}/>);
    `,loader:"tsx",resolveDir:process.cwd()},
    alias:{react:process.cwd()+"/node_modules/react"},define:{"process.env.NODE_ENV":'"production"'},bundle:true,jsx:"automatic",write:false,
    plugins:[{name:"isolated-actions",setup(builder) {
      builder.onResolve({filter:/member-credential-actions$/},()=>({path:"actions",namespace:"actions"}));
      builder.onLoad({filter:/.*/,namespace:"actions"},()=>({contents:`
        export const confirmMemberCredential=async (ref,body)=>Object.keys(body).length===(window.innerWidth>600?3:1);
        export const collectMemberActivation=async ()=>"synthetic";
      `}));
    }}],
  });
  for(const width of [1100,390]){
    await page.setViewportSize({width,height:800});
    await page.goto("about:blank");
    await page.addScriptTag({content:result.outputFiles[0].text});
    const fields=page.locator("input[type=password]");
    await expect(fields).toHaveCount(width>600?3:1);
    for(const field of await fields.all()) await field.fill("Synthetic123");
    await page.getByText("本人确认").click();
    await expect(fields).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText("Synthetic123");
    if(width<600){
      await page.getByText("执行成功后领取一次性链接").click();
      await expect(page.locator("input[readonly]")).toHaveCount(1);
      await page.getByRole("button").click();
      await expect(page.locator("input")).toHaveCount(0);
    }
  }
});
