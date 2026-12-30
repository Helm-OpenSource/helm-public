---
status: active / formed-needs-next-layer
owner: helm-core
created: 2026-11-10
review_after: 2026-12-10
public_safety: Public source contract and synthetic test verification only. No real price, deployment approval, payment, credential or customer data.
---

# Billing budget buckets and reservations / 预算桶与预占

S3-b1/S3-b2 (Core): migrations `20261110200000_billing_reservations`, `20261110210000_billing_charges`,
`lib/billing/reservations/reservations.ts`; S3-w wires the S3-e credit line into reserve and settle (no migration). Functions follow protocol v3 `BillingCoreClient` (`quote`, `reserve`, `settle`,
`release`, `markUnknown`, `resolveUnknown`) as `(client, actor, req)` returning `{ ok, ... }` or
`{ ok: false, code }`; routes and `BillingServiceGrant` are S3-b3. 所有账户默认 `billingMode=off`。

- **BudgetBucket**: grant x mode (shadow never consumes enforce limits) x Asia/Shanghai `day|month`, counting settled and reserved
  (held + unknown) fen; never deleted; each move is a `version + 1` CAS with the limit or non-negative guard in its own WHERE.
- **Payer binding (#528 review P1-1, migration `20261112100000_billing_reservation_payer_binding`)**: `reserve` takes a required
  `subjectScope` (`{ kind: "workspace", workspaceId }`, the workspace the work is for; vault is `request_invalid` until S3-f) next to
  `payerRef`. Under the PayerAccount lock it resolves that workspace's **current** active binding (S1-c resolver, binding row
  `FOR SHARE`) and refuses unless it names `payerRef`: unbound, revoked, rebound to another payer, or a suspended payer is
  `grant_not_active` (fail closed, nothing written). `payerRef` is therefore a cross-check of the `quote` result, not a choice: a
  cached `payerRef`/`grantId` stops reserving once the binding is revoked, and naming another workspace's payer is refused. The row
  freezes `subjectWorkspaceId`, `payerBindingId`, `payerBindingVersion` (trigger). `revokeBinding` takes no PayerAccount lock; it
  serializes with reserve on the binding row: a revoke committed first is seen, a reserve that already holds the share lock commits
  first and keeps its binding. Settle, release and markUnknown take no payer: they use the reservation's frozen payer and binding,
  so a hold made before a revoke still settles (R05, S0 §5). A same-key replay returns the recorded hold even after a revoke (the
  content hash covers the workspace). Residual: Core cannot verify which workspace a service caller really acts for; a caller that
  knows a real workspace id and its bound payer still passes. This closes the revoked-binding and cross-payer paths and leaves the
  declared workspace on the row.
- **Reserve**: idempotent by `(payerRef, idempotencyKey)` (`^[A-Za-z0-9:_-]{8,128}$`; a rejected request never consumes it) + content
  hash; one reservation per `(payerRef, operationRef)`. The S3-a gate prices from the bound price row at `UTC_TIMESTAMP(3)` with
  `usedFen` from the locked buckets. Frozen (trigger): mode, grant/price version, price hash, `chargeFen`, `reservedAt`, period keys,
  `admission`. **C-OD** `admission: "post_delivery"` (route scope `reserve-post-delivery`, BILLING_INTERNAL_ROUTES.md) skips only
  the enforce funds check: delivered work is reserved and settled at once, its tail recorded as overdraft (below).
  Replays return the current state. Enforce needs wallet + `availableCreditFen` (S3-e: remaining line of the active, in-term
  facility, under the PayerAccount lock; 0 without one) minus open enforce holds; shadow skips money entirely. Zero fen is
  `grant_charge_zero`. `off` is `billing_mode_off`; an unknown or suspended payer is `grant_not_active`. Refusals write nothing.
- **States**: `held -> unknown` (`markUnknown`) keeps the hold; `held -> released` (`release`, `not_executed|failed|partial_unusable`)
  returns it to the **frozen** periods even on a later day/month. Business `settle`/`release` accept only `held`; unknown leaves
  only via `resolveUnknown` (trigger: only reason `unknown_released` from unknown). Same key + content replays (markUnknown reports the current state); other content or a
  wrong `operationRef` is `idempotency_conflict`; an unknown `reservationId` is `reservation_state_conflict`. A key reused on another of the payer's reservations is `idempotency_conflict`.
- **Settle** (`held -> settled`, once): `quantityUsed` <= reserved (`quantity_exceeds_reservation`; `"0"` is `request_invalid`, use
  release) is repriced from the frozen price row (hash re-checked), `chargeFen <= capFen`. One transaction moves reserved to
  settled in the **frozen** buckets (a later-day/month settle counts in the reserve-time periods), posts a `charge` transaction
  (debit wallet, credit `charge_revenue`, `charge:<reservationId>`; audit + `funds.posted`), writes the immutable `BillingCharge`
  and a `billing.charge.settled` outbox row. **Credit (S3-w, owner v3)**: before the charge, in the same transaction, enforce settle
  calls `drawCreditShortfallInTransaction` with the settled `chargeFen`, the locked row's frozen `reservedAt`, `sourceRef`
  `reservation:<id>` and the service actor: it borrows only `max(0, chargeFen - wallet)` (`credit-draw:reservation:<id>`), so the
  wallet pays first and nets to 0, and the charge then debits the wallet in full. A same-key replay returns before it (never a
  second draw). **Overdraft (C-OD, migration `20261115100000_billing_overdraft`)**: for a `post_delivery` reservation only
  (any other keeps the rule above), settle passes `upToAvailable`, so credit lends what it can (possibly 0), and
  the settle funds function (`postSettleChargeFundsInTransaction`, below) posts all that the wallet still lacks as one `overdraft_draw` (debit
  `overdraft_receivable`, credit wallet, `overdraft-draw:reservation:<id>`). Order: wallet -> credit -> overdraft -> full wallet
  charge, so the wallet never goes negative. The payer's `overdraftLimitFen` is a **soft** limit (design Q9, §2.5): delivered
  usage is always recorded, never refused; it is a tail tolerance, not spendable credit; beyond it the balance summary reports
  `overLimit`, and funds arrears is `headroomFen <= 0` or `overLimit`. Standard
  reserve admission is unchanged (wallet + remaining credit - held). `overdraft_draw` is posted only by
  `postSettleChargeFundsInTransaction`, the funds leg of settle: in the payer lock it re-reads the reservation (this payer, enforce,
  held/unknown, 0 < charge <= cap), computes the shortfall from the locked wallet itself and posts the overdraft and the same
  reservation's `charge` in one call, so an overdraft never exists without that charge. **Trust boundary** (as for
  `postCreditDrawFundsInTransaction`): in-process callers are trusted to use it from settle, which borrows credit first and writes
  the BillingCharge row, state change and buckets in the same transaction; the funds module does not and cannot prove that the
  caller is settle. The generic `postFundsTransactionInTransaction` still accepts `charge` as on main. Never reversed;
  projection triggers keep the overdraft projection >= 0. Limit 0 = not configured: no tail tolerance (overdraft room 0); tails are still recorded
  and at once `overLimit`.
  A 0-fen settle (smaller quantity) is `settled` with `chargeFen` 0 and no draw or funds entry.
  Shadow writes the charge (`fundsTransactionId` null) and `billing.charge.shadow_settled`, never funds or credit. Settle of a held
  reservation never checks payer status or mode (R05: delivered results are processed; only new reserves are blocked, for shadow
  and enforce alike); the funds journal admits a `charge`, `credit_draw` or `overdraft_draw` posting for a suspended/off payer
  only when `charge:<id>` / `credit-draw:reservation:<id>` / `overdraft-draw:reservation:<id>` names that payer's held or unknown enforce reservation (resolveUnknown posts
  before the state moves), and the draw also requires that row's own `reservedAt`; free-standing draws need an active payer.
  `insufficient_funds` (wallet corrected below the hold, no credit left) is refused: the business side keeps it retryable or
  `review_needed` and must not release.
- **resolveUnknown** (reconciliation/manual channel; routes S3-b3/S5): `unknown -> settled` (needs `quantityUsed`) or
  `-> released` (`unknown_released`) on evidence; other states are `unknown_resolution_conflict`. **quote**
  (`{ kind: "workspace", workspaceId }`; vault is `request_invalid` until S3-f): payer via the active binding and the single active
  grant matching event and meter unit -> `payerRef`, `grantId`, `priceVersionId`, `mode` (`shadow|enforce`). Advisory, lock-free.
  Unbound workspace or off payer is `billing_mode_off`; suspended payer, none or several grants are `grant_not_active`.
- **Codes**: limits -> `limit_exceeded`; inactive/out-of-validity/ineffective price -> `grant_not_active`; `request_invalid` (v3.2).
  Write conflicts, deadlocks (1213) and lock timeouts (1205) are `core_unavailable` (retry the same key).
- **Isolation (S3-w)**: every reservations entry point (`run()`) runs `READ COMMITTED` (funds, credit, grant and payer entry points stay on the default isolation): no gap locks, so settles of different payers drawing credit no
  longer deadlock on the funds `(payerAccountId, operationKey)` unique index (seen under REPEATABLE READ); correctness rests on the
  PayerAccount mutex and the unique keys. **Enablement prerequisite (verify in production before enabling; not yet checked)**:
  the production MySQL `binlog_format` must be `ROW` (READ COMMITTED with statement binlog refuses writes).
- **Locks**: Membership -> PayerAccount `FOR UPDATE` (per-payer mutex) -> (reserve) PayerScopeBinding `FOR SHARE` -> SpendGrant ->
  buckets day, month -> reservation. Hold sums,
  wallet and bucket existence are plain reads (current under the mutex; locking reads gap-locked across payers and deadlocked);
  `reserve` owns its transaction (no exported in-transaction variant) so PayerAccount is locked before the first read. `changeSpendGrantInTransaction` callers must not lock buckets first. A bucket CAS miss
  throws `reservation_invariant_breach` (not a code): the S3-b3 route must alert on it; do not retry.
- **Verify / rollback**: `reservations.test.ts`; `npm run test:billing:mysql` (over-limit and 16-payer concurrency, racing keys,
  double settle, settle vs release, cross-period settle, triggers, guarded rollbacks; S3-w: credit-backed reserve, shortfall-only
  draw, replay without a second draw, tightened line, 0-fen/shadow, suspended payer, concurrent draws; C-OD: no
  limit refusal at limits 0/30/50/10000, wallet -> credit -> overdraft order, replay without a second overdraft, overLimit and
  overdraft room, two contending tails both recorded, standard tails never overdraw, overdraft only with its charge, rollback
  after a late failure, no reversal, triggers). C-OD rollback: while the new code is online reject drafted `overdraft_limit`
  operations; stop writers and drain; run `prisma/rollback/20261115_rollback_billing_overdraft.sql` (refuses while any overdraft
  row, non-zero limit, post_delivery reservation or drafted operation exists, or any later billing migration record exists, even a failed or rolled-back one: check it first); then
  roll the code back. S3-w adds no migration;
  undo it by reverting the code (the S3-e rollback still refuses while credit rows exist). P1-1: revert the code first (the old code
  does not write the binding columns), then `prisma/rollback/20261112_rollback_billing_reservation_payer_binding.sql` (refuses while
  any reservation row or later billing migration exists; restores the S3-b1 trigger), before the charges and reservations rollbacks;
  the reservations rollback now refuses while this migration is applied.
  Stop calling the service; roll back charges
  first (refuses while charge rows exist; removes only `charge`/`charge_revenue` from the current ENUMs), then reservations. The charges
  rollback re-checks that no `charge*` value is left; the S2-c and S2-a rollbacks refuse while any later billing migration is applied.
- **Not here**: refunds, routes (S3-b3), expiry, increasing a hold, execution claims (S0 §5).

## Read-only reconciliation / 只读核对

`lib/billing/reconciliation/index.ts` exports `readBillingReconciliation(client, actor, query)`. This is a server-side
library for a host that already authenticated the member. It adds no HTTP route, service grant, balance read or write.
宿主从已认证身份取当前工作区和成员，每页复核本户权限。不能把请求中的人员、角色或付款账户当作授权。

```ts
const actor = { userId: session.user.id, workspaceId: session.workspace.id };
const result = await readBillingReconciliation(client, actor, {
  workspaceId: actor.workspaceId, fromDay: "2026-11-01", toDay: "2026-11-30", limit: 50,
  // Optional exact lookup, omit to enumerate the Core side independently.
  operationRef: "document:example-1",
});
```

- Both workspace ids must match. Only an ACTIVE, unscoped member with billing management authority (OWNER or
  BILLING_ADMIN) in that ACTIVE workspace may read. A shared payer, governing workspace, service key or platform role
  grants no access. Rows belong to the frozen `subjectWorkspaceId`, even after rebinding.
- The inclusive `fromDay` and `toDay` are actual YYYY-MM-DD dates, at most 31 days, on the frozen Asia/Shanghai
  reservation `dayKey`. A later settlement still belongs to that period. `operationRef` uses the reserve reference format.
  `limit` is an integer 1–100, default 50. Omit `cursor` initially, then pass the exact `nextCursor` with the same identity
  and filters until null. The reader seeks by descending frozen day, reservation time and id, one row per reservation,
  even for multi-line postings. It counts only references on that page across the original workspace and period.
  Each page uses its own repeatable-read snapshot. Rescan a closed period to pick up late commits and state changes.
- Success returns `{ ok: true, version: "billing-reconciliation/v1", rows, nextCursor }`. Each row has `workspaceId`,
  `operationRef`, `operationCount` (same reference in this workspace and period across pages), `reservationId`,
  `reservedAt`, `dayKey`, `state` (held, unknown, released or settled), `resolvedAt`, `billingMode`, `billingEventRef`,
  `meterUnit`, `quantity`, `capFen`, `priceVersionId`, `priceContentHash`, nullable `charge` (chargeId, quantity, chargeFen,
  createdAt, fundsTransactionId), `funds` (transactionId, kind, entries with entryId, account, direction and amountFen)
  and `evidenceStatus`. The exported `BillingReconciliationRow` limits `funds[].kind` to `charge`, `credit_draw` or
  `overdraft_draw`. Timestamps are UTC ISO strings. Quantities and fen are decimal integer strings.
- `none` means no posting is expected and none was found, including for a settled shadow charge. `posted` requires a
  linked, balanced charge. The read independently checks the three reservation operation keys above and their journal
  lines, even when the charge link is null. `mismatch` requires review. Unrelated identifiers are withheld. Evidence
  without any reservation cannot be attributed to a workspace by payer alone and is outside this query.
- Every settled charge, including shadow and zero-fen charges, must match the reservation's resolution key and
  evidence reference. The charge posting must carry the same evidence reference. Draws have separate references.
  A database match that differs by trailing spaces in the reservation link or settlement operation key is a
  `mismatch`. The reader withholds that ambiguous charge or posting. It never returns the internal keys or references.
- 影子和零分结算也要核对预占与计费记录的结算幂等键、凭证引用。实际扣费流水须使用同一凭证。
  关联键末尾的空格不能忽略。仅数据库判等、原值不一致时标为 `mismatch`，不返回归属不明的记录。
- 授权查询成功且整段为空才表示查无记录。逐页按工作区和原单号比对，保留同号多笔。仅凭 Core 无法判断另一端是否收到了回执。
  核对失败不能当作未计费，也不能触发补扣。异常返回 `{ ok: false, code }` with `request_invalid` (including a bad cursor),
  `reconciliation_forbidden`, `query_timeout` or `query_failed`. Retry a failed read with the same parameters after recovery.
- Apply [the reservation indexes](../../prisma/upgrade-notes/20261222210000_billing_reconciliation_indexes.json) before
  enabling the reader. Check the workspace/day/time/id index for pagination and the workspace/reference/day index
  for exact lookup and counts with `EXPLAIN ANALYZE` on representative synthetic data. Verify via `npm run typecheck`,
  `npm run test:billing:mysql` and the reconciliation unit tests. Roll back the consumer and reader first. The indexes
  may remain or be removed with the linked rollback script before reverting earlier billing migrations.
- 先加索引再启用查询。按冻结计费日、预占时间和 ID 倒序翻页，只对本页原单号统计原工作区与整个期间的出现次数。
  回退代码可保留索引。迁移和回滚均不改历史业务记录。

### Verify frozen ownership / 核验预占时的归属

The optional fourth argument is a server-side `BillingOwnershipResolver`. Preload an independent, trusted snapshot of
the original requests for the authenticated workspace. Reuse it across pages. Only authorized rows on the returned
page reach the synchronous lookup, which receives `workspaceId`, `operationRef`, `reservationId`, `reservedAt` and `dayKey`.
Keep the lookup free of I/O and side effects. Never accept expected values from request filters or use today's binding.

```ts
// Synthetic snapshot captured at reservation time, keyed by the independently recorded receipt.
const history = new Map([["reservation-1", {
  workspaceId: "workspace-1", operationRef: "document:example-1", payerAccountId: "payer-1", grantId: "grant-1",
}]]);
const checked = await readBillingReconciliation(client, actor, {
  workspaceId: actor.workspaceId, fromDay: "2026-11-01", toDay: "2026-11-30",
}, key => history.get(key.reservationId));
```

Return exactly those four fields (`BillingExpectedOwnership`) or `null`/`undefined` if unavailable or ambiguous.
Keep duplicate reservations separate. A thrown error fails the page. Missing history never authorizes a fallback to
the current payer or grant.

- `ownershipStatus: "match"` requires both ids to match the frozen reservation exactly, including while held.
- `"mismatch"` means at least one id differs for the same workspace and operation with complete evidence.
- `"insufficient"` covers missing or invalid evidence and history for another workspace or operation.

三参数调用保持 v1 原结构。缺少 `ownershipStatus` 表示未核验，不能按错户或吻合处理。传入回调时，服务端只返回归属结论，
不返回付款账户、消费授权或绑定标识。历史证据必须独立、可信且能唯一对应这次预占。缺证、歧义或格式不符均待核，
不能用当前绑定补证。资金分录仍独立核验，影子结算可同时为 `ownershipStatus: "match"` 和
`evidenceStatus: "none"`。先升级查询再传入第四参数。回退调用方时去掉第四参数，保留结算凭证检查。

To reproduce with generated ids on an isolated, migrated MySQL test instance, set `BILLING_MYSQL_DATABASE_URL`
to the isolated target and run `npm run test:billing:mysql -- -t "read-only billing reconciliation"`.
Use the existing reservation, charge and journal schemas, including the resolution, idempotency and evidence fields.
No new migration or change to the settlement writer is required.

## Settlement funds movement / 原单资金变动

Server-only contract `billing-settlement-movement/v1` in `lib/billing/reconciliation/movement.ts`.
This separate read never augments `billing-reconciliation/v1`, charge responses, outbox payloads or service scopes.
The authenticated host supplies the current member, workspace and independently issued read grant. Only
`workspaceId` and the exact original `operationRef` belong in the query. No range, cursor, payer or balance lookup.

```ts
import { readSettlementMovement } from "@/lib/billing/reconciliation/movement";
const result = await readSettlementMovement(reader, {
  userId: session.user.id, workspaceId: session.workspace.id, grantId: trustedGrant.id,
}, { workspaceId: session.workspace.id, operationRef: "document:example-1" });
```

Require active workspace and membership, unscoped OWNER or BILLING_ADMIN, plus a live, unrevoked
`BillingMovementReadGrant` bound to this user, subject workspace, original operation and frozen payer.
The grant is provisioned separately by a trusted controller. Never take identity or authority from request data.
Check on every call. Rebinding, sharing a payer, a settlement key or a finance role alone grants no access.
The host must keep balances internal, including logs and error handling.

Synthetic success for a charge of 70 fen / 合成示例，钱包支付 20 分、授信支用 50 分：

```json
{
  "ok": true,
  "version": "billing-settlement-movement/v1",
  "basis": "settlement_transaction",
  "evidenceRef": "movement:62d68ede-3544-4779-b235-45ebcf1b07aa",
  "workspaceId": "workspace-1",
  "operationRef": "document:example-1",
  "billingEventRef": "document:processed",
  "payerAccountId": "payer-1",
  "reservationId": "reservation-1",
  "chargeId": "charge-1",
  "transactionIds": ["draw-1", "payment-1"],
  "walletBeforeFen": "20",
  "walletAfterFen": "0",
  "creditUsedBeforeFen": "12",
  "creditUsedAfterFen": "62",
  "overdraftDrawFen": "0"
}
```

The four snapshots are nonnegative decimal strings in fen, read under the payer mutex inside the settlement:
`customer_wallet_available` and total `CreditFacility.usedFen` including closed facilities with outstanding debt.
IDs cover credit draw, overdraft draw and charge in posting order, omitting absent legs. Overdraft is separate
from credit. Consumers supporting wallet and credit only must refuse a nonzero `overdraftDrawFen`.

失败只返回 `{ ok: false, code }`。身份、授权、跨户或撤权失败为 `movement_forbidden`，查询格式无效为
`request_invalid`。找不到唯一可用凭证时，旧单、未结、影子、零分和缺证返回 `movement_unavailable`，
同号多单或证据矛盾返回 `movement_conflict`。读取出错为 `query_failed`。任何失败均不能认定未扣或核平。
丢失回执后只读原号，不补扣、不换号、不根据分录或当前余额回填。影子和零分不读取账户快照。

### Write path, access and rollout / 写入、权限及部署

`settle`, `resolveUnknown` with a settled outcome and prepaid settlement converge on `settleFrom`.
Trusted callers of `settleInTransaction` must use READ COMMITTED, the same Prisma runtime and the original
transaction, and propagate errors until rollback. A service authenticated for settlement can use the existing call:

```ts
const receipt = await settle(writer, serviceActor, {
  reservationId: "reservation-1", operationRef: "document:example-1", quantityUsed: "1",
  idempotencyKey: "settle:example-1", evidenceRef: "acceptance:example-1",
});
```

The writer retains the payer lock through both reads. Snapshot the wallet and the sum of all facility usage
before drawing and after posting. Check usage against `credit_receivable` at each read. A missing wallet account
starts at zero. The independent evidence id and actual transaction ids are inserted once before closing the
reservation. Derive workspace, operation and event from the immutable reservation on read. Refuse a pre-existing
draw outside this settlement. A replay returns the old charge without creating or changing evidence.
For a positive enforce charge the wallet change equals credit drawn plus overdraft drawn minus the charge.
Only credit draws raise used credit. The reader rechecks the links, operation keys, paired journal entries,
amounts and uniqueness across all days. No current account balance or live payer binding participates in the read.

授权控制方须核实原单归属及授权人的审批依据，单独签发短期 `BillingMovementReadGrant`，写入独立
`id`、`userId`、`workspaceId`、`operationRef`、`payerAccountId`、`approvalRef`、`validFrom`、`validUntil`。
有效期为数据库 UTC 时间的左闭右开区间。撤销时按 id 将 `revokedAt` 从空改为数据库当前时间，仅能撤销一次。
每次读取对成员、工作区和授权行加共享锁，撤权与读取串行。未命中授权付款方的原单与不存在的原单统一拒绝。
已有成员查询、服务签名及工作区管理员身份均不能单独读取。不得将数据库凭据交给终端或普通对账进程。

Column grants for the two new tables are listed below. No application principal receives DDL, DELETE or table-wide grants.
No identity is installed by the migration. Existing shadow and ordinary member readers need no change.

| Principal | Table | Privilege and exact columns |
|---|---|---|
| Enforce settlement writer | BillingSettlementMovement | INSERT (evidenceRef, reservationId, chargeId, payerAccountId, chargeTransactionId, creditTransactionId, overdraftTransactionId, walletBeforeFen, walletAfterFen, creditUsedBeforeFen, creditUsedAfterFen) |
| Separate trusted movement reader | BillingSettlementMovement | SELECT on the same eleven columns only |
| Separate trusted movement reader | BillingMovementReadGrant | SELECT (id, userId, workspaceId, operationRef, payerAccountId, validFrom, validUntil, revokedAt) |
| Grant controller | BillingMovementReadGrant | INSERT (id, userId, workspaceId, operationRef, payerAccountId, approvalRef, validFrom, validUntil), SELECT (id, revokedAt), UPDATE (revokedAt) |

Before deploying the payer-kind check, add SELECT on `PayerAccount(kind)` to the settlement writer.
The generic settlement path refuses consumer windows, including manual resolution.
升级前给结算写端补充付款方类型列的读取权限。通用结算和人工处置均拒绝个人分段预占。

The settlement writer already needs SELECT on `FundsAccountProjection(payerAccountId, account, balanceFen)` and
`CreditFacility(payerAccountId, usedFen)`. No readback of the new table. The movement reader also needs these SELECTs,
without wallet, facility, grant-management or outbox access:

- `Membership(userId, workspaceId, role, status, accessScope)`, `Workspace(id, status)`.
- `BillingReservation(id, subjectWorkspaceId, payerAccountId, operationRef, reservedAt, dayKey, state, resolvedAt, billingMode, admission, grantId, billingEventRef, meterUnit, quantity, chargeFen, priceVersionId, priceContentHash, resolutionKey, resolutionEvidenceRef)`.
- `BillingCharge(id, reservationId, payerAccountId, operationRef, billingMode, quantity, chargeFen, capFen, grantId, priceVersionId, priceContentHash, dayKey, createdAt, fundsTransactionId, idempotencyKey, evidenceRef)`.
- `FundsTransaction(id, payerAccountId, operationKey, kind, evidenceRef)`, `FundsJournalEntry(id, transactionId, lineNo, payerAccountId, account, direction, amountFen)`.

1. Apply [the additive migration](../../prisma/upgrade-notes/20261226110000_billing_settlement_movement.json)
   before code. Regenerate Prisma. Verify InnoDB on all participating tables, ROW logging when enabled,
   and five triggers. Keep the trigger definer valid with TRIGGER, access to referenced NEW/OLD fields
   and SELECT on the reservation and charge fields used by the origin guard.
2. Drain old writers before a strict privilege check changes. Update the writer allowlist, negative tests and
   exact grant verification together. Check that missing INSERT rolls back the charge and both draws.
   Old writers can coexist with the schema but leave evidence gaps. Keep consumers gated until all writers are upgraded.
3. Verify the separate read identity and grant controller, expiry, revocation and denial on other workspaces.
   Run `npm run test:billing:mysql` on a migrated isolated target and the reconciliation unit tests.
   Column privileges alone do not restrict rows. Treat the host and controller as trusted services.
4. To roll back, disable reads, drain writers and revoke the new permissions in step with their allowlists.
   Retain both tables and triggers for any existing record, including revoked grants. Only for two empty tables
   and no later billing migration, use [the schema rollback](../../prisma/rollback/20261226_rollback_billing_settlement_movement.sql)
   with a stop-on-error client before earlier rollbacks. Do not erase evidence to allow a rollback.

### Synthetic verification / 合成验证记录

The MySQL reservation suite discards the settlement response, looks up the original reference, compares
the independent receipt with both journal lines per transaction, posts a later top-up and repeats the lookup.
For the 70 fen fixtures, a replay returns the original charge and the read returns the original evidence id.

| 初始钱包 / Wallet before | 结算后 / Wallet after | 已用授信变化 / Credit used change | 资金交易 / Postings |
|---:|---:|---:|---|
| 205 | 135 | 0 | charge |
| 20 | 0 | +50 | credit_draw, charge |
| 0 | 0 | +70 | credit_draw, charge |

| 范围 / Scope | 判定 / Result |
|---|---|
| 已验证 / Verified | 隔离 MySQL 下，同号重放、同户并发、缺权回滚、旧单缺证、重绑重号、撤权和独立只读查询均按上述契约处理。 The synthetic tests cover original-order recovery and isolation. |
| 已成形但仍需下一层 / Remaining | 受信宿主仍需验明身份、管理逐单授权并核对数据库实际权限。 Host authentication, grant provisioning and deployment verification remain external. |
| 刻意未做 / Excluded | 不回填、不加普通成员入口、不在影子或零分结算中读取余额。 No backfill, member route or shadow balance snapshot. |
| 风险项 / Risks | 混用旧写端会留下永久缺证的订单。先更新严格权限清单再启用写端。 Legacy settlements remain unverifiable. Keep privilege checks synchronized with code. |
