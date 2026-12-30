---
status: formed-needs-next-layer
owner: helm-core
public_safety: Server library and synthetic data only.
---

# 预付资金准入 / Prepaid admission

[服务端入口 / Server entry](./index.ts) ·
[类型与校验 / Types and validation](./contract.ts) ·
[既有预占规则 / Reservation rules](../../../docs/operations/BILLING_RESERVATIONS.md) ·
[正式价 / Approved prices](../../../docs/operations/BILLING_PRICE_GRANTS.md)

`billing-prepaid-admission/v1` 是独立的服务端候选接口。仅首次成功预占返回一次资金核准凭证。
调用方必须在服务端保证同一业务只执行一次，并独立核对业务权限、执行上限和计价时点。
凭证仅供本次请求的可信调用栈使用。不得将客户端回传的对象用作授权，不提供公开路由或开关。

This server-only candidate issues a funding receipt only after the initial hold commits.
The host must enforce one execution per operation, the covered quantity, the pricing deadline and all business permissions.
A client cannot present this object as a bearer credential. There is no route or automatic execution.

## 分段预付候选 / Consumer window candidate

默认关闭。仅在迁移完毕的隔离合成部署启用 `HELM_PERSONAL_WALLET_ENABLED=true`。
网页侧签发、展示和受理充值订单的进程使用同一 `HELM_PERSONAL_WALLET_TARGET_KEY`
（独立的 32 随机字节，小写十六进制）。独立执行进程不得持有该密钥。保留资金和充值渠道开关。
启用后企业余额入口也签发目标，禁止混跑旧版。缺密钥拒绝签发。
禁止记录会话、密钥或目标链接。停用前先停止新任务和新订单，核清在途、退役签发链接，再同步关闭各进程。

[本人钱包接口](../../../app/api/billing/v1/personal-wallet/route.ts)只读当前密码会话的本人工作区。
同源 POST JSON 仅接受 `{"action":"open"}` 或 `{"action":"topup"}`，后者返回签名充值页地址。
GET 仅接受 `limit`（1–50，默认 20）与上一页的 `cursor`，按开单时间倒序。
实扣、释放、充值和冻结由原流水和原单核对。游标绑定本人钱包，业务终态时间保留在 `occurredAt`。

[受信服务端](./owner-wallet.ts)的 `activateOwnerSpend` 仅接收服务端回调。
回调在同一事务锁验本人确认的原始授权和生效价，返回 `OwnerConsent` 或空。
消费授权的暂停或撤销调用 `stopOwnerSpend`，传原授权号、版本、动作和受信证据。充值不恢复授权。
只读服务调用 `readOwnerWalletForService` 时须在事务内独立认证、检查权限和工作区，拒绝时返回空。
合成验收先用原隔离计费套件准备经办与复核权限，再以相同隔离库运行
`OWNER_WALLET_MYSQL=1 npm run test -- lib/billing/prepaid/owner-wallet.mysql.test.ts`。

The isolated host defaults off. Enable the wallet flag explicitly. Share a dedicated random 32-byte
lowercase hex target key only among web processes that issue, display or accept top-up targets.
Keep it out of the execution process. Keep the payment gates and approved price checks. Use the real password cookie
for opening, signed top-up issuance and owner reads. Bind the service reader to independently verified standing.
Approval and withdrawal require server evidence. Drain pending usage and checkout links before rollback.

受信服务可在原事务中用[本人身份复核](../../auth/personal-service.ts)核对登录、唯一成员和终端授权。
设备仍须先核路由权限和有效席位。操作员的分类结果限当前事务使用一次。
复核失败或返回空值须拒绝操作。身份复核不签发消费授权。

Trusted services can [recheck owner and device standing](../../auth/personal-service.ts) in the original
transaction. Check the device route and active seat first. Consume an operator classification only once,
in that same transaction. Deny on error or missing identity. These reads cannot authorize spending.
Single-hold v1 remains separate. Neither API permits execution.

1. 可信宿主在事务内锁定权威工作区记录。`ConsumerPolicy.owner` 返回本人 ID，已核实的机构返回
   `null`，未知必须抛错。`authorize` 校验当前主体和完整命令。开户传 `kind=consumer`，
   `contractSubjectRef` 必须等于本人，绑定和治理使用同一个人工作区，要求在用、无范围限制的 OWNER。
   每位本人仅一个付款方，默认关闭。机构开户和绑定也要核实目标类型。
2. 在隔离库用不同的合成经办和复核主体开通影子模式、发布有截止时间的正式价格。
   本人依次创建和激活 `scheduled` 授权。沿用签发目标、页面、下单、支付验签、回调和查单。
   充值仍按一百元整数倍。到账后复核切到强制计费。禁止授信、透支、普通分录直充和事后补记。
   个人充值目标、下单和重放、查单与关单均要求本人仍为有效且无范围限制的 OWNER。
   支付核验在锁定原订单后签发一次性凭证，分录只能在同一事务中使用该凭证入账。
3. 调用 [prepaidWindow](./index.ts) 时传入数据库客户端、可信服务端授权器、动作和
   [WindowOrder](./window-transaction.ts)。`reserve` 使用段号 0 和空 `holdRef`。
   `renew` 递增段号，每段一个计量单位，沿用最初的 `holdRef`，每次使用新的 `requestId`。
   `lookup` 传原请求全文，不能按新付款方查旧单。
4. `WindowAuthority.authorize` 从可信原记录确定当前可访问的本人、工作区和付款方。
   `verify` 在付款方锁内锁定原始授权、动作和发送记录，独立还原完整请求及对应的授权版本、价格、
   计划、上限、执行阶段和最晚计价时间。暂停、撤销、待核、过期、不能限制用量时返回空。
   首段和续段各自核验硬预算，单次硬上限按整项累计。个人自设日限只拦首段。
   日累计含已结实扣和所有未结预占。余额扣除全部在途和结果未知的冻结才是可用金额。
   分段预占只接受换算后为整分的单位价格。例如 70/2 分可用，177/5 分返回
   `window_rate_unsupported`，不创建冻结。按段四舍五入可能低估整项费用。单笔预付规则不变。

| 返回 / Result | 处理 / Handling |
| --- | --- |
| `held` | 新冻结。保存首段 `holdRef` 和各段 `reservationId`。Only a committed new hold includes the funding snapshot. |
| `recorded` | 原单查询或重放。Read state only, never dispatch again. |
| `insufficient` | 仅在拒绝记录提交后返回 `closed=true`，回显原请求、本人及原因 `funds`、`daily_cap`、`hard_limit`。Only this attempt is closed. Existing holds stay intact. |
| `rejected` | 无权、输入冲突或证据不足。No proof of closure. |
| `unknown` | 连接中断或查不到原单。Keep the original request and use lookup only. Never reissue or release on timeout. |

Each workspace retains one immutable decision per request and per operation/stream segment. A new attempt on the
same segment is unsupported, even after a deposit. The host must independently authorize each scheduled step under
lock and retain the exact activation, operation and dispatch evidence. A personal daily cap blocks new starts only.
All holds count toward cash and hard limits. Retain the original grant, binding, meter, plan and price.
No automatic retries or separate per-segment settlement.
Window rates must divide exactly into whole fen per unit. Personal order access requires current owner authority.
Only the verifying transaction can redeem its one-use payment receipt.

**升级和退出 / Upgrade and rollback**

先应用 [只追加的 SQL 迁移](../../../prisma/migrations/20261228100000_billing_prepaid_windows/migration.sql)，
核对两个保留触发器及 SELECT、INSERT 权限。旧服务必须先退出写入。
[合成用例](../topup/alipay-topup.mysql.test.ts) 在真实数据库中验证重复通知、切换身份、并发续占、丢失响应及终拒重放。
只有空安装可在停止写入后执行[回退脚本](../../../prisma/rollback/20261228_rollback_billing_prepaid_windows.sql)。
有账户或凭证时保留数据，停新单并向前修复。整项统一计价、多笔核销、差额、异常恢复、跨日重核与实际身份联验完成前保持关闭。
Apply the SQL migration before code. Verify retention and writer privileges. Drain older writers.
Rollback is restricted to empty installations. Preserve all evidence and fix forward otherwise.
Keep the integration disconnected pending complete resolution, reconciliation and recovery.

## 整项核销与查证 / Window resolution

服务端候选默认关闭。先排空旧写端，确认旧分段预占已核清。旧尝试缺少启动依据时不能补造凭证或重发。
按顺序应用分段迁移和[核销迁移](../../../prisma/migrations/20261229120000_billing_prepaid_resolution/migration.sql)。
检查事件表的两条保留触发器、唯一键、日月预算及身份来源。写端对事件和尝试只读及追加，
对范围锁表需 SELECT、INSERT、UPDATE。资金变动快照仍仅 INSERT。旧企业写端无需个人表权限。
停写并核对账户、预占、事件和在途后，空安装先执行[核销回退](../../../prisma/rollback/20261229_rollback_billing_prepaid_resolution.sql)，
再退分段表。有记录时停新动作，按原单核实并向前修复。禁止删除历史或将未决视作已退。

The trusted host independently locks the original authorization, dispatch and terminal usage.
Use [WindowOrder](./window-transaction.ts) for individual attempts and
[WindowResolution](./window-contract.ts) for the operation. Integer amounts and counts are decimal strings.
Pass Date values for instants. The server derives the UTC+8 business day and uses database time for entries.
Drain old writers before the second migration. Do not backfill unknown orders. Roll back only an empty installation,
resolution before windows. Keep the movement writer insert-only and the separate read grant unchanged.

| 调用 / Call | 条件与回读 / Evidence |
| --- | --- |
| prepaidWindow(client, guard, "reserve", first) | 首段带受信风险上限、期限和版本。Require valid account-day, account-month and platform-day caps. |
| resolvePrepaidWindow(client, verifier, "start", command) | 拨出前重核，跨期更换预算桶。Only a fresh started receipt in the same local day and pricing window can be used by the separate dispatch guard. A replay never starts work. |
| prepaidWindow(client, guard, "renew", next) | 原段号递增，需独立证明实际开始和首次计价时点。Retain the approved price and start day across midnight. A changed authorization or price never silently replaces a pin. |
| resolvePrepaidWindow(client, verifier, "observe", command) | 分钟用量按整项累计暂估。原冻结足额且起始与计价时点一致时可继续续占。计数未定仅用 pending，全部失败后凭终态释放。Use a distinct key and attest the previous event. A covered minute estimate pins timing without blocking renewal. For counts use pending until final, then settle the actual count or release on confirmed failure. |
| resolvePrepaidWindow(client, verifier, "settle", command) | 只按最终总量核一次。For minute meters round totalMillis up once and match quantityUsed. For counts require the definitive billable count. |
| resolvePrepaidWindow(client, verifier, "release", command) | 未执行、未接通或明确失败才全退。Terminal proof is required. A timeout cannot release money. |
| resolvePrepaidWindow(client, verifier, "lookup", command) | 原命令全文只读。After a lost acknowledgement use lookup only. A missing record stays unknown. |
| resolvePrepaidWindow(client, verifier, "confirm", command) | 仅已记录待核且补齐独立依据时使用原核销命令。Explicit confirmation of the same recorded pending settlement only, never retry an unknown request. |
| readPrepaidWindow(client, verifier, { original, holdRef }) | 当前原单、分段和总额。The current owner can read personal totals. A separately authenticated platform finance reader may inspect attribution, history, transaction links and exposure. |

命令中 original 是首段原文，holdRef 为首冻回执，actionKey 在工作区内唯一，evidenceRef 指向独立证据，
outcome.kind 区分上述动作。核销举例，原始两段 61000 和 59000 毫秒合计 120000，对应 quantityUsed 为 "2"。
主持执行的服务必须在锁内验证 startedAt、pricedAt、完整用量与最终性，封住迟到和重复派发。
首冻与执行跨日时在新日调用 start。若获得重核回执后错过有效日或最晚首接时间，禁止执行，
只有能证明未执行才可按原号释放。个人日限不拦已有动作续占。补扣授权单独关闭，充值不会重新派发、
恢复、触发补扣或增加已观察的补扣上限。只有真实现金不足的终拒和独立证据一致才允许分摊。
未经授权、硬限制和责任未知均保留未决。每笔原单只计最新快照。待核会阻止该付款账户在相应日、月新增。
平台日额度对已报终量的待核单按全额预留风险，对终量未定的待核单取已报金额与原授权上限的较大值。
这笔预留不记公司实付。其他账户仍可在平台额度内新增，达到限额后拒绝。核销或释放会替换原估算。

最终核销进入待核时，原操作键已在该工作区占用。原样查证，只有补齐独立依据后才可用原命令确认。
返回 `still_pending` 时保留冻结，不改量、不换键、不强制释放。默认未开通补扣，缺少合法依据的单据仍须待核。
新开、启动、续占、补扣和本人查询需要当前有效的本人身份。成员失效后，受信服务只能按原付款方、
原工作区、原主体和独立终态凭证结清或释放。财务查证仍需有效财务权限，不能据此写账。

Within one transaction the component caps are retired and the paid share is consolidated into one settled reservation,
one charge and one balanced wallet posting. The original rows retain their timestamps. Component retirement is
internal, not a refund. Read releasedFen and personalFen from the aggregate receipt. A separate allocation event
preserves gross, personal, sponsored and unresolved amounts without creating debt. A limit breach cannot turn
into a sponsored expense. A supplementary debit needs independent approval for the original order, amount,
locked balance and observation time. A later deposit cannot increase an observed debit ceiling.
Only the latest snapshot per operation counts. Pending usage blocks new work for that payer in the affected
day and month. The platform day reserves the entire pending final amount, or the greater of reported usage
and the original authorized ceiling while the total is unknown. This estimate does not book an expense.
Other payers may proceed until the platform limit is reached. Settlement or release replaces the estimate.

A pending final claims its workspace action key. Confirm only the unchanged command with independent evidence.
Keep the hold on `still_pending`. Supplemental debits are disabled by default. Loss of membership blocks new
work, renewals, supplemental debits and owner reads. The trusted service may still close an existing hold with
the original subject and terminal proof. Finance lookup requires a current grant and conveys no write access.
Use settlementOperationRef with the separately authorized [movement reader](../../../docs/operations/BILLING_RESERVATIONS.md).
Neither a finance role nor an ordinary receipt exposes the restricted balance snapshots.
The single-reservation enterprise verifier does not validate a consolidated personal operation.

## 单笔适用范围 / Single hold scope

凭证中的 `scope: "single_reservation"` 和 `authorizesExecution: false` 表明本次仅锁定资金。
首段预占量只代表该段的资金覆盖量。若整项工作无法在核实的上界内停止，不得以首段数量申报整项工作的上界，
也不得凭单笔预占启动整项工作。服务端须先接入分段续占、分段防重、整体一次计价、多笔核销及差额独立记账。
单笔测试不覆盖这些流程。不得通过超扣单笔、透支或向用户追记差额处理超额用量。

A receipt covers one hold and grants no execution permission. A funded interval cannot establish a hard limit on
an unbounded operation. Segmented use requires a separate server integration for further holds, deduplication by
operation and segment, pricing once across the operation, allocating charges across holds and accounting for any
unfunded difference separately. These flows are outside the single-hold tests.

## 调用约定 / Contract

各入口均接收 `(client, authority, request)`。原始请求仅有以下五个字段。金额单位为分，数量与金额都用十进制整数字符串。
All calls take the same original order fields. Amounts use integer fen. Quantities are positive integer strings.

```json
{
  "operationRef": "work:synthetic",
  "idempotencyKey": "reserve:synthetic",
  "billingEventRef": "event:synthetic",
  "meterUnit": "document",
  "quantityLimit": "3"
}
```

| 函数 / Function | 行为 / Behavior |
| --- | --- |
| `admitPrepaid` | 核实并预占，成功才有 `status: "admitted"` 和 `receipt`。资金最多覆盖 `coveredQuantity`。Only a new committed hold returns a receipt. |
| `lookupPrepaid` | 使用完整原请求读原单，返回 `recorded` 或未确认结果。Read the original order. Never authorizes execution. |
| `settlePrepaid` | 加 `reservationId`、`actionKey`、`evidenceRef`、`quantityUsed`。按冻结价结算并归还余量。Charge actual usage within the hold and free the rest. |
| `releasePrepaid` | 同上，使用 `reasonCode` 代替用量。仅在证据确认可释放时使用。Release on verified evidence only. |
| `markPrepaidUnknown` | 加 `reservationId`、`actionKey`、`evidenceRef`。执行结果不明时保留预占。Keep the hold pending reconciliation. |

- `admitted` 的 `receipt` 包含原始五个字段、`scope`、`authorizesExecution`、`version`、`workspaceId`、`reservationId`、`coveredQuantity`、`capFen`、
  `grantId`、`grantVersion`、`priceVersionId`、`priceContentHash`、`reservedAt`、`priceThrough`。超过核实的最晚计价时刻或无法约束执行量时禁止执行。
- `recorded` 表示既有单据状态，含 `held | unknown | settled | released`、预占号、数量、金额和已结算时的扣款摘要。
  同号同内容重放也只返回该结果。授权或绑定撤销后，服务端须从原业务记录确认原付款人，避免用现绑定查历史单。
  新准入还会检查该工作区以前的付款人，避免换绑后重复预占。扣款归属、金额或冻结价不符时仅返回未确认。
- `rejected` 表示本次请求被拒。余额或预算不足、跨户、指令不匹配、个人身份或执行上界无法核实均不放行。
  预估价、影子模式、授信、透支及事后补记不能用于预付准入。
- `unknown` 表示未确认是否生效。丢失响应或原单暂不可见时，保留原号和原文，先查原单，不换号、不盲重试、不自动释放。
  执行结果未知的在途单仍占现金和预算，普通结算和释放均不可处理，需由既有受控对账渠道凭证据处理。

Only `status: "admitted"` carries a receipt. A replay or lookup returns state only.
A rejection supplies a reason. An unknown outcome requires checking the original request without reissuing work,
inventing a new key or releasing funds. An unknown execution remains held until authorized reconciliation.

## 接入前提 / Integration requirements

1. 可信服务端实现 `PrepaidAuthority.authorize`，逐操作核实会话、个人标记、唯一付款主体及处置证据。
   Core 复核在用工作区、本人权限、付款归属，新预占另查当前绑定、消费授权与正式价审批。
   当前仅支持本人发起。本单笔接口的测试以合成标记和工作区账户承载真实预占事务。
   “AI 自动经营”要分开记录启动和执行。本人设定每日上限并启动时，服务端保存启动记录及本人设置的上限。
   每次到点执行都要关联该记录，标为 `triggerKind: "scheduled"`，不得沿用启动时的 `user_initiated`。
   当前接口拒绝定时触发。后续接入须逐次核验启动人、付款主体、暂停或撤销状态、单次限额及当日剩余额度。
2. `verifyBound` 须从可信业务记录独立核实事件、单位、数量上界、产品和最晚计价时间。
   新准入要求服务端明确提供 `quantityScope: "bounded_operation"`。缺失时拒绝，原单查证及处置仍沿用原五个字段。
   除非能强制执行更小上限，否则必须用 `fixed`。有未纳入预占的待结用量或无法确认时拒绝。
   支持 `up_to` 时按正式单价整行四舍五入，取不超过上界、钱包可用现金和单笔、当日、当月预算的最大数量。
   不设固定时长，不自动续占，未决定的超额用量保持原单待核。
3. 持有付款账户锁后，在同一事务中直接调用 [标准预占](../reservations/reservations.ts)。
   可覆盖量和实际预占共用[换期预算计算](../renewals/windows.ts)，同日、同月旧授权的已结算和未结占用继续计入限额。
   防重查询依赖保留的历史绑定，包括已撤销绑定。复用原有钱包投影、预算桶、预占、分录和并发控制。
4. 正式接入前，所有可写入口和人工对账都须按权威个人标记统一限制授信、透支与事后补记，并联调换期及在途单处置。
   本模块不改变原企业入口。撤回时停止发起新准入，保留原单查询和凭证处置直到在途单清零。无需回退数据库结构。

For new holds the trusted server must provide `quantityScope: "bounded_operation"` from independent evidence.
Recovery uses the unchanged original fields. Only `user_initiated` is supported. This version always rejects `scheduled`.
For AI automation, record the user's activation and daily cap separately from each timer run. Each run must
reference that record and use `triggerKind: "scheduled"`. Future support must verify the user, payer, pause or
revocation status, per-run limits and remaining daily allowance. Sizing and reservation share renewal limits, including settled and
outstanding usage in the same periods. Keep revoked bindings for duplicate detection. Fixed work must be fully funded.
A flexible bound is allowed only when a smaller limit is enforceable. Available cash excludes open and unknown holds. For a partial settlement, the wallet must cover
the actual frozen-price charge and every other hold. Recovery uses the original payer even after rebinding.
The current tests use a synthetic policy on workspace payers. Existing enterprise paths are unchanged.
Before enabling personal use, apply the authoritative policy to every writer including manual resolution,
verify renewal budgets and run the host integration. To roll back, stop new admissions and drain pending orders.

## 本地验证 / Local verification

使用独立、已完成迁移的合成 MySQL 实例，按既有计费测试显式设置 `BILLING_MYSQL_DATABASE_URL`。
Run only against an isolated, migrated test database. The MySQL suite checks the local socket or the ephemeral CI target.

```sh
npm run test -- lib/billing/prepaid/coverage.test.ts
npm run test:billing:mysql
```

[数量边界 / Quantity tests](./coverage.test.ts) ·
[事务与恢复 / Transaction and recovery tests](./prepaid.mysql.test.ts) ·
[换期 / Renewal tests](../renewals/renewal.mysql.test.ts)

## 独立执行进程 / Dedicated execution process

使用 required 启动契约时，分段预占和核销只允许独立执行进程。网页继续签发目标、管理本人授权和查阅原单。
执行端不持有网页密钥。它须显式启用钱包和资金操作，静态绑定[执行来源](./execution-source.ts)，
并将监督方取得的独占租约原对象作为 `prepaidWindow` 和 `resolvePrepaidWindow` 第五参，包括查原单。
来源须核对原客户端、租约对象、代次和实时独占状态，返回部署、数据库实例、库名及双方独立账号。
原始实现始终拒绝。禁止从请求、环境声明或业务授权器构造租约。失联停止新增，结果未知只查原号。
停用前排空在途，撤下绑定并恢复默认空来源。独立的服务端旧接入仅在 legacy-optional 非网页宿主保持兼容。

With required bootstrap, pass the supervisor's original exclusive lease as argument five to both window
operations, including lookup. Statically bind the execution source only in the dedicated server build.
Verify the exact client and live lease generation against the trusted supervisor. Return the deployment,
database instance, schema and distinct web and execution principals. The default source refuses all leases.
Enable both wallet and financial actions explicitly. Keep the wallet target key on the web side.
A lease grants no owner administration, price approval or business consent. Drain before removing the binding.
Look up uncertain results by their original references. Legacy standalone server calls remain available only
outside the web runtime under the optional bootstrap contract.
