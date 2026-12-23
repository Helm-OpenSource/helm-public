# Spend grant renewal / 消费授权换新

平台可提前为一个付款账户审批下一期消费授权。系统取授权有效期和正式价格有效期的交集，按数据库时间从旧授权切到新授权。两期共享原预算。换新不会发布价格、调整额度、恢复暂停或切换计费模式。

Use the existing [platform finance roles and CLI](../../../docs/operations/BILLING_PLATFORM_OPERATIONS.md). The CLI runs on a trusted server and accepts the operator's user ID. It checks the role and membership, not the human's identity. Keep the ordinary `spend_grant` path for initial issuance. Its duplicate guard still applies.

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

Deploy all readers and admission checks before permitting renewals. There is no migration or backfill. To stop, disable renewal writes and reject pending drafts. If successors exist, retain the linked admission checks and pause affected spending before any reader downgrade. Old readers can miss prior usage or pauses. Preserve operations, grants, holds, charges and audits. Reconcile outstanding holds under the original references.
