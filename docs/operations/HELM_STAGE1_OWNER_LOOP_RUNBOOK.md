---
status: active / reference-runbook
owner: helm-core
created: 2026-07-18
review_after: 2026-08-18
public_safety: Public-safe reference runbook. Use synthetic data unless a separately governed private deployment authorizes real sources.
---

# Helm Stage 1 一把手经营闭环 Runbook

> **语言 / Language**：中文主文本 + English reference

## 1. 用途与边界

本 Runbook 用于验证 Helm Public Core 的 Stage 1 参考闭环：授权、只读观察、决策、派工、
执行回执、独立验收、结果评估和候选记忆。

默认只允许 public-safe 合成数据。真实客户来源、凭据、政策和部署必须在私有 Overlay 与
Control Plane 中另行授权。运行本 Runbook 不会授权自动外发、自动承诺或生产写入。

## 2. 角色

| 角色           | 职责                                   | 禁止事项                     |
| -------------- | -------------------------------------- | ---------------------------- |
| 一把手 / OWNER | 授权观察、确认决策、确定治理边界       | 不以总授权替代逐类动作授权   |
| 来源 owner     | 确认只读访问、时效 SLA、撤销与保留规则 | 不把原始凭据写入 Core 数据库 |
| 执行者         | 按 Work Packet 执行并提交结构化回执    | 不验收自己的高风险任务       |
| 验收者         | 核对结果和证据，确认或拒绝回执         | 不以“已处理”自由文本代替证据 |
| FDE / Builder  | 配置、排障、补契约与评测               | 不绕过 owner gate 或部署授权 |

## 3. 前置条件

- 使用独立开发工作区或 public-safe 合成工作区。
- 数据库 schema 已应用 `20260718080000_stage1_owner_loop` 迁移。
- 工作区有一个真实 `WorkspaceRole.OWNER` 用户。
- 所有来源均能以只读方式访问，凭据只保存于密钥管理器。
- 明确执行者与验收者，尤其是高风险事项。
- 不使用真实客户名、人员数据、私有域名、内网地址或生产凭据作为测试数据。

## 4. 验证顺序

### 4.1 静态与单元验证

```bash
npm run check:stage1-owner-loop
npm run typecheck
npm run check:boundaries
```

专项门只证明仓库中的契约、持久化、Dashboard 接入、测试和文档引用保持一致；它不是
生产连接器、客户部署或发布批准。

### 4.2 隔离数据库验证

必须使用一次性空库；不得重置共享数据库或生产数据库。

```bash
DATABASE_URL='<isolated-empty-database-url>' npx tsx prisma/setup-db.ts prepare
DATABASE_URL='<isolated-empty-database-url>' \
STAGE1_OWNER_LOOP_DATABASE_URL='<isolated-empty-database-url>' \
npx vitest run lib/stage1-owner-loop/stage1-owner-loop.mysql.test.ts
```

验收：所有迁移可从空库重放，并发用例只能生成一个授权运行、一个 Work Packet、一个
有效验收结果和一个候选记忆。该步骤是本地隔离数据库验证，不是 CI 或 release gate；
回执必须记录所用一次性库、测试数量和退出码，但不得记录凭据。

## 5. 运行流程

### 5.1 建立观察授权计划

调用 `createEnterpriseObservationProgram`，提交：

- 工作区、目的、范围和数据类别。
- 开始、失效时间与保留天数。
- 授权引用。
- actor 身份和审计说明。

检查：计划初始为 `DRAFT`，期限、保留范围和引用均有效。

### 5.2 激活计划

由 OWNER 调用 `activateEnterpriseObservationProgram`。激活前复核：

- 授权仍有效。
- 目的和范围没有扩大。
- 撤销路径和保留规则可执行。
- 来源访问模式均为只读。

### 5.3 登记来源

调用 `registerObservationSource`。新来源必须绑定已经完成分类和限时授权的
`DataAssetCatalogEntry`；当前授权回执必须真实存在。`secretRef` 必须是密钥管理器引用，
不得传原始密钥。

每个来源至少定义：

- 稳定的 `sourceKey` 和来源类别。
- access mode。
- 来源 owner。
- freshness SLA。
- sensitivity 和 retention。
- 与计划一致的 authorization reference。

并发登记相同来源必须幂等；内容不同则返回冲突，而不是覆盖旧登记。

### 5.4 开始和完成观察

调用 `beginObservationSourceRun` 时传入非空、规范化的 `executionKey`。Catalog 来源会先
原子认领当前资产授权、连接状态和版本，再认领观察计划授权版本。资产授权撤销、连接失效、
计划撤销或期限失效后，开始新运行必须失败。

`catalog_asset_claim_lost` 表示观察开始与新的资产治理回执并发，服务会失败关闭且不会把它
当作数据库死锁自动重试。调用方必须重新读取资产目录、授权与连接回执；只有治理真值仍允许
观察时，才可使用同一个 `executionKey` 重试。禁止在不了解最新授权状态时循环重试。

调用 `completeObservationSourceRun` 时提交：

- `observedAt` 和观察窗口。
- `summaryHash`。
- completeness 和 freshness。
- success / partial / failure / unknown。
- evidence refs 与结构化错误代码。

终态运行不可被重试覆盖。相同内容重放幂等，不同内容必须冲突。

### 5.5 形成证据化决策

先构造符合 `DecisionObject` 的输入，再调用 `recordStage1DecisionRecord`。最低门槛：

- 至少一个 knowledge ref 和 evidence ref。
- facts / inferences / unknowns 分离。
- 备选方案、风险、owner gate 和回滚路径明确。
- `allowedActionLevel` 不能超过证据校验结果。

证据不足时保留 `DRAFT`；满足门槛才进入 `EVIDENCE_READY`。

### 5.6 一把手确认

OWNER 调用 `confirmStage1DecisionRecord` 并提交明确结论。检查：

- 决策没有过期。
- owner 身份真实且具备治理权限。
- 结论非空。
- 并发确认只保留一个有效状态转移。

### 5.7 派发 Work Packet

构造 `OwnerCommandDraft`，调用 `dispatchStage1DecisionWorkPacket`。AI 可以预填字段，但
OWNER 至少要核对 owner 和验收标准。

检查：

- decision ref 与工作区一致。
- 截止时间、失效条件、证据要求和升级 owner 明确。
- 工具与外部副作用是封闭列表。
- Public 默认 review-first，不带自动外部执行。
- 同一决策并发派发只生成一个 `DecisionWorkPacketClaim` 和 ActionItem。

### 5.8 执行、拒绝或阻断

继续使用治理动作链：

- 执行：`executeActionItem`
- 拒绝：`rejectApprovalTask`，必须有结构化拒绝原因
- 阻断：`blockApprovedAction`

关闭动作会生成 `ExecutionReceipt`。如果回执写入失败，必须保留可诊断错误，不能把任务
展示为已形成可信结果。

### 5.9 独立验收

非执行者调用回执验收入口。高风险任务执行者与验收者必须分离。验收绑定最新回执内容；
回执变化后旧验收不再代表最新内容已验证。

检查：

- `verificationState=VERIFIED`
- `verifiedByUserId` 非空且不同于执行者
- evidence refs 可访问且与结果一致
- quality flags 没有被忽略

### 5.10 结果评估与记忆回流

按 canonical `ExecutionReceipt.outcome` 分流，不能把治理关闭与业务失败混写：

- `SUCCESS / PARTIAL_SUCCESS / FAILURE`：提交最终业务结果和 canonical
  `ObservationRun` 的 `outcomeRef`；其中 `PARTIAL_SUCCESS / FAILURE` 继续按业务未成功处理。
- `NOT_EXECUTED / REJECTED`：不提交业务结果或 `ObservationRun`，以
  `outcomeRef=null / result=unknown` 评估既有 DecisionRecord，保留 blocked/rejected 真值并
  形成 open owner-review supervision。不得伪造 FAILURE 或业务 Outcome ObservationRun。

T2a 只形成上述后端协调能力；approvals 的无执行入口接线属于后续 T2b，不能据此声明现场
UI 已可完成该流程。

成功标准：同一事务内出现：

1. DecisionRecord 变为 `EVALUATED`。
2. 一个 `OBSERVED` MemoryFact 候选。
3. 一条审计记录。

候选记忆不能自动晋升，也不能自动调整激励、政策或自动化等级。

## 6. Dashboard 验收

以 OWNER 登录 `/dashboard`：

- 可见“一把手经营闭环”。
- 来源健康按各自 freshness SLA 显示。
- 决策状态来自 DecisionRecord + Work Packet + ActionItem + Receipt 的确定性投影。
- 严重监督信号和缺失回执触发 attention posture。
- 页面明确“不执行、不外发、不产生承诺”。

以非 OWNER 登录：

- Stage 1 聚合查询在访问数据库前返回 `null`。
- 页面不渲染一把手经营闭环。

## 7. 故障处理

| 故障           | 处理                                     | 禁止                                  |
| -------------- | ---------------------------------------- | ------------------------------------- |
| 授权过期或撤销 | 停止新观察，保留历史回执                 | 不延长时间绕过重新授权                |
| 来源 stale     | 标记过时，降低回答置信度，通知来源 owner | 不用旧数据给高置信建议                |
| 来源 ERROR     | 保留错误代码，进入监督异常               | 不把连接失败记为无变化                |
| 证据冲突       | 同时展示冲突来源，要求 owner 判断        | 不静默选择更符合建议的来源            |
| 决策过期       | 标记 EXPIRED，重新收集证据               | 不复用旧 owner 结论                   |
| 并发派工冲突   | 读取唯一 claim，比较内容                 | 不创建第二条有效任务                  |
| 缺执行回执     | 标记 RECEIPT_MISSING，阻止结果学习       | 不以 ActionItem=EXECUTED 代替业务结果 |
| 未执行或已拒绝 | 保留 blocked/rejected，记录 open supervision | 不伪造 FAILURE 或业务 ObservationRun |
| 自验收         | 拒绝并审计                               | 不降低高风险职责分离门                |
| 评估冲突       | 保留第一份原子评估，要求人工复核         | 不覆盖已有候选记忆                    |

## 8. 撤销与回滚

### 授权撤销

调用 `revokeEnterpriseObservationProgram`，记录撤销人、原因和时间。撤销后新运行必须
fail closed；已完成回执不重写。

### 授权续期

调用 `renewEnterpriseObservationProgram`，由 ACTIVE 的工作区 OWNER 在计划到期之前原地延长 `expiresAt`。
调用方带上读到的 `authorizationVersion` 和 `expiresAt` 作比对，不一致即拒绝（`observation_conflict`，
重新读取后再决定）。新到期时间必须晚于当前值，且不超过续期时刻之后 3660 天；超过一年的续期在审计里
标 `longHorizon: true`。审计只存原因的长度，不存原文，原因里不要填个人信息。
计划 id、授权引用、范围和 `authorizationVersion` 都不变，已登记的来源继续挂在原计划下，已完成回执仍然
有效。撤销会把 `authorizationVersion` 加 1，而只有 ACTIVE 的计划能续期，所以可续的计划 version 恒为 1。

已到期的计划不能续期（`program_expired`，到期那一刻也算到期；按取到行锁之后的数据库时间判定，等锁期间到期的也拒绝），要新建计划；到期之后到新计划生效之前
的空档里，来源不能开跑（`outside_authorization_window`）。绑定在旧计划上的外部智能体连接也随之失效
（认证返回 `EXPIRED`，失败码 `OBSERVATION_PROGRAM_INACTIVE`），要在新计划下重新建立。已撤销的计划不能续期
（`program_not_active`）。两个基于同一读数的续期并发时只有一个成功，另一个报 `program_expiry_changed`。

入口：操作台和命令行 `npm run caio:governance-operator` 都用同名的 OWNER 写操作 `renewObservationProgram`，调用同一个
服务，权限相同。命令行默认只校验，带 `--apply` 才写；原因用 `--input-file=/dev/stdin` 从标准输入给出，不进命令行
参数；操作人由 `--actor-user-id` 声明，不是登录认证，只有服务内的成员复核约束它。

命令行 `npm run caio:governance-operator` 提供只读查询 `readObservationPrograms`：只有 ACTIVE 的工作区
OWNER 能读，不写审计，不接受 `--apply`；列出本工作区的计划（最多 50 条，到期时间晚的在前，到期时间相同按 id），
每条给出计划 id、`status`、`state`（`active`、`not_started`、`expired`、`revoked`、`inactive`）、`version`（即
`authorizationVersion`）和 `expiresAt`，已到期、已撤销的计划也列出。结果另带 `itemCount`（本次列出的条数）、
`totalCount`（本工作区计划总数）和 `truncated`（超过 50 条、有计划未列出时为 `true`）；超出上限时未列出的是
到期最早的那些。OWNER 读数（`observation.programs`）按同样的顺序列出每个计划的 id、状态、版本和到期时间。

命令行的输出格式和输出流：结果只写 stdout，默认是缩进的多行 JSON；机器读取请加 `--json`，每次输出一行稳定
的 JSON（`--template` 同样）。用法错误（退出码 2）、`input_invalid` 和 `unavailable`（退出码 1）也写
stdout，拒绝时带 `operation`（未登记的操作记为 `null`，不回显原值）和 `applied: false`。运行期间库自身的原始
输出被丢弃；stderr 只在生产环境放行数据库客户端的结构化类别事件（`{"event":"database_client_error","category":...}`），
不含任何取值，其他情况下 stderr 为空。`--help` 离线输出用法。较早的版本里运行结果是单行 JSON、错误写在
stderr；按旧格式解析的调用方要改成加 `--json` 并只读 stdout。

续期清单（按顺序，每步都在计划到期之前完成；括号里是失败时返回的码）：

1. 查当前状态：用 `readObservationPrograms` 或 OWNER 读数查计划的 id、`version` 和 `expiresAt`；在资产目录
   查数据资产授权的到期时间（`authorizationValidUntil`）；在连接列表查外部智能体连接的 `expiresAt`；在
   G0 状态读里查 G0 是否仍是 accepted。（`not_owner`、`observation_denied`）
2. 续数据资产授权：`recordCatalogAuthorization`，资产 version 加 1。（`catalog_conflict`：version 已变，
   重新读取；`catalog_rejected`：字段或阶段顺序不满足）
3. 用新的授权回执重录连接回执和初始化回执：`recordCatalogConnection`、`recordCatalogInitialization`，
   每步 version 再加 1。（`catalog_conflict`、`catalog_rejected`）
4. 重新评估 G0，由 CEO 受理：`recordInitializationAssessment`、`acceptInitializationGate`。资产 version
   变了，旧的 G0 会读成 stale，要重新评估。（`initialization_rejected`，例如评估过期要重新评估；
   `not_owner`）
5. 续计划：`renewObservationProgram`。（`observation_conflict`：重新读取后再试；`observation_denied`：
   计划已到期 `program_expired`，要新建计划，或已撤销 `program_not_active`、不存在 `program_not_found`、
   不是 OWNER `workspace_owner_required`；`observation_rejected`：没有延后 `renewal_must_extend_expiry`，
   或超过上限 `renewal_expiry_too_far`）
6. 轮换连接：`rotateQoderWorkConnection`，新令牌有效 30 天。（`NOT_FOUND`、`MANAGEMENT_FORBIDDEN`；
   过期未轮换的连接认证返回 `EXPIRED`）

数据资产授权和计划可能同一天到期。只续计划不够：资产授权过期后，来源开跑会报
`asset_authorization_window_inactive`，要第 2、3 步也做完才能继续。

外部智能体连接的令牌有效期固定为 30 天，续期计划不会延长它。计划即使续到十年，连接也要每月轮换一次
（十年约 120 次），否则认证返回 `EXPIRED`。

Renewal: an ACTIVE workspace OWNER calls `renewEnterpriseObservationProgram` before the program expires
to extend `expiresAt` in place. The caller passes the `authorizationVersion` and `expiresAt` it read; a
mismatch is refused (`observation_conflict`; re-read before deciding). The new expiry must be later than
the current one and at most 3660 days after the renewal; a renewal more than a year ahead is marked
`longHorizon: true` in the audit. The audit keeps only the reason's length, not the text, so
the reason must not carry personal information. The program id, authorization ref, scope and
`authorizationVersion` are unchanged, so registered sources stay bound and completed receipts stay valid.
Revocation bumps `authorizationVersion` and only an ACTIVE program can be renewed, so a renewable
program always has version 1.

An expired program cannot be renewed (`program_expired`, including at the instant of expiry, judged by
database time read after the row lock, so one that expires during the lock wait is refused too); create a
new program instead. In the gap between expiry and a new program, no source run starts
(`outside_authorization_window`). External agent connections bound to the old program stop
authenticating as well (`EXPIRED`, failure code `OBSERVATION_PROGRAM_INACTIVE`) and are set up again
under the new program. A revoked program cannot be renewed (`program_not_active`). Of two concurrent
renewals read from the same state one lands and the other gets `program_expiry_changed`.

Entry points: the console and the command line (`npm run caio:governance-operator`) both use the OWNER
write `renewObservationProgram`, which calls the same service with the same authority. The command line
validates only unless `--apply` is given; pass the reason on stdin with `--input-file=/dev/stdin`, never
in the arguments. Its actor is declared with `--actor-user-id`, not authenticated; only the service's
membership re-check constrains it.

The command line (`npm run caio:governance-operator`) offers the read-only query
`readObservationPrograms`: ACTIVE workspace OWNER only, no audit written, `--apply` refused. It lists the
workspace's programs (at most 50, latest expiry first, ties by id) with each program's id, `status`, `state`
(`active`, `not_started`, `expired`, `revoked`, `inactive`), `version` (the `authorizationVersion`) and
`expiresAt`; expired and revoked programs are included. The result also carries `itemCount` (rows listed),
`totalCount` (programs in the workspace) and `truncated` (`true` when more than 50 exist and some are not
listed); past the limit, the programs left out are the earliest to expire. The OWNER readout
(`observation.programs`) lists the same id, status, version and expiry for every program, in the same order.

Output format and streams: results go to stdout only, as indented multi-line JSON by default; for
machine reading pass `--json`, which prints one stable JSON line (also for `--template`). Usage errors
(exit 2), `input_invalid` and `unavailable` (exit 1) also go to stdout, and a refusal carries `operation`
(`null` when the name is not registered, never echoing it) and `applied: false`. Raw library output is
discarded while an operation runs; stderr carries only the database client's structured category event
(`{"event":"database_client_error","category":...}`, production only), which names no value, and is
otherwise empty. `--help` prints usage offline. Earlier versions printed a run result as one JSON line
and errors on stderr; a caller parsing that format should pass `--json` and read stdout only.

Renewal checklist, in order, each step before the program expires (the code returned on failure in
brackets):

1. Read the current state: the program's id, `version` and `expiresAt` from `readObservationPrograms` or
   the OWNER readout; the data asset authorization's expiry (`authorizationValidUntil`) in the asset
   catalog; each external agent connection's `expiresAt` in the connection list; whether G0 still reads
   accepted. (`not_owner`, `observation_denied`)
2. Renew the data asset authorization with `recordCatalogAuthorization`; the asset version goes up by one.
   (`catalog_conflict`: the version changed, re-read; `catalog_rejected`: fields or stage order not met)
3. Record the connection receipt and the initialization receipt again against the new authorization
   receipt: `recordCatalogConnection`, `recordCatalogInitialization`; each bumps the version again.
   (`catalog_conflict`, `catalog_rejected`)
4. Re-assess G0 and have the CEO accept it: `recordInitializationAssessment`,
   `acceptInitializationGate`. The asset version changed, so the old G0 reads stale until re-assessed.
   (`initialization_rejected`, for example when the assessment must be redone; `not_owner`)
5. Renew the program: `renewObservationProgram`. (`observation_conflict`: re-read, then retry;
   `observation_denied`: expired `program_expired`, so create a new program, or revoked
   `program_not_active`, missing `program_not_found`, not the owner `workspace_owner_required`;
   `observation_rejected`: not later `renewal_must_extend_expiry`, or past the cap
   `renewal_expiry_too_far`)
6. Rotate the connections: `rotateQoderWorkConnection`; the new token is valid for 30 days.
   (`NOT_FOUND`, `MANAGEMENT_FORBIDDEN`; a connection left to expire authenticates with `EXPIRED`)

The data asset authorization and the program can expire on the same day. Renewing only the program is
not enough: once the asset authorization lapsed, a source run reports
`asset_authorization_window_inactive` until steps 2 and 3 are done.

An external agent connection token is valid for a fixed 30 days and renewing the program does not extend
it. Even with a program renewed for ten years, each connection is rotated every month (about 120 times
over ten years), or it authenticates with `EXPIRED`.

### 资产盘点确认与撤回（命令行）

命令行 `npm run caio:governance-operator` 提供与操作台同名、同权的两个写操作：`confirmCatalogInventory`（已盘点 →
已确认）和 `withdrawCatalogInventoryConfirmation`（已确认 → 已盘点）。每次一条资产；输入为 `assetId`、
`expectedVersion`（先用 `readAssetInventoryConfirmation` 读出）、`reason` 和至少一条 `evidenceRefs`。只有 ACTIVE 的
工作区 OWNER 能写，服务在写事务内复核；资产 version 不变，审计只记原因长度和证据引用的个数与摘要。默认只校验，带
`--apply` 才写。原因不要写个人信息，并从标准输入给出，不放进参数：

```bash
npm run caio:governance-operator -- --operation=confirmCatalogInventory --workspace-id=<id> \
  --actor-user-id=<owner-user-id> --input-file=/dev/stdin --apply --json < confirm-input.json
```

拒绝只回闭集码：`not_owner`、`input_invalid`、`not_found`（含其他工作区的资产）、`forbidden`、`already_confirmed`、
`not_confirmed`、`not_inventoried`（含已排除的资产）、`version_conflict`、`unavailable`，不回显输入。操作人由
`--actor-user-id` 声明，不是登录认证；只有服务内的成员复核约束它，所以命令行只交给有库访问权限的受控操作员。

The command line (`npm run caio:governance-operator`) offers the console's two writes under the same names
and with the same authority: `confirmCatalogInventory` (inventoried to confirmed) and
`withdrawCatalogInventoryConfirmation` (confirmed to inventoried). One asset per call; the input is
`assetId`, `expectedVersion` (read it first with `readAssetInventoryConfirmation`), `reason` and at least one
`evidenceRefs` entry. Only an ACTIVE workspace OWNER may write, re-checked by the service inside the write
transaction; the asset version does not change, and the audit keeps only the reason's length and the evidence
refs' count and digest. Without `--apply` it only validates. Keep personal information out of the reason and
pass it on stdin, not in the arguments (`--input-file=/dev/stdin`, as above). Refusals are closed codes only
(`not_owner`, `input_invalid`, `not_found` including another workspace's asset, `forbidden`,
`already_confirmed`, `not_confirmed`, `not_inventoried` including an excluded asset, `version_conflict`,
`unavailable`) and never echo the input. The actor is declared with `--actor-user-id`, not authenticated; only
the service's membership re-check constrains it, so the CLI is for controlled operators with database access.

### 应用回滚

- Dashboard 读侧可独立回滚，不改变持久化真值。
- 新表和字段为增量迁移；回滚应用时保留数据，除非 owner 单独批准数据迁移。
- 不修改已签名、已哈希或已验收历史回执。

## 9. 最终验收清单

- [ ] OWNER 授权有目的、范围、期限、保留和撤销路径。
- [ ] 所有来源为只读模式且只保存 secret reference。
- [ ] 撤销与新运行竞态只有一个赢家。
- [ ] 过期、冲突和无证据问题降级或拒答。
- [ ] 并发确认只产生一个 Work Packet。
- [ ] 高风险执行者不能验收自己的回执。
- [ ] REJECTED / BLOCKED / EXPIRED 有结构化原因或条件。
- [ ] 没有回执时不宣称完成。
- [ ] 评估只写 `OBSERVED` 候选记忆。
- [ ] Public 默认没有自动外部副作用。
- [ ] 非 OWNER 无法读取 CEO 聚合。
- [ ] `docs/STATUS.md` 没有提前宣称生产成立。

## 附：Helm CAIO 展示核对

验收界面时同时核对：标题区显示 `Helm CAIO｜一号位 AI 经营中枢`；治理
状态条显示"直属并只向 CEO 汇报 · 当前为只读、复核优先"、五阶段成熟度
（Observe 已成形；Orchestrate 为路线图且默认关闭；Authorized Execute 为路线图、未授权、默认关闭且不构成执行许可）与
"CAIO 为产品角色定义，不是法定高管身份，也不改变权限"。该状态条为只读
展示，不引入任何按钮、写入口或权限变化；非 OWNER 仍不可见本面板。


## English Reference

Run this reference flow only in an isolated, public-safe workspace unless a
private deployment separately authorizes real sources. The sequence is owner
authorization, read-only source observation, evidence-bound decision, owner
confirmation, governed work packet, structured receipt, independent
verification, decision evaluation, and candidate-memory backflow. Revocation,
missing evidence, cross-workspace references, self-verification, and absent
external receipts fail closed. This runbook does not authorize production
connectors or autonomous external actions.
