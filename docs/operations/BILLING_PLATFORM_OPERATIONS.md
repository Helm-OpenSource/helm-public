---
status: active / formed-needs-next-layer
owner: helm-core
created: 2026-11-12
review_after: 2026-12-12
public_safety: Public source contract and synthetic test verification only. No deployment approval, workspace roster, payment or customer data.
---

# Billing platform operations / 平台计费运营操作

> [!WARNING]
> **换期后不要再撤销旧授权，否则新授权一起停用。**
> 让旧授权自然到期即可。暂停或撤销任何前序授权，都会让后续各期无法询价和新预占，即使新授权仍显示 `active`。撤销不可恢复。已有预占按原单核验、结算或释放。
>
> **Do not revoke the old grant after cutover.** Its window closes automatically. Pausing or revoking any predecessor blocks quotes and new holds on every successor. Revocation is final. Existing holds retain their original terms.

Billing V1 E1a/E1b (Core): migration `20261112120000_billing_platform_operations`, `lib/billing/platform/platform-operations.ts`.
CLI `npm run billing:platform-ops` (`lib/billing/platform/platform-batch.ts`). Approved prices of a product that already has one also
have a page and routes behind a default-off gate ([below](#approved-price-page--正式价提交与审批页)); every other operation is CLI only.
平台代客户建付款主体与绑定、切换计费模式；制单与复核必须是两个不同的平台财务人员，证据为 owner 裁定编号，不要求客户 OWNER 操作。

## Authority / 权限

- Reuses the S2-c `PlatformFinanceGrant` ([bank receipts](BILLING_BANK_RECEIPTS.md)): a **maker** drafts, a **different checker**
  approves or rejects (service check + DB CHECK `reviewedByUserId <> draftedByUserId`). Both must be ACTIVE, unscoped members of the
  Helm reserved workspace with an active grant. Customer OWNER / BILLING_ADMIN and service identities are refused
  (`platform_operation_forbidden`). This path is separate from the customer-side `createPayerAccount` / `bindScope`, which are unchanged.
- `actorUserId` is supplied by the operator on the server (the CLI does not authenticate a person): one person per role, by procedure.
  The page takes the actor only from the signed-in session and refuses any actor field in a request body.

## Operations / 操作

- `PlatformBillingOperation`: `kind`, `operationKey` (UNIQUE), `workspaceId`, frozen `request` JSON and `contentHash`, `state`
  (`drafted -> applied | rejected`), drafter, reviewer, `evidenceRef` (owner ruling), `reviewEvidenceRef`, `resultRef`, `version`.
  Triggers freeze the drafted facts and refuse DELETE.
- `payer_onboard { workspaceId, contractSubjectRef }`: approval creates one `enterprise_contract` payer governed by that workspace
  (`billingMode=off`) and its active workspace binding (`authorizedByUserId` = checker, `evidenceRef` = ruling) in one transaction. The
  workspace must be ACTIVE, not the reserved workspace, and unbound (`payer_scope_already_bound`).
- `billing_mode { workspaceId, fromMode, toMode }`: any step between two distinct modes of `off | shadow | enforce`. Approval locks the
  payer and updates it with the expected old mode in the UPDATE's own WHERE (CAS); a mode changed since the draft refuses
  `billing_mode_conflict` and leaves the draft pending (reject it and draft again). `version + 1` on success.
- `overdraft_limit { workspaceId, fromLimitFen, toLimitFen }` (C-OD): sets the payer's `overdraftLimitFen`, the overdraft **soft**
  limit (decimal fen strings, 0 to the fen bound, `from != to`). Every payer starts at 0 (not configured: no tail
  tolerance; no default amount, the owner sets it per payer). It is the tail tolerance for work still running when the balance
  reached zero (owner 11-15: zero means stop), not spendable credit: it never refuses a settle and the reported overdraft room
  `max(0, limit - overdraftUsed)` is information only. Funds arrears is `headroomFen <= 0` **or** `overLimit` (overdraft above
  the limit, or any overdraft at 0): e.g. limit 30, overdraft 50, wallet 0, no remaining credit and nothing held; a top-up of
  100 then gives headroom (wallet + creditRemaining - held) 100, and the payer is still in arrears because it is over the
  limit. In this slice a top-up does not repay overdraft (repaying overdraft first on arrival is the later C-REPAY slice), so
  it stays in arrears until the overdraft is repaid. Approval is a CAS on the expected old limit (`overdraft_limit_conflict`,
  also at draft); audit `BILLING_PAYER_OVERDRAFT_LIMIT_CHANGED`. Lowering it below what is already overdrawn is allowed (the
  payer is then overLimit). Batch entries: `{ "kind": "overdraft_limit", "workspaceId", "fromLimitFen", "toLimitFen" }`; the dry
  run shows `currentOverdraftLimitFen`.
- **Enforce** (owner 11-12: skip shadow, `off -> enforce` is the main path): any step to `enforce` needs `--confirm-enforce` on both
  draft and approval (`platform_enforce_not_confirmed`). Approval also requires exactly one grant per billing event and meter unit
  that quote would use (active, inside its validity, on a price inside its effective window, at DB time; `enforce_grant_not_ready`) and headroom = wallet + undrawn credit - held/unknown enforce reservations > 0
  (`enforce_headroom_insufficient`), so the switch never stops the payer at once. **真扣钱前另有前置（透支下限、事后结算、开拨前余额
  标志等，见 ENFORCE_DIRECT 方案），本命令不代表可以启用 enforce。** Rollback per workspace: `enforce -> shadow` (recommended: keeps
  metering, moves no money) or `enforce -> off`, no confirmation flag, still maker + checker and dry run first.
- Audit in the same transaction: `BILLING_PLATFORM_OPERATION_DRAFTED | APPLIED | REJECTED` in the reserved and the target workspace,
  plus `BILLING_PAYER_SCOPE_BOUND` or `BILLING_PAYER_MODE_CHANGED` in the target workspace.
- Idempotency: `operationKey` derives from (ruling, kind, workspace, mode step). The same request replays; the same key with other
  content refuses `platform_operation_conflict`. The same checker can replay a decision. For `price_publish`, the review evidence
  reference must also match the original approval or rejection. Repeating a mode step already taken
  under one ruling replays it; if the mode has moved since, the draft and the checker's replay refuse `platform_operation_stale_replay` (E1b), so a second identical
  step (e.g. a second rollback) needs a new ruling reference. A rejected operation likewise needs a new reference to be drafted again.

## Prices and spend grants (E1b) / 发价与消费授权

- `price_publish { productCode, version, billingEventRef, meterUnit, acceptanceRef, unitPriceFenNumerator, unitPriceDenominator,
  effectiveFrom, effectiveUntil, approvalRef, priceLabel }`: approval appends that version through the S3-a
  `publishPriceVersionInTransaction` (actor `SYSTEM:platform-op:<operation id>`, filed under the reserved workspace). Amounts are decimal
  strings, times ISO-8601 UTC. A zero numerator refuses `price_zero_refused` (reserve would refuse it as `grant_charge_zero`). Versions stay
  append-only. Replay the original operation for the same version. A different issuing operation cannot replace an approved
  version (`price_version_conflict`). Reusing a draft key with changed price terms or a different label fails even in preview
  (`platform_operation_conflict`).
- `priceLabel` has two reviewed values. `planning_estimate_not_a_quote` stays **「规划试算价，不作为报价」** even after review.
  `approved_billing_price` requests a **正式计费价**. A draft, a label, an amount or an ASCII approval reference alone cannot establish it.
  Use a new version. Operators must verify that a fresh ruling authorizes formal billing. Record the price approval in
  `approvalRef`, the list decision in `evidenceRef` and the independent check in `--review-evidence-ref`.
  Core records these references and requires a separate review for each version. It cannot verify the documents or tell
  whether a repeated reference covers a new version. On the page, `approvalRef` is still the pricing basis typed by the submitter,
  but `evidenceRef` is `web-draft:<clientRequestId>` (a page submission) and the review reference is
  `web-review:<operation id>:approve` or `web-review:<operation id>:reject:<reason>` (the signed-in reviewer's decision).
- 从试算价改为正式价时，运营须核实新的正式计费裁定，分别记录发价、清单和复核依据。系统允许不同版本引用相同编号，
  不核验材料真伪或授权范围，复用编号也不会继承原审批。缺少明确的正式定价授权时不要制单或批准。
- 同一笔发价复核重试时，须使用原复核人、原决定和原 `--review-evidence-ref`。仅更换复核依据会返回
  `platform_operation_conflict`，原记录保持不变。批准或拒绝的执行回执和重放回执均返回已保存的 `reviewEvidenceRef`。
- New `approved_billing_price` drafts and approvals require a UTC `effectiveUntil` strictly after `effectiveFrom`.
  Preview checks the whole list before any write. The maker and checker transactions enforce the same rule.
  Planning estimates may still specify `null`. Existing open-ended approvals retain their original interval, lookup and replay.
- 正式价须由平台财务制单、另一位复核通过。制单和批准时必须填写晚于生效时间的截止时间。
  缺字段、时间格式不合法或截止不晚于生效时，命令行返回 `list_invalid`。新正式价填 `null` 时，
  预检返回 `platform_operation_input_invalid` 和条目下标，整批不写入。试算价仍可填 `null`。
  旧草稿缺少截止时间时，只能重放制单或驳回。驳回后用新的裁定编号和完整有效期重新制单。
  既有无截止时间的正式价仍可按原单回查和重放，也仍会阻止与其重叠的新版本。不要修改原单补填截止时间。
  按产品追加版本，沿用首个正式版本的计费事件和单位。
  生效期按 UTC 左闭右开，同一产品的正式价不得重叠。相邻区间可以衔接，试算价不占正式价区间。
  复核时已到期的正式价拒绝发布，复核前发生的用量不能追溯套用新价。
  审批拒绝或校验失败不会发价。校验失败的草稿仍待处理，复核人拒绝后，按新的裁定编号重新制单。
  价格回查见[价格版本契约](BILLING_PRICE_GRANTS.md)。发价本身不授予消费权限，也不改变任何账户模式。
- `spend_grant { workspaceId, productCode, priceVersion, validFrom, validUntil, perChargeLimitFen, dailyLimitFen, monthlyLimitFen }`:
  approval runs the S3-a service steps create (disabled) -> `set_limits` -> `activate` under the `platform_checker` authority (the active
  checker grant is re-checked inside `price-grants.ts`; customer OWNER/BILLING_ADMIN paths are unchanged), each audited in the workspace.
  Refuses `price_version_unavailable`, `grant_limits_zero`, and `grant_active_exists` while the payer still has a disabled, active or
  paused grant for the product. It also refuses overlapping usable intervals across products with the same payer, event and unit.
- For a price change or an extension, use [spend grant renewal](../../lib/billing/renewals/README.md) before the cutoff.
  Run `npm run db:migrate` and complete the [reader rollout](../../lib/billing/renewals/README.md#reader-rollout) first.
  缺少任一读端的部署确认时，禁止批准换新。制单、拒绝及回查仍可使用。
  Keep the predecessor active. Pausing or revoking it also blocks the switch to enforce and pending estimates.
  换价或续期须在到期前办理。不要用暂停或撤销旧授权的方式切价。
- Limits apply in shadow and enforce alike and are checked when the after-the-call meter reserves. A use refused by a limit is **not
  charged (under-billed, never over-charged)** and goes to manual review; size limits from real daily volume. The dry run prints
  `limitUnits` (meter units each limit covers at the referenced price) as the basis.

### 消费授权要提额怎么办 / Raising spend limits

**提额要单独申请。** 换新沿用原预算，单笔、日、月上限分别取当前和全部前序授权中的最低值。只调高新授权，仍可能受旧上限约束。

请将付款账户、各期授权 ID、目标限额和审批依据交给管理该账户的工作区所有者或计费管理员。平台 CLI 没有直接提额命令。已有待审草稿时，先由复核人拒绝，调额后重新制单复核。已有后继时，逐份核对各期限额，不能靠撤销旧授权或重新首授来提额。详见[提额步骤与示例](../../lib/billing/renewals/README.md#以后要提额怎么办)。

Renewal inherits the lowest cap of each kind across the current grant and its predecessors. Request a separate limit change through the governing workspace. The platform CLI cannot raise existing limits. Reject pending drafts and re-draft after adjustment. See [raising spend limits](../../lib/billing/renewals/README.md#raising-spend-limits).

## Emergency rollback / 一人紧急回退

Owner ruling 2026-11-12: one person may roll a payer back at once; a second person confirms afterwards. 一人回退立即生效、留痕，并生成
待补复核记录；24 小时内须由另一人复核确认。逾期只告警、不自动撤销回退。切 enforce 仍须两人。

- Direction: **`enforce -> shadow` only** (keeps metering, moves no money; the recommended rollback). `-> off` and `-> enforce` stay
  maker + checker above. Migration `20261112130000_billing_platform_emergency_rollbacks`, `lib/billing/platform/platform-emergency.ts`.
- `--command=emergency-rollback --workspace-id=<id> --actor-user-id=<id> --evidence-ref=<ref> [--apply]`: any platform finance role
  (maker or checker). Dry run prints the current mode. Apply: CAS `enforce -> shadow` on the payer (also when suspended) and a
  `PlatformEmergencyRollback` row `pending_review` with `reviewDueAt = executedAt + 24h` (DB CHECK), audited
  (`BILLING_PAYER_MODE_CHANGED`, `BILLING_PLATFORM_EMERGENCY_ROLLBACK_EXECUTED`) in the same transaction. Same person + same
  `(evidenceRef, workspace)` replays; anyone else refuses `emergency_conflict`; a payer not in enforce refuses `billing_mode_conflict`.
- `--command=confirm-rollback --rollback-id=<id> --actor-user-id=<checker> --evidence-ref=<ref> [--apply]`: a platform finance
  **checker other than the executor** (service and DB CHECK); allowed after the due time too, audited with `overdue`.
- `--command=pending-rollbacks`: read-only list, oldest due first, `overdue` on database time; when any is overdue it sets
  `alert: emergency_rollback_review_overdue`, prints it on stderr and exits **3**, so a scheduled check can raise an alarm.
- Rows refuse DELETE and keep their facts (trigger); rollback script refuses while any row exists.

## Batch CLI / 批量命令

The roster is supplied by operations from the owner ruling; nothing in code names an institution.

```json
{ "evidenceRef": "owner-ruling:OWNER_RULINGS_BILLING_TO_MAIN_20261111:example",
  "entries": [{ "kind": "payer_onboard", "workspaceId": "<workspace id>", "contractSubjectRef": "<contract ref>" },
              { "kind": "billing_mode", "workspaceId": "<workspace id>", "fromMode": "off", "toMode": "enforce" }] }
```

A synthetic price-only list for the existing draft and review commands. Match the event, unit and acceptance rule to the meter before approval.

```json
{ "evidenceRef": "decision:synthetic", "entries": [
  { "kind": "price_publish", "productCode": "synthetic.parse", "version": 1,
    "billingEventRef": "event:parsed", "meterUnit": "document", "acceptanceRef": "acceptance:readable",
    "unitPriceFenNumerator": "17", "unitPriceDenominator": "2", "effectiveFrom": "2030-01-01T00:00:00.000Z",
    "effectiveUntil": "2030-02-01T00:00:00.000Z", "approvalRef": "approval:example", "priceLabel": "approved_billing_price" }
] }
```

1. Dry run (default, read-only): `npm run billing:platform-ops -- --command=draft --list-file=list.json --actor-user-id=<maker>`
   prints `listSha` (sha256 of the file bytes), each entry's operation key and state, the workspace's current `payerAccountId`,
   `bindingId` and mode, and `planSha` (sha256 of that plan). Preview rejects conflicting price content under the same key
   and checks the required end time for new formal price drafts and approvals. The transaction still checks permissions,
   operation state and, on approval, overlapping price windows.
   预检会拒绝同一操作键下的价格内容冲突，并检查新正式价的截止时间。执行时仍须校验权限和操作状态，批准时还会检查区间重叠。
2. Maker: add `--apply --list-sha=<listSha> --plan-sha=<planSha>` (plus `--confirm-enforce` if any entry goes to enforce). The apply
   re-reads the plan first; any change since the dry run (a rebinding, another run, a mode change) refuses `plan_sha_mismatch` with no
   write, so dry-run again right before every apply.
3. Checker: `--command=review --decision=approve|reject --review-evidence-ref=<ref>`, dry run, then `--apply` with both sha values.
- One transaction per entry in file order; stops at the first refusal (`stoppedAt`); re-running the same list resumes (committed entries
  replay; take the new `planSha`). Put at most **one mode step per workspace** in a list: a second step for the same workspace only
  drafts after the first is approved, and replays of earlier steps refuse once the mode has moved on. A changed list has a new sha and is dry-run again. Fields are closed, refs ASCII; output carries ids, states and codes only.

## Recalculate one line / 单条用量回查

An active platform finance maker or checker can use the same CLI with the original evidence reference and **one** approved
`price_publish` entry. Supply the metering instant and positive whole units. The example uses synthetic data.

```bash
npm run billing:platform-ops -- --command=price-check --list-file=list.json --actor-user-id="$PLATFORM_ACTOR_ID" \
  --at=2030-01-02T00:00:00.000Z --quantity=3
```

此命令只读，拒绝 `--apply`。上例按每份 17/2 分、3 份整行四舍五入得 26 分。核对回执里的 `priceVersionId`、
`priceContentHash`、`operationId`、`approvalRef`、`reviewEvidenceRef` 和 `chargeFen`。已到期版本可按原有效期回查。
回查先核对原版本 ID 和价格摘要，再计算金额。错用另一版本的计量时间时，即使按该版本计算会越界，也会先返回
`price_version_mismatch`。价格、版本或审批清单不匹配时，先查原记录，不能改用最新价。回查结果仅说明给定时间和数量的计价，不证明用量已发生或已结算。

| Refusal | What to check |
| --- | --- |
| `price_approval_required` | Locate the applied decision and both evidence references. An estimate needs a separate approval and version. |
| `price_version_not_effective` | Check the metering instant against the effective window and the approval time. |
| `price_window_overlap` | Check existing approved windows for this product. A new interval can start exactly at the prior end. |
| `price_meter_mismatch` | Verify the event identifier and meter unit against the product. No unit conversion is inferred. |
| `price_version_mismatch` | Check the original version and digest for this line before recalculating. |
| `price_effective_time_passed` | Page approval only: the start was not after the approval time (database time). The draft stays pending; reject it and submit again with a later start. |

## Approved-price page / 正式价提交与审批页

商务在页面上给已有正式价的产品提交新版本，另一位有审批权限的人核对后批准或驳回。批准后不能撤销；「已批准」只表示价格版本已入库，
不等于已经开始按新价扣费。首个正式价仍由运维用上面的命令录入；运维录入的草稿也可以在页面上批准或驳回。如果草稿是产品的首个正式价，详情页会
单独提示审批人：没有以前的正式价可以对照，要逐项核对。

- **Gate**: `HELM_BILLING_PLATFORM_PRICE_PAGE_ENABLED` (capability `billing_platform_price_page`, off by default) and
  `HELM_FINANCIAL_ACTIONS_ENABLED`. Closed, or a session on any workspace other than the reserved one: every API route
  answers the same bare 404 and every page shows the app's not-found view, with no price data and no feature name in the title. The
  page's HTTP status can still be 200, because the app streams its loading state first. Without a session
  cookie a page redirects to sign-in; an expired or revoked session gets the not-found view. Routes answer the bare 404 to both. There is no navigation entry; use the links below. Rollback: set the gate to `false`; drafts stay
  in the table and the CLI can still review them.
- **Pages**: `/admin/billing/price-approvals` (pending and the latest 100 decided), `/admin/billing/price-approvals/new` (makers),
  `/admin/billing/price-approvals/<operation id>` (the stored record, example charges computed by the server, approve or reject).
- **Routes** (`no-store`; writes need `Origin` equal to `APP_URL`'s origin, `Sec-Fetch-Site: same-origin` and `application/json`):
  `GET` and `POST /api/billing/v1/platform/price-operations` (list, submit), `GET .../<id>` (detail),
  `POST .../<id>/decision` (`{ decision: "approve", contentHash, password }` or `{ decision: "reject", contentHash, reasonCode }`).
  Bodies are closed: any other field, such as an actor or an evidence reference, refuses the whole body with
  `price_page_input_invalid` and is not echoed. Bodies are at most 4 KB.
- **Submit**: product, version (the latest plus one), fen per minute (above 0, at most 4 decimals; stored per the product's meter
  unit, `minute` or `second` only), start (right after the previous version's end, or 00:00 Beijing time of a chosen day, tomorrow at
  the earliest), end day (required; 24:00 Beijing time; at most 3 x 366 days after the start, `price_page_effective_until_too_far`,
  because an approved window can be neither shortened nor withdrawn), pricing basis (`approvalRef`, ASCII) and a `clientRequestId`. Event, unit
  and acceptance rule are carried from the approved version below it. The same `clientRequestId` replays its row; changed content
  refuses `platform_operation_conflict`. A second pending price for the same product and version refuses `price_page_pending_exists`. That check also counts drafts the page does not list, such as a planning
  estimate drafted on the CLI for the same product and version.
- **Approve**: checks the record, the digest, self-review, the checker grant, an end time, the 3 x 366-day limit (operator drafts
  too) and a start still ahead before asking for the password, so a refused approval never spends a login attempt. Only a password session can approve; the password is checked
  for the session user with the shared login counter (8 wrong in 15 minutes locks sign-in for 15 minutes). The core then refuses a
  start at or before the approval time inside its transaction (`price_effective_time_passed`). The same reviewer repeating the same
  decision with the same digest gets the stored receipt without a password; another digest refuses `price_page_content_mismatch`.
  Reject needs no password and takes a fixed reason. A record whose stored request no longer re-derives its digest shows none of
  its content and cannot be approved.
- **Page channel only**: the password step, the 3 x 366-day limit and "approve before the start" bind the page. The CLI `review`
  command is unchanged: it asks for no password, sets no such limit and does not refuse a start at or before the approval time (see
  the rules above).

| Status | Codes |
| --- | --- |
| 400 | `price_page_input_invalid`, `platform_operation_input_invalid`, `price_input_invalid`, `price_zero_refused`, `price_page_effective_from_invalid`, `password_invalid` |
| 401 | `reauthentication_required` (not a password session) |
| 403 | `platform_operation_forbidden`, `platform_operation_self_review_forbidden` |
| 404 | bare (gate, origin, session, workspace); `platform_operation_unavailable` (no such approved-price record) |
| 409 | `price_page_product_unavailable`, `price_page_pending_exists`, `price_page_version_stale`, `price_page_until_required`, `price_page_content_mismatch`, `billing_write_conflict`, `platform_operation_not_pending`, `platform_operation_conflict`, `platform_write_conflict`, `price_version_conflict`, `price_version_sequence_invalid`, `price_window_overlap`, `price_meter_mismatch`, `price_version_not_effective`, `price_effective_time_passed` |
| 422 | `price_page_meter_unsupported`, `price_page_effective_until_too_far` |
| 429 | `rate_limited` (with `Retry-After`) |
| 503 | `price_page_unavailable` (anything else; one fixed log line) |

Tests: `price-page-http.test.ts`, `price-page-runtime.test.ts`, `features/billing/price-approvals/*.test.tsx`, and
`price-page-http.mysql.test.ts` in `npm run test:billing:mysql`.

## Verification and rollback / 验证与回滚

- Unit `platform-operations.test.ts`; `npm run test:billing:mysql`: distinct maker/checker, non-platform and revoked identities refused,
  CAS conflict and rebinding between draft and approval, replay of both steps, concurrent approvals (one applies), audit rolled back
  with the change; the enforce gate with no / not-yet-valid / two grants, no headroom and held reservations netted out.
- Application rollback: stop calling the module. A mode is undone by a new mode operation, never by editing rows. **There is no platform
  entry yet to revoke a binding** (the customer-side `revokeBinding` has no route or CLI either); until one exists a wrongly onboarded
  payer can only be kept harmless by its mode (`off`/`shadow`). Schema rollback `prisma/rollback/20261112_rollback_billing_platform_operations.sql` refuses while
  any operation row exists.
