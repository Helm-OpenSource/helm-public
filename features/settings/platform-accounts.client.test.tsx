/** @vitest-environment jsdom */
import {fireEvent,render,screen,waitFor} from "@testing-library/react";
import {afterEach,expect,it,vi} from "vitest";
import {PlatformAccounts} from "./platform-accounts.client";
import {resolveSettingsTabForView} from "./types/settings-types";

const load=vi.hoisted(()=>vi.fn());
vi.mock("./platform-account-actions",()=>({loadAccountPage:load,savePlatformAccount:vi.fn()}));
afterEach(()=>vi.unstubAllGlobals());
it("protects direct navigation",()=>{
  expect(resolveSettingsTabForView("platform-accounts",true)).toBe("account");
  expect(resolveSettingsTabForView("platform-accounts",false,false,false,true)).toBe("account");
  expect(resolveSettingsTabForView("platform-accounts",true,false,false,true)).toBe("platform-accounts");
});
it("groups memberships in one row and reloads a distinct deleted list",async()=>{
  vi.stubGlobal("ResizeObserver",class {observe(){} unobserve(){} disconnect(){}});
  vi.stubGlobal("matchMedia",()=>({matches:false,addListener(){},removeListener(){},addEventListener(){},removeEventListener(){}}));
  const row={id:"u",name:"林然",links:["OWNER","ADMIN","MEMBER"].map((role,i)=>({name:"企业"+i,id:String(i),role,status:"ACTIVE"}))};
  load.mockImplementation(async({deleted})=>({count:1,workspaces:[],logs:[],rows:[{...row,deleted,name:deleted?"已离开":row.name}]}));
  const result=render(<PlatformAccounts english={false}/>);
  expect(screen.getByText("在职账号")).toBeTruthy();
  await screen.findByText("林然",{}, {timeout:5000});
  expect(result.container.querySelectorAll("tr[data-row-key]")).toHaveLength(1);
  fireEvent.click(screen.getByText("+1"));
  expect(await screen.findByText("企业2")).toBeTruthy();
  fireEvent.click(screen.getByText("已删除"));
  await waitFor(()=>expect(screen.queryByText("林然")).toBeNull());
  expect(await screen.findByText("已离开",{}, {timeout:5000})).toBeTruthy();
  expect(load).toHaveBeenLastCalledWith(expect.objectContaining({deleted:true,page:1}));
});
it("offers no action on an account above the operator, and says who can manage it",async()=>{
  vi.stubGlobal("ResizeObserver",class {observe(){} unobserve(){} disconnect(){}});
  vi.stubGlobal("matchMedia",()=>({matches:false,addListener(){},removeListener(){},addEventListener(){},removeEventListener(){}}));
  const row=(id:string,locked:boolean)=>({id,name:id,links:[],locked});
  load.mockReset().mockResolvedValue({count:2,workspaces:[],logs:[],rows:[row("above",true),row("open",false)]});
  for(const [english,only,manage] of [[false,"仅平台负责人可管理","管理"],[true,"Platform owner only","Manage"]] as const){
    const view=render(<PlatformAccounts english={english}/>);
    await screen.findByText("above",{}, {timeout:5000});
    const cells=(id:string)=>view.container.querySelector(`tr[data-row-key="${id}"]`)!;
    expect(cells("above").textContent).toContain(only);
    expect(cells("above").querySelector("button")).toBeNull();
    expect(cells("open").querySelector("button")!.textContent!.replace(/\s/g,"")).toBe(manage);
    view.unmount();
  }
});
it("clears all account filters without leaving the deleted list",async()=>{
  vi.stubGlobal("ResizeObserver",class {observe(){} unobserve(){} disconnect(){}});
  vi.stubGlobal("matchMedia",()=>({matches:false,addListener(){},removeListener(){},addEventListener(){},removeEventListener(){}}));
  load.mockReset().mockResolvedValue({count:0,workspaces:[{id:"w1",name:"Workspace A"}],logs:[],rows:[]});
  const view=render(<PlatformAccounts english/>);
  fireEvent.click(screen.getByText("Deleted"));
  await waitFor(()=>expect(load).toHaveBeenCalledWith({page:1,deleted:true,search:""}));
  const search=screen.getByPlaceholderText("Name or email");
  for(const [index,label] of ["Workspace A","Owner","Active"].entries()){
    fireEvent.mouseDown(screen.getAllByRole("combobox")[index]);
    fireEvent.click(await screen.findByText(label));
  }
  fireEvent.change(search,{target:{value:"Lin"}});
  await waitFor(()=>expect(load).toHaveBeenLastCalledWith({
    page:1,deleted:true,search:"Lin",workspace:"w1",role:"OWNER",status:"ACTIVE",
  }));
  fireEvent.click(screen.getByText("Clear"));
  await waitFor(()=>expect(load).toHaveBeenLastCalledWith({page:1,deleted:true,search:""}));
  expect((search as HTMLInputElement).value).toBe("");
  for(const label of ["All workspaces","All roles","Member status"]) expect(screen.getByText(label)).toBeTruthy();
  view.unmount();
});
