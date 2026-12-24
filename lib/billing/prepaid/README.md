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
   当前仅支持本人发起。现有个人付款主体创建仍未启用，测试以合成标记和工作区账户承载真实预占事务。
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
