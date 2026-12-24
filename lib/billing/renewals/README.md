# Spend grant renewal / 消费授权换新

平台可提前为一个付款账户审批下一期消费授权。系统取授权有效期和正式价格有效期的交集，按数据库时间从旧授权切到新授权。两期共享原预算。换新不会发布价格、调整额度、恢复暂停或切换计费模式。

Use the existing [platform finance roles and CLI](../../../docs/operations/BILLING_PLATFORM_OPERATIONS.md). The CLI runs on a trusted server and accepts the operator's user ID. It checks the role and membership, not the human's identity. Keep the ordinary `spend_grant` path for initial issuance. Its duplicate guard still applies.

## Reader rollout

**先迁移，再确认每个读端。** 运行 `npm run db:migrate` 新增空表，不回填、不复制原预算。
由部署控制器从实际服务清单列出全部询价、预占、余额估算和平台操作实例，包含后台进程与同一服务的各副本。
逐个升级并核实健康状态、旧版本已退出后，由部署控制器对该实例执行确认命令。缺少任何确认时，新批准返回
`renewal_readers_not_ready`。缺表或无读取权限也会拒绝写入。制单、拒绝、旧决定重放和回查无需开启新批准。

Only the trusted deployment controller can attest to the inventory and completion of each replacement. It must
drain old processes and verify the deployed artifact before confirming each role on each instance. Core cannot
discover unlisted hosts. Never infer the inventory from responding nodes. Grant the controller SELECT, INSERT,
UPDATE and DELETE only on `BillingRenewalRollout` via its dedicated `BILLING_RENEWAL_ROLLOUT_DATABASE_URL`.
Give the platform principal SELECT only on that table. Do not pass the deployment credential to billing operators
or the application. Existing metering and settlement principals need no access to this table.

The inventory file is a JSON array, for example
`["quote/api-1","reserve/api-1","reserve/worker-1","balance/web-1","platform/ops-1"]`.
Use stable non-sensitive instance labels. The deployment CLI never takes a ready flag.

```bash
npm run billing:renewal-readers -- begin "$INVENTORY"
npm run billing:renewal-readers -- status
# On the controller, confirm each verified replacement with its registered role/instance.
npm run billing:renewal-readers -- confirm "$GENERATION" "$READER"
```

An existing generation cannot be overwritten. A repeated receipt for one instance never counts for another.
On a topology change, restore or downgrade, **close before replacing any reader**, then start a fresh inventory.
The approval transaction holds a shared lock on this generation, binds it to the preview and records it in the audit.
Re-preview after a generation change. A completed operation still replays after closure.

## 操作步骤 / Operator workflow

1. 取得原付款账户、有效绑定和前一份授权的 ID 与版本。按[正式价回查](../../../docs/operations/BILLING_PRICE_GRANTS.md)确认新版本 ID、摘要、计费事件和单位。不要把试算价或手填金额作为定价依据。
2. 制单人先预检，逐户核对原授权、可用截止时间、下一期授权、审批凭据和沿用的单笔、日、月上限。确认后重复原命令并带上对应的两个摘要。复核人须用同一文件单独预检，再使用自己预检得到的摘要复核。换新后保留原授权，等它自然到期。不要撤销前序授权来完成切价。
3. 遇到连接中断或结果未知时，先用原清单和原业务单号只读回查。保留原操作标识及内容。不得换号重发、自动补扣或释放。

A synthetic list contains 1–500 entries with distinct predecessors. Replace every placeholder, including the digest and UTC times. No amount is accepted.

```json
{
  "evidenceRef": "decision:synthetic",
  "entries": [{
    "kind": "spend_grant_renewal",
    "workspaceId": "workspace-example",
    "payerAccountId": "payer-example",
    "expectedPayerVersion": 3,
    "bindingId": "binding-example",
    "expectedBindingVersion": 1,
    "previousGrantId": "grant-example",
    "expectedGrantVersion": 3,
    "productCode": "synthetic.parse",
    "billingEventRef": "event:parsed",
    "meterUnit": "document",
    "priceVersionId": "price-example",
    "priceContentHash": "<64 lowercase hex digits>",
    "validFrom": "2033-05-15T04:00:00.000Z",
    "validUntil": "2033-06-15T04:00:00.000Z"
  }]
}
```

```bash
npm run billing:platform-ops -- --command=renewal-draft --list-file="$LIST" --actor-user-id="$MAKER"
npm run billing:platform-ops -- --command=renewal-review --list-file="$LIST" --actor-user-id="$CHECKER" \
  --decision=approve --review-evidence-ref="$REVIEW_REF"
# For each write, append --apply --list-sha="$LIST_SHA" --plan-sha="$PLAN_SHA" to that step's command.
# The following commands are read-only.
npm run billing:platform-ops -- --command=renewal-check --list-file="$LIST" --actor-user-id="$CHECKER"
npm run billing:platform-ops -- --command=reservation-check --actor-user-id="$CHECKER" \
  --workspace-id="$WORKSPACE_ID" --payer-account-id="$PAYER_ID" --operation-ref="$ORIGINAL_OPERATION"
```

- The two write commands preview by default. The file digest binds the bytes. The plan digest also binds the actor, step, decision, evidence and preview. A stale digest stops the batch before writes. A valid list can contain refused entries. **Applying a mixed plan processes the eligible entries independently**. Check each result by workspace, predecessor and operation. Exit 1 indicates at least one refusal or unknown outcome, exit 2 indicates usage errors. A successful draft grants no spending authority.
- Under the payer lock the service verifies the governing workspace, active binding, payer and grant versions, the entire proposed window and price approval. A different checker approves before cutover. Both finance roles must still be active. A checker can reject a stale draft with `--decision=reject`. A changed decision needs a new ruling. A completed request replays only with the original request and corresponding actor and review evidence.
- The immutable platform operation stores `previousGrantId` in its request and the successor ID in `resultRef`. Both audits and the grant commit together. Read back `operationId`, `state`, `reviewEvidenceRef`, `previous` and `successor`. The two windows show grant IDs, current state and version, price version number, ID and digest, nominal validity, price validity and their intersection `[usableFrom, usableUntil)`. An applied receipt is historical. A row marked active may still be in the future or blocked by a paused predecessor.
- `reservation-check` takes the exact original workspace, payer and operation reference. Add `--reservation-id` if known. It verifies the original binding, grant, price digest, quantity, cap and period keys, even after later changes. Its `grantVersion` and `payerBindingVersion` are frozen values. The cap is the original hold. For final amounts and payment evidence use [reconciliation](../../../docs/operations/BILLING_RESERVATIONS.md). No result, a mismatch or an unknown state requires investigation.

## 时间和预算 / Admission

The draft records the effective limits and a digest of every predecessor ID and version. Approval checks both again under
the payer lock. If a predecessor changes, even if its limits are later restored, reject the draft and use a new ruling.
This also applies to pending drafts without a recorded budget. Historical decisions remain readable and replayable.
Usage in a period changes the available budget at reservation time without invalidating the draft.

Initial issue and renewal both reject overlapping usable windows for a payer, event and unit, including other products.
The switch to enforce and pending balance estimates check predecessors just like quote. A blocked successor cannot
satisfy readiness or supply a pending price. The pending amount is unavailable until the meter is usable again.

The successor starts exactly when the preceding grant or its bound price ends, whichever comes first. Its entire interval must fit one approved price for the same product, event and unit. A shorter grant may renew within the same approved price. Both sides of the boundary must have formal price evidence. No automatic conversion of legacy estimates is provided.

`quote` and a new `reserve` require a single matching active grant for that payer, event and meter unit at database UTC time. The successor ID is deterministically derived from its predecessor, enforcing one successor by primary key. Consumers must use the issued ID. The meter verifies the linked rows without reading platform approvals or changing the wire format. Pausing or revoking an ancestor blocks descendants. Resume a paused predecessor explicitly while it and its price are still valid. A missed deadline or terminal revocation requires operator review.

Under the payer lock, admission uses the tightest linked limits and subtracts settled and still reserved amounts for the same mode and Shanghai day or month. Only the current grant's own counters change. For a 10,000 fen monthly cap, 8,000 settled and 1,950 held leave 50. An 80 fen request fails until enough is released. Existing holds settle or release against their original price, mode and periods. Shadow holds cannot consume enforce limits.

首个用量时间、跨日拆分、证据不足和迟到首单的处理由上游另行裁定。此接口不接受回填时间，也不为缺少原预占的迟到用量选择费率。已有预占可以按原请求重放。核对结果不证明业务实际发生或已付款。

## Verification and rollback / 验证与回退

Run `npm run test -- lib/billing/renewals/` and `npm run test:billing:mysql` with an isolated migrated synthetic database. The integration suite drives the platform CLI and checks refusals, independent receipts, concurrent approval and reservations, the millisecond boundary, old snapshots, mode and period separation, partial settlement and transaction rollback.

The blocking upgrade job runs `npm run test:billing:upgrade` on a fresh, isolated MySQL service. It boots the
pre-renewal Core at `08c28bba964472edf6e0c84e4eae148bd527cb50` with its own client and migrations, creates usage
through the old APIs and runs the candidate's `db:migrate` on the same database. The older release cannot draft a
renewal. The synthetic unpinned-draft test covers compatibility only. A missing, skipped, failed or wrong-revision
upgrade receipt fails the gate. The native GitHub Actions Build and Test jobs also require this gate. When using an external CI provider, require the Billing Renewal Upgrade check separately on the same candidate.

回退前先执行 `npm run billing:renewal-readers -- close "$GENERATION"` 关闭新批准。若已产生后继，必须先暂停受影响的消费，
确认无旧读端在提供服务后再恢复。保留原单、审批、审计和预算，按原业务单号核对未决预占。
Closing approvals does not suspend spending on existing successors. Reject pending drafts. If successors exist, retain the linked admission checks and pause affected spending before any reader downgrade. Old readers can miss prior usage or pauses. Preserve operations, grants, holds, charges and audits. Reconcile outstanding holds under the original references.

仅当清单已关闭且没有待审或已批准的换新时，才可在停止部署和审批写入、等待在途事务结束后执行[结构回滚](../../../prisma/rollback/20261224_rollback_billing_renewal_rollout.sql)。已有后继时保留表和关联校验，向前修复。
For a schema rollback, close the inventory and drain all writers. Use a stop-on-error client before reverting earlier billing migrations. Pending or approved renewals block the rollback.
