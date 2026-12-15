export function getAliyunFounderDefaultCredentialsMissingMessage(english: boolean) {
  return english
    ? "ALIYUN_MAIL_FOUNDER_EMAIL / ALIYUN_MAIL_FOUNDER_PASSWORD is not configured."
    : "ALIYUN_MAIL_FOUNDER_EMAIL / ALIYUN_MAIL_FOUNDER_PASSWORD 尚未配置。";
}

export function getDingTalkAgentIdMissingMessage(english: boolean) {
  return english
    ? "DINGTALK_AGENT_ID is not configured"
    : "DINGTALK_AGENT_ID 尚未配置";
}

export function getLegacyMailConnectRefusedMessage(english: boolean) {
  return english
    ? "Member mail is enabled, so this mail connector can no longer be connected. Connect your own mailbox under Settings > My mailbox."
    : "已启用成员邮箱，这个邮箱连接器不能再接入。请到「设置 > 我的邮箱」接入你自己的邮箱。";
}
