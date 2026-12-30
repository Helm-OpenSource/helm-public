#!/usr/bin/env tsx
/**
 * Public .env.example builder.
 *
 * The private worktree's .env.example includes tenant-private deployment
 * switches. Public mirrors need a smaller, generic example that can pass the
 * local validation gate without leaking customer or tenant-specific anchors.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export const PUBLIC_ENV_EXAMPLE_CONTENT = `# =============================================================================
# Helm — public environment example
# =============================================================================
#
# This file is generated for the public mirror. It intentionally keeps only
# generic Open Core defaults. Tenant-private overlays and customer-specific
# connectors belong outside the public repository.

DATABASE_URL="mysql://root:root@127.0.0.1:3306/helm2026?charset=utf8mb4"
APP_URL="http://localhost:3000"
CONNECTOR_TOKEN_SECRET="public-local-connector-token-secret-000000000000"
CONNECTOR_TOKEN_SECRET_ID="local"
CONNECTOR_TOKEN_SECRET_PREVIOUS=""
CONNECTOR_TOKEN_SECRET_PREVIOUS_ID=""

HELM_RELEASE_PROFILE="community"
# Public Core keeps global deployment defaults so forks do not imply a China
# production deployment. For China-region deployments, set both region and
# residency to \`cn\`; this remains declarative until your deployment runbook,
# infrastructure, and owner approvals are in place.
HELM_DEPLOYMENT_REGION="global"
HELM_DATA_RESIDENCY="global"
HELM_DEFAULT_LOCALE="zh-CN"
NPM_CONFIG_REGISTRY="https://registry.npmjs.org/"

# Optional deployment entry profile. Omit these values to retain the public
# open-source homepage and unrestricted public workspace behavior.
# Profiles: public | cloud | tenant | first-party.
# \`tenant\` and \`first-party\` fail closed unless at least one workspace slug or
# system key is declared. Private profiles never enable self-serve signup.
HELM_DEPLOYMENT_ENTRY_PROFILE="public"
HELM_DEPLOYMENT_ENTRY_DISPLAY_NAME="Helm"
HELM_DEPLOYMENT_ENTRY_COMPANY_NAME=""
HELM_DEPLOYMENT_ENTRY_HOME_PATH=""
HELM_DEPLOYMENT_ALLOWED_WORKSPACE_SLUGS=""
HELM_DEPLOYMENT_ALLOWED_WORKSPACE_SYSTEM_KEYS=""
HELM_DEPLOYMENT_SELF_SERVE_SIGNUP="true"
# Sign-in with an email address alone, used by invited members and the built-in /demo.
# Off by default; only "true" turns it on. The default changed: an unset value used
# to mean on, so a deployment that still needs it must set "true". While it is off,
# existing sessions created this way, or without a known sign-in method, stop working.
HELM_AUTH_EMAIL_ENTRY_ENABLED="false"
# Enable only after controlled workspace approval and private delivery are ready.
HELM_AUTH_MEMBER_ACTIVATION_ENABLED="false"
# Governed deployments disable direct organization creation via server action.
HELM_ORGANIZATION_CREATION_MODE="self-service"

# \`/api/health\` remains a reachability-only check by default. Source-built
# deployments can opt into artifact binding; that mode fails closed with 503
# unless the private release process injects a non-secret opaque ID matching
# 1-128 ASCII characters: [A-Za-z0-9][A-Za-z0-9._:-]*.
HELM_HEALTH_ATTESTATION_MODE="reachability"
HELM_RUNTIME_DEPLOYMENT_ID=""
# CAIO attention node identity (per host, non-secret). Unset: no RuntimeNode
# heartbeat and no readiness proof, so attention intake stays paused. Role is
# the heartbeat's process role, [a-z][a-z0-9_-]{0,31}; empty means http.
HELM_RUNTIME_NODE_ID=""
HELM_RUNTIME_NODE_ROLE=""

# Optional public deployment identity for /terms and /privacy. The display name
# may be configured independently. The legal name is rendered only when the
# deployment's private release process has verified registration evidence and
# sets the verification flag to the exact value \`true\`.
HELM_PUBLIC_OPERATOR_DISPLAY_NAME=""
HELM_PUBLIC_OPERATOR_LEGAL_NAME=""
HELM_PUBLIC_OPERATOR_REGISTRATION_VERIFIED="false"

# Optional Docker build helper for Mainland China or restricted networks.
# docker-compose.yml passes this as the Dockerfile npm registry build arg.
NPM_REGISTRY=""

OPENAI_API_KEY=""
DASHSCOPE_API_KEY=""
DASHSCOPE_BASE_URL="https://dashscope.aliyuncs.com/compatible-mode/v1"
LLM_ENABLED="false"
LLM_DEFAULT_PROVIDER="qwen"
LLM_DEFAULT_MODEL="qwen3.6-plus"
LLM_EXTRACTION_MODEL="qwen3.6-plus"
LLM_BRIEFING_MODEL="qwen3.6-plus"
LLM_REASONING_MODEL="qwen3.6-plus"
LLM_BASE_URL=""
LLM_HTTP_TIMEOUT_MS=""
LLM_HTTP_TIMEOUT_MS_REASONING=""
LLM_HTTP_TIMEOUT_MS_EXTERNAL_CASE_ASSIGNMENT=""

ASR_ENABLED="false"
ASR_PROVIDER="openai"
ASR_OPENAI_MODEL="gpt-4o-mini-transcribe"
ASR_DASHSCOPE_MODEL="qwen3-asr-flash"
ASR_DASHSCOPE_BASE_URL=""
ASR_LANGUAGE="zh"

# Independent deployment capability gates. Each key controls only its named
# capability. Setting one key to true never bypasses feature-specific auth,
# consent, scheduler, provider configuration, or another required capability.
ENGINEERING_REVIEW_CRON_ENABLED="false"
HELM_SIGNAL_RUNTIME_WRITES_ENABLED="false"
DINGTALK_RUNTIME_SYNC_ENABLED="false"
DINGTALK_WORKFLOW_BRIDGE_ENABLED="false"
HELM_CUSTOMER_VISIBLE_SENDS_ENABLED="false"
HELM_OUTBOUND_VOICE_ASR_ENABLED="false"
HELM_AUTOMATED_CUSTOMER_CALLS_ENABLED="false"
HELM_SMS_SENDS_ENABLED="false"
HELM_FINANCIAL_ACTIONS_ENABLED="false"
# Billing internal service routes (/api/internal/billing/v1/*); off answers 404. Grant pins are non-secret JSON
# {"<grantId>":"sha256:<contentHash>"} for reviewed BillingServiceGrant rows (Ed25519 public keys); empty trusts none.
HELM_BILLING_INTERNAL_ROUTES_ENABLED="false"
HELM_BILLING_SERVICE_GRANT_PINS=""
# Corporate bank receipts: public (not confidential) JSON array of opaque lowercase references to our own receiving accounts (never account
# numbers), e.g. ["recv:bank-a-main"]; empty registers none and every bank receipt draft is refused.
HELM_BILLING_BANK_RECEIVING_ACCOUNTS=""
# Alipay wallet top-up (notify /api/billing/v1/topup-notify/alipay, order creation); on by default (owner 2026-11-12),
# "false" answers 404. Fail-closed until ALIPAY_* and HELM_BILLING_TOPUP_ALIPAY_SELLER_ID below are complete and valid.
HELM_BILLING_TOPUP_ALIPAY_ENABLED="true"
# WeChat Pay wallet top-up notify (/api/billing/v1/topup-notify/wechatpay); on when empty, "false" answers 404.
# Fails closed (503, no credit) until every WECHAT_PAY_* key below and the public key id are set and well-formed.
HELM_BILLING_TOPUP_WECHATPAY_ENABLED=""
# Approved-price submit and review page (/admin/billing/price-approvals, /api/billing/v1/platform/price-operations); off by
# default, "true" opens it while HELM_FINANCIAL_ACTIONS_ENABLED is on. Off, closed or outside the reserved workspace answers 404.
HELM_BILLING_PLATFORM_PRICE_PAGE_ENABLED="false"

SIGNAL_COLLECTION_SCHEDULER_ENABLED="false"
LIGHT_CHAIN_FOLLOW_THROUGH_CRON_ENABLED="false"
# CAIO attention reminders + evaluation watchdog (5-minute in-app scan). Inert
# until an overlay registers the tenant policy.
HELM_CAIO_ATTENTION_REMINDERS_ENABLED="false"

# QoderWork external-agent MCP stays fail-closed unless both this deployment
# flag and the owner-authorized workspace feature flag are enabled. Origins are
# optional for desktop clients; browser Origins must match this comma list.
HELM_QODERWORK_MCP_ENABLED="false"
# Member MCP entry (/api/mcp/member): members connect their own AI clients; also needs workspace featureFlags.memberMcp.
HELM_MEMBER_MCP_ENABLED="false"
# Seat desktop device authorization (lib/seat-device): device sign-in for the seat
# desktop client; also needs workspace featureFlags.seatDesktop. Off returns 404.
HELM_SEAT_DEVICE_AUTH_ENABLED="false"
# Proxies in front of the app that append to x-forwarded-for; the source is the
# Nth entry from the right. 0 (default) treats the device source as untrusted.
HELM_SEAT_DEVICE_TRUSTED_PROXY_HOPS="0"
# CAIO review supplement: workspace-aggregated member feedback volume by type (counts only).
HELM_CAIO_MEMBER_FEEDBACK_SUPPLEMENT_ENABLED="false"
HELM_MCP_ALLOWED_ORIGINS=""

# Member mail (lib/mail): members connect their own company mailbox with an app
# password. Off by default; enable only after the mail migrations, the database
# grants, a credential vault, and the member notice are in place. The user id
# list opens it per user ("*" = everyone); empty keeps it closed to everyone.
# The IMAP host (bare host name, SSL) is required when on; addresses must be in
# the comma-separated domain list (empty admits no one). Empty numeric keys use
# the defaults shown. The notice URL is linked from the consent text.
# While on, the legacy mail connector actions below are refused.
# The mail tables are in the MySQL database this names (lower-case letters,
# digits and underscores), on the same server as DATABASE_URL: the main
# database's own name, or a database of their own (for example
# helm_member_mail). The mail worker refuses to start without it, and with
# member mail on, mail pages fail rather than fall back to the main database.
# Clear it only once the Mailbox table in that database is empty.
HELM_MEMBER_MAIL_DATABASE=""
HELM_MEMBER_MAIL_ENABLED="false"
HELM_MEMBER_MAIL_ALLOWED_USER_IDS=""
HELM_MEMBER_MAIL_IMAP_HOST=""
HELM_MEMBER_MAIL_IMAP_PORT="993"
HELM_MEMBER_MAIL_ALLOWED_DOMAINS=""
HELM_MEMBER_MAIL_BACKFILL_DAYS="180"
HELM_MEMBER_MAIL_BODY_RETENTION_DAYS="365"
HELM_MEMBER_MAIL_HEADER_RETENTION_DAYS="1095"
HELM_MEMBER_MAIL_SYNC_INTERVAL_SECONDS="300"
HELM_MEMBER_MAIL_SYNC_CONCURRENCY="2"
HELM_MEMBER_MAIL_FETCH_MAX_BYTES="26214400"
HELM_MEMBER_MAIL_BODY_MAX_BYTES="1048576"
HELM_MEMBER_MAIL_NOTICE_URL=""

ALIYUN_MAIL_FOUNDER_EMAIL=""
ALIYUN_MAIL_FOUNDER_PASSWORD=""
ALIYUN_MAIL_SYSTEM_EMAIL=""
ALIYUN_MAIL_SYSTEM_PASSWORD=""
ALIYUN_MAIL_IMAP_HOST=""
ALIYUN_MAIL_IMAP_PORT=""
ALIYUN_MAIL_SMTP_HOST=""
ALIYUN_MAIL_SMTP_PORT=""

DINGTALK_CLIENT_ID=""
DINGTALK_CLIENT_SECRET=""
DINGTALK_CORP_ID=""

WECOM_CLIENT_ID=""
WECOM_CLIENT_SECRET=""

GOOGLE_CLIENT_ID=""
GOOGLE_CLIENT_SECRET=""

STRIPE_SECRET_KEY=""
STRIPE_WEBHOOK_SECRET=""
ALIPAY_APP_ID=""
ALIPAY_PRIVATE_KEY=""
ALIPAY_PUBLIC_KEY=""
HELM_BILLING_TOPUP_ALIPAY_SELLER_ID=""
WECHAT_PAY_APP_ID=""
WECHAT_PAY_MERCHANT_ID=""
WECHAT_PAY_MERCHANT_SERIAL_NO=""
WECHAT_PAY_PRIVATE_KEY=""
WECHAT_PAY_PLATFORM_PUBLIC_KEY=""
WECHAT_PAY_API_V3_KEY=""
# WeChat Pay public key id (PUB_KEY_ID_...) matching WECHAT_PAY_PLATFORM_PUBLIC_KEY; top-up accepts only this Wechatpay-Serial.
HELM_BILLING_TOPUP_WECHATPAY_PUBLIC_KEY_ID=""

HUBSPOT_CLIENT_ID=""
HUBSPOT_CLIENT_SECRET=""
SALESFORCE_CLIENT_ID=""
SALESFORCE_CLIENT_SECRET=""
`;

export type PublicEnvExampleBuildStatus =
  | "already-projected"
  | "wrote-projection"
  | "not-projected";

export type PublicEnvExampleBuildOptions = {
  readonly repoRoot?: string;
  readonly outputPath?: string;
  readonly checkMode?: boolean;
};

export type PublicEnvExampleBuildResult = {
  readonly status: PublicEnvExampleBuildStatus;
  readonly outputPath: string;
  readonly exitCode: 0 | 1;
};

function resolveOutputPath(repoRoot: string, outputPath: string): string {
  return path.isAbsolute(outputPath) ? outputPath : path.join(repoRoot, outputPath);
}

export function buildPublicEnvExample(
  options: PublicEnvExampleBuildOptions = {},
): PublicEnvExampleBuildResult {
  const repoRoot = options.repoRoot ?? process.cwd();
  const outputPath = resolveOutputPath(repoRoot, options.outputPath ?? ".env.example");
  const existingContent = existsSync(outputPath)
    ? readFileSync(outputPath, "utf8")
    : null;
  const matches = existingContent === PUBLIC_ENV_EXAMPLE_CONTENT;

  if (options.checkMode) {
    return {
      status: matches ? "already-projected" : "not-projected",
      outputPath,
      exitCode: matches ? 0 : 1,
    };
  }

  if (!matches) {
    writeFileSync(outputPath, PUBLIC_ENV_EXAMPLE_CONTENT, "utf8");
  }

  return {
    status: matches ? "already-projected" : "wrote-projection",
    outputPath,
    exitCode: 0,
  };
}

function parseArgs(args: string[]): PublicEnvExampleBuildOptions {
  const options: {
    checkMode?: boolean;
    outputPath?: string;
  } = {};

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--check") {
      options.checkMode = true;
      continue;
    }
    if (arg === "--out") {
      const value = args[index + 1];
      if (!value) throw new Error("--out requires a file path");
      index += 1;
      options.outputPath = value;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  return options;
}

function main(): number {
  let result: PublicEnvExampleBuildResult;
  try {
    result = buildPublicEnvExample(parseArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }

  const message = `public-env-example: ${result.status} — ${result.outputPath}`;
  if (result.exitCode === 0) {
    console.log(message);
  } else {
    console.error(`${message}; run without --check to write the projection.`);
  }
  return result.exitCode;
}

if (require.main === module) {
  process.exitCode = main();
}
