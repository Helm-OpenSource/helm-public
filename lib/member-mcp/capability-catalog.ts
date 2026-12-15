// These display names identify capabilities already described by public Core.
// Workspace policy still determines which entries an applicant sees.
export const BUSINESS_CAPABILITY_LABELS: Readonly<Record<string, string>> = Object.freeze({
  "platform.ai-access.list": "查看本人接入",
  "platform.ai-access.session-receipt": "查看本人会话结束回执",
  "platform.blocker.change-status": "更改阻碍状态",
  "platform.blocker.list": "查看阻碍",
  "platform.blocker.references": "查看阻碍引用",
  "platform.blocker.resolve": "解决阻碍",
  "platform.blocker.status-read": "查询阻碍状态",
  "platform.commitment.change-status": "更改承诺状态",
  "platform.commitment.list": "查看承诺",
  "platform.commitment.references": "查看承诺引用",
  "platform.commitment.status-read": "查询承诺状态",
  "platform.contact-csv.preview": "预览联系人导入",
  "platform.contact-csv.result": "查看联系人导入结果",
  "platform.contact-csv.run": "导入联系人",
  "platform.conversation-capture.get": "查看会话采集",
  "platform.evolution-delta-events.list": "查看演进事件",
  "platform.evolution-insights.list": "查看演进洞察",
  "platform.evolution-patterns.list": "查看演进模式",
  "platform.llm-log.list": "查看模型调用日志",
  "platform.meeting-blocker.create": "登记会议阻碍",
  "platform.meeting-commitment.create": "登记会议承诺",
  "platform.meeting-csv.preview": "预览会议导入",
  "platform.meeting-csv.result": "查看会议导入结果",
  "platform.meeting-csv.run": "导入会议",
  "platform.meeting-memory.result": "查看会议记忆结果",
  "platform.memory-fact.list": "查看记忆事实",
  "platform.memory.timeline": "查看记忆时间线",
  "platform.opportunity-csv.preview": "预览商机导入",
  "platform.opportunity-csv.result": "查看商机导入结果",
  "platform.opportunity-csv.run": "导入商机",
  "platform.recommendation.explanation": "查看推荐依据",
  "platform.runtime-cache.health": "查看缓存健康",
  "platform.runtime-consolidation-job.list": "查看归并任务",
  "platform.runtime-memory.promote-meeting": "提升会议记忆",
  "platform.runtime-memory.promotion-result": "查看会议记忆提升结果",
  "platform.runtime-player-coach.queue": "查看辅导队列",
  "platform.runtime-problem-space.brief": "查看问题空间简报",
  "platform.runtime-problem-space.brief-generate": "生成或刷新问题空间简报",
  "platform.runtime-problem-space.brief-generation-result": "查看问题空间简报操作结果",
  "platform.runtime-problem-space.list": "查看问题空间",
  "platform.runtime-reflection-job.list": "查看反思任务",
  "platform.runtime-session.trace": "查看会话轨迹",
  "platform.skill-suggestion.list": "查看技能建议",
  "platform.strategy-suggestion.list": "查看策略建议",
  "platform.support-pack.export-guide": "查看支持包导出指引",
  "platform.support-pack.export-receipt": "查看本人支持包回执",
});

export const SHARED_CAPABILITY_LABELS = {
  "identity.read": "查看接入身份",
  "principal.read": "查询本金",
  "ops.followup.read": "查询案件跟进",
  "management.report.read": "查看管理报告",
  "ops.lines.read": "查看线路外呼计数",
  "cases.assigned-counts.read": "查看本人分派案件数",
  "finance.wallet-summary.read": "查看计费钱包余额",
  "bd.my-opportunities.read": "查看本人商机",
  "seat.dial-status.read": "查看坐席拨号状态",
  "management.funnel.read": "查看经营漏斗汇总",
} as const;

export type CapabilityCatalogEntry = {
  id: string;
  label: string;
  state: "unapproved" | "pending" | "approved";
};
