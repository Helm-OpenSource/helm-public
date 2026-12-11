// Client-safe constants (no Prisma import) shared by the page and the contract.
export const MEMBER_MCP_CLIENT_TYPES = [
  "codex",
  "qwenwork",
  "claude_code",
  "workbuddy",
] as const;

export type MemberMcpClientType = (typeof MEMBER_MCP_CLIENT_TYPES)[number];

// A member's own operator terminal: a person runs the commands, no model does.
// Deliberately outside MEMBER_MCP_CLIENT_TYPES, so it can never request or be
// approved for an AI-client resource, and AI clients never get business actions.
export const OPERATOR_CLI_CLIENT_TYPE = "operator_cli";
export type OperatorCliClientType = typeof OPERATOR_CLI_CLIENT_TYPE;

export const MEMBER_MCP_CLIENT_LABELS: Record<MemberMcpClientType | OperatorCliClientType, string> = {
  codex: "Codex（ChatGPT）",
  qwenwork: "QwenWork",
  claude_code: "Claude Code",
  workbuddy: "WorkBuddy",
  operator_cli: "业务操作终端",
};

// Clients whose vendor processes data outside mainland China. Shown to members
// and approvers so each approval is made knowing the prompt summary leaves the
// country (owner 2026-09-29: all four approved, per-token approval is the gate).
export const MEMBER_MCP_OVERSEAS_CLIENTS: readonly MemberMcpClientType[] = ["codex", "claude_code"];

// The name members see for a client type, marked when its vendor is overseas.
export function memberMcpClientLabel(value: string) {
  const label = MEMBER_MCP_CLIENT_LABELS[value as keyof typeof MEMBER_MCP_CLIENT_LABELS] ?? value;
  return MEMBER_MCP_OVERSEAS_CLIENTS.includes(value as MemberMcpClientType) ? `${label}（境外）` : label;
}
