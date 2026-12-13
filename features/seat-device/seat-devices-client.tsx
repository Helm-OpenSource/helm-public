"use client";
import { Badge, Button as AntButton, Card, Modal, Table, type TableColumnsType } from "antd";
import { DeviceConfirmClient } from "./device-confirm-client";
import { useCallback, useEffect, useState, useTransition } from "react";

export type SeatDeviceListItem = {
  deviceId: string;
  deviceName: string;
  clientVersion: string | null;
  status: string | null;
  memberName: string | null;
  own: boolean;
  approvedAt: string | null;
  approvalSource: string | null;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  revokeReason: string | null;
};

const STATUS_LABELS: Record<string, string> = {
  approved: "已授权，待客户端领取",
  active: "使用中",
  expired: "已过期",
  revoked: "已撤销",
};

const REVOKE_REASON_LABELS: Record<string, string> = {
  self: "本人撤销",
  admin: "管理员撤销",
  device_logout: "客户端退出登录",
  client_cancelled: "客户端取消",
  client_rejected: "客户端拒收",
  refresh_reuse: "检测到凭据被重复使用",
  password_reset: "密码已修改",
  membership_inactive: "成员已停用",
  seat_inactive: "席位已停用",
  workspace_cancelled: "机构已注销",
};

const time = (value: string | null) => (value ? new Date(value).toLocaleString("zh-CN", { hour12: false }) : "—");

export function SeatDeviceTable(props: { devices: SeatDeviceListItem[]; showMember: boolean; pending: boolean; onRevoke: (device: SeatDeviceListItem) => void }) {
  const columns: TableColumnsType<SeatDeviceListItem> = [
    { title: "设备（客户端自报）", key: "device", render: (_, device) => <strong>{device.deviceName}（{device.clientVersion ?? "—"}）</strong> },
    ...(props.showMember ? [{ title: "成员", dataIndex: "memberName", render: (value: string | null) => value ?? "—" }] : []),
    {
      title: "状态", key: "status",
      render: (_, device) => {
        const label = STATUS_LABELS[device.status ?? ""] ?? "—";
        const reason = device.revokeReason ? `：${REVOKE_REASON_LABELS[device.revokeReason] ?? "其他原因"}` : "";
        return <Badge status={device.status === "active" || device.status === "approved" ? "success" : "default"} text={label + reason} />;
      },
    },
    { title: "授权时间与来源", key: "approved", render: (_, device) => time(device.approvedAt) + (device.approvalSource ? `，${device.approvalSource}` : "") },
    { title: "最近使用", key: "lastUsed", render: (_, device) => time(device.lastUsedAt) },
    { title: "到期", key: "expires", render: (_, device) => time(device.expiresAt) },
    {
      title: "操作", key: "actions", align: "right",
      render: (_, device) => device.status === "active" || device.status === "approved" ? (
        <AntButton type="link" danger disabled={props.pending} onClick={() => props.onRevoke(device)}>撤销</AntButton>
      ) : null,
    },
  ];
  return <Table<SeatDeviceListItem> rowKey="deviceId" dataSource={props.devices}
    columns={columns} size="small" pagination={false} scroll={{ x: 680 }} locale={{ emptyText: "暂无设备。" }} />;
}

type DeviceList = { mine: SeatDeviceListItem[]; workspace: SeatDeviceListItem[] | null };

async function fetchDevices(): Promise<DeviceList | null> {
  const response = await fetch("/api/settings/seat-devices", { cache: "no-store" }).catch(() => null);
  return response?.ok ? response.json() : null;
}

export function SeatDevicesClient({ embedded = false, english = false }: { embedded?: boolean; english?: boolean }) {
  const [authorizationOpen, setAuthorizationOpen] = useState(false);
  const [list, setList] = useState<DeviceList | null>(null);
  const [message, setMessage] = useState("");
  const [pending, startTransition] = useTransition();

  const load = useCallback(async () => {
    const next = await fetchDevices();
    if (next) setList(next);
    else setMessage("设备列表读取失败，请稍后重试。");
  }, []);

  useEffect(() => {
    let cancelled = false;
    void fetchDevices().then((next) => {
      if (cancelled) return;
      if (next) setList(next);
      else setMessage("设备列表读取失败，请稍后重试。");
    });
    return () => { cancelled = true; };
  }, []);

  function revoke(device: SeatDeviceListItem) {
    if (!window.confirm(`撤销「${device.deviceName}」？撤销后这台设备立即失效，需要重新授权。`)) return;
    startTransition(async () => {
      const response = await fetch("/api/settings/seat-devices", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "revoke", deviceId: device.deviceId }),
      });
      setMessage(response.ok ? "已撤销。" : "撤销失败：你没有这项操作的权限，或浏览器版本过旧（请用最新版浏览器直接打开本站），或稍后重试。");
      await load();
    });
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {!embedded && <h1 className="text-xl font-semibold">坐席客户端设备</h1>}
      {message ? <p className="text-sm">{message}</p> : null}
      <Card size="small" styles={{ body: { padding: 0 } }} title={english ? "My devices" : "我的设备"} extra={
        <AntButton type="primary" classNames={{ content: "text-white" }} onClick={() => setAuthorizationOpen(true)}>
          {english ? "Authorize new device" : "授权新设备"}
        </AntButton>
      }>
        {list ? <SeatDeviceTable devices={list.mine} showMember={false} pending={pending} onRevoke={revoke} /> : <p className="text-sm">读取中…</p>}
      </Card>
      <Modal title={english ? "Authorize new device" : "授权新设备"} open={authorizationOpen}
        onCancel={() => setAuthorizationOpen(false)} footer={null} destroyOnHidden>
        <DeviceConfirmClient embedded onAuthorized={() => void load()} />
      </Modal>
      {list?.workspace ? (
        <Card size="small" styles={{ body: { padding: 0 } }} title={english ? "All organization devices" : "本机构全部设备"}>
          <SeatDeviceTable devices={list.workspace} showMember pending={pending} onRevoke={revoke} />
        </Card>
      ) : null}
    </div>
  );
}
