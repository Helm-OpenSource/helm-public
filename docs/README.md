---
status: active
owner: helm-core
created: 2026-06-01
review_after: 2026-07-01
public_safety: Curated public Core docs index. Do not add broad mirror carry-over docs without updating docs/public-docs-manifest.json and passing check:public-docs.
---

# Helm Public Docs

> **语言 / Language**: **中文主文本** + **English reference**

本目录是 `helm-public` 的公开文档入口。它服务于中国市场和英文社区，
但只承接 Apache-2.0 公开 Core、基础 SDK、样板 Pack、公开测试、
Docker 快速启动与公开治理文档。

This directory is the curated documentation surface for `helm-public`. It serves
China-market readers and English-speaking contributors, but it only carries
Apache-2.0 public Core, the base SDK, sample packs, public tests, Docker
quickstart, and public governance docs.

公开文档面必须刻意保持小而可审计。私有源仓库里的规划、复核、商业、
客户交付和迁移材料不属于本仓。所有 `docs/` 文件必须显式列入
[public-docs-manifest.json](public-docs-manifest.json)；新增文档未列入时，
`npm run check:public-docs` 会失败。

The public docs surface is intentionally small and reviewable. Planning, review,
commercial, customer-delivery, and migration documents from private repositories
do not belong here. Every `docs/` file must be explicitly listed in
[public-docs-manifest.json](public-docs-manifest.json); `npm run
check:public-docs` fails when a new doc appears without that review.

交付工程师优先阅读：公开文档应尽量直接说明检查 / 复刻 / 首次改动 /
验证命令 / 公开安全证据路径 / 边界。只翻译术语但不能指导首次改动证明的文档，
仍需下一层改造。

Delivery-engineer-first reading: public docs should make inspect / fork / first
change / verification commands / public-safe evidence route / boundary explicit.
Docs that only translate terms without guiding a first-change proof still need
the next layer.

当前 Golden Path 的单一 first proof 入口是 `npm run golden:path`，默认生成
`/tmp/helm-golden-path-proof` 本地证据包；它不是客户部署、发布 ready、
connector 授权、写回、外发或审批证明。


顶部姓名／组织区域支持在当前账号可进入的工作区间切换；详见 [开发者上手指引](getting-started.md#工作区切换)。

## 从这里开始 / Start Here

- [README](../README.md) / [README English](../README.en.md)
- [开发者上手指引 / Developer quickstart](getting-started.md) / [English](getting-started.en.md)
- [面向交付工程师的 Helm / Helm for delivery engineers](positioning/HELM_FOR_DELIVERY_ENGINEERS_V1.md) / [English](positioning/HELM_FOR_DELIVERY_ENGINEERS_V1.en.md)
- [公开商业叙事需求 / Public business narrative requirements](product/HELM_PUBLIC_BUSINESS_NARRATIVE_REQUIREMENTS.md)
- [Trust Center 需求 / Trust Center requirements](product/HELM_TRUST_CENTER_REQUIREMENTS.md)
- [AI 精选货架上架契约 / AI Shelf listing contract](product/HELM_AI_SHELF_LISTING_CONTRACT.md)
- [Trust Center / AI Shelf public-safe fixture](product/fixtures/ai-shelf-trust-center-contract.fixture.json) — 由 `npm run check:ai-shelf-trust-center-contract` 验证；不是法律意见、认证、转售授权、客户部署或生产回执。
- [交付工程师黄金路径要求 / Delivery engineer Golden Path requirements](product/HELM_DELIVERY_ENGINEER_GOLDEN_PATH_REQUIREMENTS.md)
- [交付工程师初始化诊断要求 / Delivery engineer setup diagnostic requirements](product/HELM_DELIVERY_ENGINEER_SETUP_DIAGNOSTIC_REQUIREMENTS.md)
- [数据接入体验 / Data intake experience](product/HELM_DATA_INTAKE_EXPERIENCE.md)
- [Stage 1 一把手经营闭环方法 / Stage 1 owner operating loop method](product/HELM_STAGE1_OWNER_LOOP_METHOD.md)
- [Helm CAIO 产品与治理口径 / Helm CAIO product and governance ADR](product/HELM_CAIO_PRODUCT_AND_GOVERNANCE.md) / [English](product/HELM_CAIO_PRODUCT_AND_GOVERNANCE.en.md) — 冻结品牌、治理定义、成熟度五阶段与 CEO-owner 首要 IA 位置；导航不认证 CEO、不授予权限、不激活生产
- [Helm CAIO Pro 产品与实施需求 / Helm CAIO Pro product and implementation requirements](product/HELM_CAIO_PRO_IMPLEMENTATION_REQUIREMENTS.md) — 冻结单一硬件产品、全量数据资产盘点与分级接入、初始化门、10 题候选、CEO 选 0-3 题、模型切换和 Context Agent 治理；requirements-only
- [Helm CAIO Pro 实施主计划 / Helm CAIO Pro implementation plan](_planning/HELM_CAIO_PRO_IMPLEMENTATION_PLAN.md) — 按四仓、阶段门、PR、验证和回滚拆解；不代表客户连接、设备交付或生产激活
- [Helm CAIO Pro FDE 现场经营闭环项目 / Helm CAIO Pro FDE site operating-loop project](_planning/HELM_CAIO_PRO_FDE_SITE_OPERATING_LOOP_PROJECT.md) — `active / Wave 1A implementation candidate`；定义七项可测结果、六层证据与四仓输入输出，GAP-1/2 已形成 repo-level 生产协调路径，GAP-3 仍受独立批准门约束，不代表组合包、现场部署或激活
- [CAIO 模型代理复用受治理出站评估 / CAIO model proxy governed-reuse assessment](_planning/CAIO_MODEL_PROXY_GOVERNED_REUSE_DESIGN.md) — 逐条列出受治理链对调用方的要求与 LAN 直通请求今天无法满足之处；含可用性差异与需 owner 裁定的问题；不代表任何接线或激活
- [Helm CAIO 模型准入与数据出域治理 / Helm CAIO model admission and data egress governance](product/HELM_CAIO_MODEL_ADMISSION_AND_EGRESS.md) — 租户策略、adapter readiness、调用前决定、单次 claim、append-only 回执与受限 fallback；Public Core 默认无生产 adapter
- [Helm CAIO 模型准入与数据出域 Runbook / Helm CAIO model admission and data egress runbook](operations/HELM_CAIO_MODEL_EGRESS_RUNBOOK.md) — 空库重放、隔离 MySQL、事故处置与回滚；不把合成或本地证据提升为生产事实
- [WorkBuddy 固定路由准入 / WorkBuddy fixed route admission](operations/CAIO_WORKBUDDY_ROUTE_ADMISSION.md) — 源码固定关闭/未知绑定在凭据、请求和数据库加载前拒绝；Core 默认保留旧入口，不代表已安装或生产授权。
- [Membership auto-activation operations](operations/MEMBERSHIP_AUTO_ACTIVATION.md) — workspace setting semantics, legacy compatibility default, owner/admin opt-out, and member-owned activation boundary.
- [腾讯 WorkBuddy 与 Helm CAIO Pro 内网协作设计 / Tencent WorkBuddy and Helm CAIO Pro LAN collaboration design](superpowers/specs/2026-07-23-workbuddy-caio-lan-collaboration-design.md) — CEO macOS 通过 LAN-only MCP Gateway 主动提问、读取 P1C canonical Portfolio、接收 typed prompt 并复核建议；设计已确认、实现未开始，不构成生产可用或外部执行授权
- [Helm CAIO Pro P1C 入口图 / Helm CAIO Pro P1C entry map](superpowers/specs/2026-07-23-caio-pro-p1c-entry-map.md) — 记录 canonical 10 题 Portfolio、CEO 选 0-3 题、现有 DecisionRecord 绑定与 OWNER-only 只读入口；本地参考实现已验证，WorkBuddy/Gateway、远程 mutation、部署与生产回执仍需下一层
- [QoderWork 一把手经营闭环 / QoderWork owner operating loop](product/HELM_QODERWORK_OWNER_LOOP.md) — Public Core 契约与默认关闭实现；不是设备凭证、runtime 激活或生产部署证明
- [Stage 1 一把手经营闭环 Runbook / Stage 1 owner operating loop runbook](operations/HELM_STAGE1_OWNER_LOOP_RUNBOOK.md)
- [经营信号首公里 15 分钟跑通 / Signal First Mile quickstart](product/HELM_SIGNAL_FIRST_MILE_QUICKSTART.md)
- [公开路线图 / Public roadmap](roadmap/HELM_PUBLIC_ROADMAP.md)

## 公开契约 / Public Contracts

- [数据风险审计摘要锚 / Data-risk audit digest anchor](contracts/audit-data-risk.contract.json) — 只固定跨仓审计模块与契约测试的公开安全版本及 SHA-256；不是源码镜像、敏感数据扫描结果、部署授权或运行时回执。
- [CAIO Pro FDE 跨仓接口 JSON Schema / CAIO Pro FDE cross-repo interface JSON Schema](contracts/caio-pro-fde-cross-repo-interface.v1.schema.json) — Pack 输入与私有执行结果投影的版本化、严格、有限长可移植合同；格式校验不授予权限，Core 仍须解析 workspace、Portfolio、证据快照与工作对象并独占 canonical ExecutionReceipt 写入。
- [公开升级说明 / Public upgrade notes](../prisma/upgrade-notes/README.md) / [English](../prisma/upgrade-notes/README.en.md) — 每个新增 Prisma 迁移附一份 `helm.upgrade-note/v1`：是否改已有表、算法与锁、回滚脚本、通用验证；`npm run check:upgrade-notes` 拦截缺失，只写通用 MySQL 事实，不是部署授权。
- [AI 推荐治理契约 / AI recommendation governance](product/HELM_AI_RECOMMENDATION_GOVERNANCE.md)
- [诊断与自动化证据层要求 / Diagnostic automation evidence layer requirements](product/HELM_DIAGNOSTIC_AUTOMATION_EVIDENCE_LAYER_REQUIREMENTS.md)
- [智能体化实施工程治理需求 / Agentic implementation engineering governance requirements](product/HELM_AGENTIC_GOVERNANCE_REQUIREMENTS.md)
- [工作包与主线治理需求 / Work Unit and mainline governance requirements](product/HELM_WORK_UNIT_MERGE_GOVERNANCE_REQUIREMENTS.md)
- [外部智能体输入 PRD / External agent intake PRD](product/HELM_EXTERNAL_AGENT_INTAKE_PRD.md)
- [独立用量证据与同事务核销 / Independent usage evidence](operations/LLM_TRUSTED_USAGE_EVIDENCE.md) — generic controlled HTTP、insert-only collector 与原账本同事务核验；仅合成协议，默认无生产 roots。
- [LLM spend charge contract v2](operations/LLM_SPEND_RESERVATION_CONTRACT.md) — maximum-charge/provenance state machine and candidate MySQL transaction adapter; authoritative pricing, gateway dispatch coupling, full charge-path coverage, and production activation remain separate prerequisites.
- [工作区用量去重与更正 / Scoped usage observations](operations/USAGE_OBSERVATION_IDEMPOTENCY.md) - opt-in logical operation identity and append-only correction, not invoicing or provider cost authority.
- [付款主体与范围绑定 / Billing payer accounts](operations/BILLING_PAYER_ACCOUNTS.md) - payer identity and one-active-binding scope contract, default billingMode off; no balance, charge or payment.
- [资金分录与余额投影 / Billing funds journal](operations/BILLING_FUNDS_JOURNAL.md) - append-only balanced fen journal, rebuildable projection and durable outbox; no payment entry, charge or route.
- [钱包充值订单与支付核验 / Billing wallet top-up orders](operations/BILLING_TOPUP_ORDERS.md) - wallet_topup orders, session create/read/verify/close routes (Alipay only), Alipay and WeChat Pay notify entries, a top-up page, and one verification entry crediting once; entries are on by default and fail closed until merchant configuration is complete; no merchant credential in this repository.
- [对公到账复核与钱包查询 / Billing bank receipts](operations/BILLING_BANK_RECEIPTS.md) - maker/checker corporate bank receipts posting `bank_topup`, platform finance grants and read-only wallet query; no bank import or UI.
- [价格版本与消费授权 / Billing price versions and spend grants](operations/BILLING_PRICE_GRANTS.md) - immutable price versions and default-off, version-bound spend grants; no reservation, charge or spend-grant route.
- [预算桶与预占 / Billing budget buckets and reservations](operations/BILLING_RESERVATIONS.md) - per grant day/month buckets, protocol-shaped reserve, settle-once charge posting, release and unknown holds (shadow never moves money); no route.
- [原单资金变动 / Settlement movements](operations/BILLING_RESERVATIONS.md#settlement-funds-movement--原单资金变动) - internal, order-specific grants, atomic wallet and credit snapshots, migration and rollback.
- [授信额度 / Billing credit facilities](operations/BILLING_CREDIT_FACILITIES.md) - maker/checker credit lines per payer, default 0, balanced shortfall credit draws for S3-b; no batch issuance, repayment or route.
- [平台计费运营操作 / Billing platform operations](operations/BILLING_PLATFORM_OPERATIONS.md) - maker/checker CLI to onboard a workspace payer, change billingMode (CAS, gated switch to enforce), publish prices and open spend grants; dry run, list and plan sha, resumable; plus a default-off page to submit and review approved prices.
- [个人分段预付 / Consumer prepaid windows](../lib/billing/prepaid/README.md) - disabled owner wallet and server candidate for signed top-up destinations, scheduled holds, replay, terminal refusals, allocation and aggregate settlement.
- [消费授权换新 / Spend grant renewals](../lib/billing/renewals/README.md) - reader rollout gate, separate maker and checker, contiguous price and grant windows, shared limits and original reservation lookup.
- [LLM 智能深化 v1 / LLM intelligence deepening v1](product/HELM_LLM_INTELLIGENCE_DEEPENING_V1.md)
- [LLM 智能深化 v2 / LLM intelligence deepening v2](product/HELM_LLM_INTELLIGENCE_DEEPENING_V2.md)
- [LLM 智能深化 v3 / LLM intelligence deepening v3](product/HELM_LLM_INTELLIGENCE_DEEPENING_V3.md)
- [受治理智能运行时 v4 / Governed intelligence runtime v4](product/HELM_GOVERNED_INTELLIGENCE_RUNTIME.md)
- [开源与商业边界 / Open source and commercial boundary](product/HELM_OPEN_SOURCE_COMMERCIAL_BOUNDARY_PLAN.md)
- [公开商业叙事需求 / Public business narrative requirements](product/HELM_PUBLIC_BUSINESS_NARRATIVE_REQUIREMENTS.md)
- [Trust Center 需求 / Trust Center requirements](product/HELM_TRUST_CENTER_REQUIREMENTS.md)
- [AI 精选货架上架契约 / AI Shelf listing contract](product/HELM_AI_SHELF_LISTING_CONTRACT.md)
- [Trust Center / AI Shelf public-safe fixture](product/fixtures/ai-shelf-trust-center-contract.fixture.json) — synthetic contract only; not legal advice, certification, reseller authorization, customer deployment, or production receipt.
- [开源与 Cloud trial 发布姿态 / Open source and cloud trial launch posture](product/HELM_OPEN_SOURCE_AND_CLOUD_TRIAL_LAUNCH_PLAN_V1.md)
- [发布现实对齐 / Release reality alignment](product/HELM_RELEASE_REALITY_ALIGNMENT.md)
- [认证生态清单 / Certified ecosystem checklist](product/HELM_CERTIFIED_ECOSYSTEM_CHECKLIST.md)
- [权限策略契约 / Permission policy contract](product/HELM_PERMISSION_POLICY_CONTRACT.md)
- [权限策略实施计划 / Permission policy implementation plan](product/HELM_PERMISSION_POLICY_IMPLEMENTATION_PLAN.md)
- [交付工程师黄金路径要求 / Delivery engineer Golden Path requirements](product/HELM_DELIVERY_ENGINEER_GOLDEN_PATH_REQUIREMENTS.md)
- [交付工程师初始化诊断要求 / Delivery engineer setup diagnostic requirements](product/HELM_DELIVERY_ENGINEER_SETUP_DIAGNOSTIC_REQUIREMENTS.md)
- [数据接入体验 / Data intake experience](product/HELM_DATA_INTAKE_EXPERIENCE.md)
- [Stage 1 一把手经营闭环方法 / Stage 1 owner operating loop method](product/HELM_STAGE1_OWNER_LOOP_METHOD.md) — owner-authorized、read-only 到 review-first 的公共参考切片；不是生产连接器或自治授权
- [Helm CAIO Pro 产品与实施需求 / Helm CAIO Pro product and implementation requirements](product/HELM_CAIO_PRO_IMPLEMENTATION_REQUIREMENTS.md) — 全资产目录、逐源只读授权、G0、10 题/选 0-3 题、模型出域和员工同意边界
- [默认经营工作区重构蓝图 / Default operating workspace refactor blueprint](product/HELM_DEFAULT_OPERATING_WORKSPACE_REFACTOR_BLUEPRINT.md) — design-only 设计蓝图；不是实现、API freeze、路由删除批准或执行授权
- [Solution extension 协议 / Solution extension protocol](product/HELM_SOLUTION_EXTENSION_PROTOCOL_V1.md) — 含登录组织列表的展示名称扩展、外部成员登录落地优先级与服务端页面边界。
- [扩展目录与命名协议 / Extension directory and naming protocol](product/HELM_MULTI_TENANT_EXTENSION_DIRECTORY_AND_NAMING_PROTOCOL_V1.md)
- [经营信号首公里方法 / Signal First Mile method](product/HELM_SIGNAL_FIRST_MILE_METHOD.md)
- [经营信号首公里 quickstart / Signal First Mile quickstart](product/HELM_SIGNAL_FIRST_MILE_QUICKSTART.md)
- [经营智能 Harness 要求 / Operating Harness requirements](product/HELM_OPERATING_HARNESS_REQUIREMENTS.md)
- [经营智能 Harness P3 数据门控计划 / Operating Harness P3 data-gated plan](product/HELM_OPERATING_HARNESS_P3_DATA_GATED_PLAN.md)
- [企业经营上下文模型 / Enterprise Operating Context Model](product/HELM_ENTERPRISE_OPERATING_CONTEXT_MODEL.md) — P3a public deterministic read model；readiness 仍为 `not_ready`，不代表模型优势、生产 runtime 或企业世界模型成立
- [运营信号流图要求 / Operating signal flow map requirements](product/HELM_OPERATING_SIGNAL_FLOW_MAP_REQUIREMENTS.md)
- [专家能力反馈闭环 / Expert capability feedback loop](product/HELM_EXPERT_CAPABILITY_FEEDBACK_LOOP.md)
- [自身租户运营 Runbook / Self-tenant operating runbook](product/HELM_SELF_TENANT_OPERATING_RUNBOOK.md) — minimal-live 自用范围由 founder 决策与 gate 回执定义；不是客户部署指南或探测器启用说明

## 贡献与运营 / Contribution And Operations

- [集成模板 / Integration template](integrations/INTEGRATION_TEMPLATE.md)
- [Helm CAIO Pro 实施主计划 / Helm CAIO Pro implementation plan](_planning/HELM_CAIO_PRO_IMPLEMENTATION_PLAN.md)
- [Helm CAIO Pro FDE 现场经营闭环项目 / Helm CAIO Pro FDE site operating-loop project](_planning/HELM_CAIO_PRO_FDE_SITE_OPERATING_LOOP_PROJECT.md) — `active / Wave 1A implementation candidate`；GAP-1/2 已形成 repo-level 生产协调路径，GAP-3、package-ready 批准、组合、部署、owner 授权与经营价值仍需各自证据
- [公开双语化计划 / Public bilingualization plan](./_planning/HELM_PUBLIC_BILINGUALIZATION_PLAN.md)
- [开源运营模型 / Open source operating model](operations/HELM_PUBLIC_OPEN_SOURCE_OPERATING_MODEL_2026-06-02.md)
- [公开试点作业手册 / Public trial runbook](pilot/PUBLIC_TRIAL_RUNBOOK.md)
- [公开试点数据政策 / Public trial data policy](legal/HELM_PUBLIC_TRIAL_DATA_POLICY_V1.md)
- [试点响应与值守姿态 / Trial response and on-call posture](operations/ON_CALL_AND_RESPONSE_SLA.md)
- [公开发布节奏作业手册 / Public release train runbook](operations/HELM_PUBLIC_RELEASE_TRAIN_RUNBOOK.md)
- [Stage 1 一把手经营闭环 Runbook / Stage 1 owner operating loop runbook](operations/HELM_STAGE1_OWNER_LOOP_RUNBOOK.md)
- [公开维护者状态基线 / Public maintainer status baseline](operations/HELM_PUBLIC_MAINTAINER_STATUS_2026-06-02.md)
- [开源增长 7 日运营计划 / Open source growth 7-day operating plan](operations/HELM_OPEN_SOURCE_GROWTH_7_DAY_OPERATING_PLAN_2026-06-02.md)
- [OPC 周报包模板 / OPC weekly packet template](operations/HELM_OPC_WEEKLY_PACKET_TEMPLATE.md)
- [发布就绪回执清单 / Release readiness receipt checklist](operations/RELEASE_READINESS_RECEIPT_CHECKLIST.md)
- [部署能力独立开关 / Deployment capability gates](operations/HELM_DEPLOYMENT_CAPABILITY_GATES.md) — LLM、outbound voice ASR、工程 cron、signal runtime、DingTalk sync/bridge、外发、自动客户外呼、短信与财务各自独立；`true` 不替代授权、同意、provider 配置或其他必要 gate。
- [登录页构建样式入口 / Sign-in build-time appearance](getting-started.md#deployment_entry可选部署入口) · [English](getting-started.en.md#deployment_entry-optional-deployment-entry) — 固定静态 CSS 目标、空默认样式、稳定 scope 与部署名称标题；无新增运行时配置键。
- [中国访问性与证据路由包 / China accessibility and evidence routing packet](operations/HELM_CHINA_ACCESSIBILITY_AND_EVIDENCE_ROUTING_2026-06-02.md)
- [Agent 工作入口 / Agent working entry](codex/README.md)
- [状态真值表 / Status truth table](STATUS.md)

## 已选公开验证回执 / Selected Public Validation Receipts

- [AI-native enterprise AI artifact templates closeout](reviews/HELM_AI_NATIVE_B2B_ARTIFACT_TEMPLATES_CLOSEOUT.md)
- [D2 Docker fresh-clone smoke 回执 / D2 Docker fresh-clone smoke receipt](reviews/HELM_DELIVERY_ENGINEER_D2_SMOKE_2026-06-01.md)
- [Node fresh-clone smoke 回执 / Node fresh-clone smoke receipt](reviews/HELM_DELIVERY_ENGINEER_NODE_FRESH_CLONE_SMOKE_2026-06-01.md)
- [权限管理研究 / Permission management research](reviews/HELM_PERMISSION_MANAGEMENT_RESEARCH_2026-06-08.md)
- [自身租户最小活体 gate 回执 / Self-tenant minimal-live gate receipt](reviews/HELM_SELF_TENANT_MINIMAL_LIVE_GATE_RECEIPT_2026-07-05.md) — 配套 [founder 决策记录](_planning/HELM_SELF_TENANT_MINIMAL_LIVE_FOUNDER_DECISION_2026-07-05.md)；只授权标准 review-first 界面的最小活体自用

## 不属于本公开文档面 / Not In This Public Docs Surface

- 客户专属 overlay / Customer-specific overlays
- 商业 Pack 实现细节 / Commercial Pack implementation details
- 私有 review packet 与源仓大范围 closeout report / Private review packets and broad source-repo closeout reports
- 投资人、销售与私有 GTM 材料 / Investor, sales, and private GTM materials
- 密钥修复回执与私有部署证据 / Secret remediation receipts and private deployment evidence

这些材料属于私有仓库或私有 issue / PR 记录，不属于 `helm-public`。

Those materials belong in private repositories or private issue / PR records,
not in `helm-public`.

- [CAIO governed read extension](product/CAIO_GOVERNED_READ_EXTENSION.md) — explicit, default-off read composition; deployment identity and source ports required.
- [CAIO 运营关注事项页面 / attention pages](product/HELM_CAIO_ATTENTION_PAGES.md) — 默认关闭；页面只经授权 loader 读取，确认、处置、复核由真人完成。Default-off; reads only through the authorized loader.
- [CAIO 目标台账 / goal ledger](product/HELM_CAIO_GOAL_LEDGER.md) / [English](product/HELM_CAIO_GOAL_LEDGER.en.md) — 已成形但仍需下一层：Core 已合入每工作区只追加的哈希链目标记录，OWNER 受控命令写入、读出全链重验；尚无控制台页面和下游调用方，未在任何工作区启用；不派发、不存达标线取值、无个人排名。Formed but needs the next layer: the Core code is merged, with no console page or downstream caller yet and no workspace enabled; no dispatch, no threshold values, no per-person ranking.
- [成员个人邮箱同步 / member mail sync](product/HELM_MEMBER_MAIL.md) / [English](product/HELM_MEMBER_MAIL.en.md) — 默认关闭的 1 期：成员用专用密码接入本人邮箱，工作进程只读同步收件箱和已发送；任何人看不到别人的个人邮箱；断开后 24 小时内删光；不发信、不调模型。Default-off phase 1: members connect their own mailbox with an app password and a worker syncs the inbox and sent folder read-only; nobody sees another member's mail; erased within 24 hours of disconnect; no sending, no model calls.

LLM 预算交付请核对 [签名金额元数据注册与原子预约边界](operations/LLM_SPEND_RESERVATION_CONTRACT.md)：默认无发行记录且收费权威未启用；本地合成验证不证明真实定价、用量或生产限额。

- [可信公共入口 / Trusted public origin](security/TRUSTED_PUBLIC_ORIGIN.md) — 邀请与 demo 链接的 canonical `APP_URL` 配置及失败关闭行为 / Canonical origin configuration and fail-closed invitation/demo links.

- 组织治理支持包 / Organization governance support pack. Open Settings → Permissions → Governance support pack and sessions. The authorized download displays a copyable audit reference from the same response. The reference confirms server registration. File saving is handled by the browser. Refresh the settings tab if the active workspace changed in another tab. The separately enabled operator-terminal GET routes `guide` and `receipt` under `/api/settings/org-admin/support-pack/` require the `platform.support-pack.export-guide` and `platform.support-pack.export-receipt` scopes, respectively. They give the settings path and verify the caller’s own audit reference. / 打开设置 → 权限 → 组织治理支持包与认证会话。有导出权的成员点击后可复制同一响应返回的审计引用。引用确认服务端已登记导出，文件由浏览器保存。若已在另一标签页切换工作区，请刷新设置页。操作终端可单独启用引导和本人审计回执查验。

- 本人终端会话 / Personal terminal sessions. Members can select an existing session in Settings → AI access, confirm ending that session, and find its receipt there while the business-action channel is closed. The approval is retained. Terminal receipt lookup requires an enabled channel and an active session with the receipt scope. / 通道关闭时，成员可在「设置 → AI 工具接入」选择已有的本人会话、逐单确认结束并找回回执。原批准保留。终端查回执需通道开启，并使用有效且具回执权限的会话。

- 阻碍和承诺状态 / Blocker and commitment status. Authorized workspace owners, administrators, operators and reviewers can read the current revision and request a status change or blocker resolution. Confirm the exact request on the signed-in website. The dedicated service records the change, event and receipt together. If the outcome is unclear, look up the original operation. A pending background refresh requires separate verification. / 有相应权限的工作区所有者、管理员、运营和复核人可以读取当前版本，申请调整阻碍或承诺状态，或解决阻碍。本人在已登录网页核对并确认。专用服务一并记录变更、事件和回执。结果不明时按原操作号查验。后台刷新待核时请单独核实。

通用资源预留的纯协议见 [Core SDK 合同](contracts/helm-core-sdk.contract.json) 中 `resource-reservation-contract`；仅规范化与存储端口义务，不提供数据库原子性、身份认证或生产准入。

The resource reservation SDK contract defines canonical demand and atomic store obligations only; it supplies no database atomicity, identity authentication or runtime admission.

版本化 server startup 的固定准入、等待屏障与超时边界见[可信用量组合](operations/LLM_TRUSTED_USAGE_EVIDENCE.md)；公开默认保留 legacy，未发行收费安装许可。 Versioned server startup supplies source admission and an awaited barrier, not payment authority.

<!-- CI cost-control boundary -->
CI / D2 Docker Smoke 仅取消同一 PR 的过期运行；所有重跑（包括旧 PR SHA）、push 和手动运行保持独立。所有现有检查与触发范围不变。
CI / D2 Docker Smoke cancel superseded runs of the same PR only; all reruns (including old PR SHAs), push and manual runs remain isolated. Existing checks and trigger coverage are unchanged.
验证 / Verify: `node scripts/check-pr-ci-concurrency.mjs`（由 CI Repo Guards 执行 / run by CI Repo Guards）。节省金额须以后续账单验证 / Savings require subsequent billing evidence.
