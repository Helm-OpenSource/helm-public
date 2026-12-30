"use client";

import {useEffect,useState} from "react";
import {Alert,Button,Drawer,Dropdown,Input,Modal,Popover,Segmented,Select,Space,Table,Tag} from "antd";
import type {AccountCommand,AccountPage,AccountQuery} from "./platform-accounts";
import {loadAccountPage,savePlatformAccount} from "./platform-account-actions";

type Row=AccountPage["rows"][number];
type Action=AccountCommand["action"];
const initial:AccountQuery={page:1,deleted:false,search:""};
export function PlatformAccounts({english}:{english:boolean}){
  const t=(zh:string,en:string)=>english?en:zh;
  const roles={
    OWNER:t("负责人","Owner"),ADMIN:t("管理员","Admin"),BILLING_ADMIN:t("计费管理员","Billing admin"),
    MEMBER:t("成员","Member"),OPERATOR:t("运营人员","Operator"),REVIEWER:t("评审员","Reviewer"),
  };
  const states={ACTIVE:t("已激活","Active"),INVITED:t("待激活","Invited"),INACTIVE:t("已停用","Inactive")};
  const actions={rename:t("编辑姓名","Edit name"),disable:t("停用账号","Disable"),resume:t("恢复账号","Resume"),
    delete:t("删除账号","Delete"),undelete:t("撤销删除","Undo deletion")};
  const [q,set]=useState(initial);
  const [data,show]=useState<AccountPage|null>();
  const [dialog,open]=useState<{row:Row;action:Action}>();
  const [logs,history]=useState(false);
  const [name,edit]=useState("");
  const [password,proof]=useState("");
  const [busy,saving]=useState(false);
  const [failed,error]=useState(false);
  useEffect(()=>{
    let live=true;
    const timer=setTimeout(()=>{
      loadAccountPage(q).then(result=>{if(live)show(result);}).catch(()=>{if(live)show(null);});
    },250);
    return ()=>{live=false;clearTimeout(timer);};
  },[q]);
  function update(patch:Partial<AccountQuery>){
    show(undefined);
    set({...q,page:1,...patch});
  }
  function resetFilters(){
    show(undefined);
    set({...initial,deleted:q.deleted});
  }
  function close(){proof("");open(undefined);error(false);}
  async function submit(){
    if(!dialog||busy)return;
    const {row,action}=dialog;
    saving(true);
    try{
      const ok=await savePlatformAccount({id:row.id,revision:row.revision,action,password,
        ...(action==="rename"?{name}:{} )});
      if(!ok){error(true);return;}
      close();update({});
    }catch{error(true);}finally{proof("");saving(false);}
  }
  function details(row:Row){
    return <div className="max-h-80 overflow-auto">{row.links.map(l=>
      <div className="flex items-center gap-2 py-1" key={l.id}><span className="flex-1">{l.name}</span>
        <Tag>{roles[l.role]}</Tag>{states[l.status]}</div>)}</div>;
  }
  function links(row:Row){
    if(!row.links.length)return "—";
    const match=(l:Row["links"][number])=>(!q.workspace||q.workspace===l.id)&&(!q.role||l.role===q.role)&&(!q.status||l.status===q.status);
    const ordered=row.links.slice().sort((a,b)=>Number(match(b))-Number(match(a)));
    return <Popover trigger="click" title={t("关联企业及成员状态","Memberships")} content={details(row)}>
      <button type="button" className="flex items-center whitespace-nowrap" aria-label={t("查看全部企业角色","View all memberships")}>
        {ordered.slice(0,2).map(l=><Tag key={l.id} color={l.role==="OWNER"?"purple":"blue"}>
          <span className="inline-block max-w-32 truncate align-bottom" title={l.name}>{l.name}</span> · {roles[l.role]}
        </Tag>)}
        {ordered.length>2&&<Tag>+{ordered.length-2}</Tag>}
      </button>
    </Popover>;
  }
  function menu(row:Row){
    if(data?.viewer===row.id)return t("当前账号","Current account");
    if(row.locked)return t("仅平台负责人可管理","Platform owner only");
    const choices:Action[]=row.deleted?["undelete"]:["rename",row.held?"resume":"disable","delete"];
    return <Dropdown trigger={["click"]} menu={{items:choices.map(action=>({
      key:action,label:actions[action],danger:action==="delete",
      onClick:()=>{edit(row.name);open({row,action});},
    }))}}><Button type="link">{t("管理","Manage")}</Button></Dropdown>;
  }
  const protectedOwner=dialog?.row.links.some(l=>l.role==="OWNER"&&l.status==="ACTIVE")&&
    (dialog.action==="disable"||dialog.action==="delete");
  return <div className="space-y-4">
    <div className="flex flex-wrap justify-between gap-2">
      <Segmented value={q.deleted?"deleted":"current"} onChange={v=>update({...initial,deleted:v==="deleted"})}
        options={[{value:"current",label:t("在职账号","Current accounts")},{value:"deleted",label:t("已删除","Deleted")}]}/>
      <Button onClick={()=>history(true)}>{t("操作日志","Activity")}</Button>
    </div>
    <Space wrap>
      <Input style={{width:230}} value={q.search} maxLength={100} allowClear placeholder={t("搜索姓名或登录邮箱","Name or email")} onChange={e=>update({search:e.target.value})}/>
      <Select allowClear showSearch={{optionFilterProp:"label"}} style={{width:210}} placeholder={t("全部企业","All workspaces")} value={q.workspace}
        options={data?.workspaces.map(w=>({value:w.id,label:w.name}))} onChange={workspace=>update({workspace})}/>
      <Select allowClear style={{width:145}} placeholder={t("全部角色","All roles")} value={q.role}
        options={Object.entries(roles).map(([value,label])=>({value,label}))} onChange={role=>update({role})}/>
      <Select allowClear style={{width:145}} placeholder={t("成员状态","Member status")} value={q.status}
        options={Object.entries(states).map(([value,label])=>({value,label}))} onChange={status=>update({status})}/>
      <Button onClick={resetFilters}>{t("重置","Clear")}</Button>
    </Space>
    {data===null?<Alert type="error" title={t("无法读取，请刷新并检查平台权限","Unavailable. Refresh and check permissions.")} action={<Button onClick={()=>update({})}>{t("重试","Retry")}</Button>}/>:
      <Table<Row> rowKey="id" loading={!data} size="middle" scroll={{x:1050}} dataSource={data?.rows}
        pagination={{total:data?.count,current:q.page,pageSize:20,showSizeChanger:false,onChange:page=>update({page}),
          showTotal:n=>english?n+" accounts":"共 "+n+" 个账号"}}
        columns={[
          {title:t("姓名 / 登录邮箱","Name / email"),render:(_,r)=><><b>{r.name}</b><div>{r.email??"—"}</div></>},
          {title:t("关联企业 / 角色","Workspaces / roles"),render:(_,r)=>links(r)},
          {title:t("账号状态","State"),render:(_,r)=>r.deleted?t("已删除","Deleted"):r.held?states.INACTIVE:
            r.links.some(l=>l.status==="ACTIVE")?states.ACTIVE:r.links.some(l=>l.status==="INVITED")?states.INVITED:t("无活跃成员关系","No active memberships")},
          {title:t("最近登录","Last login"),render:(_,r)=>r.lastLogin?new Date(r.lastLogin).toLocaleString():"—"},
          {title:t("操作","Action"),fixed:"right",width:106,render:(_,r)=>menu(r)},
        ]}/>}
    <Drawer title={t("最近 50 条操作","Latest 50 actions")} open={logs} onClose={()=>history(false)}>
      {data?.logs.map(l=><div key={l.id} className="border-b py-3">
        {new Date(l.createdAt).toLocaleString()} · {l.actor}
        <div>{actions[l.actionType.slice("PLATFORM_ACCOUNT_".length).toLowerCase() as Action]} · {l.targetId}</div>
      </div>)}{!data?.logs.length&&t("暂无记录","No records")}
    </Drawer>
    <Modal title={dialog&&actions[dialog.action]} open={!!dialog} onCancel={close} onOk={submit}
      closable={!busy} cancelButtonProps={{disabled:busy}} confirmLoading={busy} mask={{closable:!busy}}
      okButtonProps={{danger:dialog?.action==="delete",disabled:!password||failed||
        (dialog?.action==="rename"&&(!name.trim()||name.trim()===dialog.row.name))}}>
      {dialog&&<div className="space-y-3">
        <b>{dialog.row.name} · {dialog.row.email}</b>{details(dialog.row)}
        {dialog.action==="rename"&&<Input value={name} maxLength={40} onChange={e=>edit(e.target.value)} aria-label={actions.rename}/>}
        {protectedOwner&&<Alert type="warning" title={t("唯一负责人须先移交职责。","A sole owner must transfer ownership first.")}/>}
        <Alert type="info" title={({
          delete:t("所有企业的团队列表将隐藏此账号，并撤销登录。业务记录保留。","Hide across teams and revoke sign-in. Records are retained."),
          undelete:t("撤销后账号仍停用。","The account will stay disabled."),
          disable:t("停用所有企业成员关系并撤销登录。","Disable all memberships and revoke sign-in."),
          resume:t("恢复停用前的成员状态，不恢复已撤销的会话。","Restore previous membership states only. Sessions stay revoked."),
          rename:t("姓名将在全部企业同步更新。","Name changes apply across workspaces."),
        })[dialog.action]}/>
        <Input.Password autoComplete="current-password" placeholder={t("请输入你自己的当前登录密码","Your current password")} value={password} onChange={e=>proof(e.target.value)}/>
        {failed&&<Alert type="error" title={t("操作未确认。请关闭后刷新，核对当前密码、授权和成员状态。","Unconfirmed. Refresh and check password, access and member state.")}/>}
      </div>}
    </Modal>
  </div>;
}
