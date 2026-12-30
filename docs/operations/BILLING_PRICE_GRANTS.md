---
status: active / formed-needs-next-layer
owner: helm-core
created: 2026-11-10
review_after: 2026-12-10
public_safety: Public source contract and synthetic test verification only. No real price, deployment approval, payment, credential or customer data.
---

# Billing price versions and spend grants / 价格版本与消费授权

Billing V1 S3-a (Core), migration `20261110180000_billing_price_grants`, `lib/billing/grants/price-grants.ts`. No reservation, charge,
route, UI or real price. 只提供价格版本与授权原语，所有授权默认关闭、额度 0。

[个人分段预付候选 / Consumer windows](../../lib/billing/prepaid/README.md) tests scheduled grants with separate activation evidence. Production entry remains disabled.

- **Price versions**: `BillingProduct` and `BillingPriceVersion` (event, meter unit, acceptance, scope, `numerator/denominator` fen,
  `half_up`, effective window, `approvalRef`, `contentHash`) reject UPDATE/DELETE. `publishPriceVersion` (`SYSTEM` actor) appends
  version N after N-1 under the product lock; same content replays, other content `price_version_conflict`. No AuditLog (workspace-scoped).
- **Approved billing price / 正式计费价**. Only the [platform maker/checker path](BILLING_PLATFORM_OPERATIONS.md) can issue one.
  Unlabelled catalog rows and planning estimates retain their v1 hashes and references. They never qualify, even at the same rate.
  Approved prices use a separate v2 hash covering `approved_billing_price` and the price terms. The immutable operation stores
  the label and approval evidence. No schema change, backfill or change to the grant, reservation or settlement paths.
- **Historical lookup / 历史回查**. Server-only `readApprovedBillingPrice(client, input)` in `lib/billing/platform/approved-price.ts`
  takes `productCode`, `billingEventRef`, `meterUnit`, UTC `at` (Date) and positive `quantity` (bigint). Supply both
  `priceVersionId` and `priceContentHash` from an existing record to verify an exact replay. A mismatch never falls back to another price.
  Before lookup, validate the event and unit with the same rules as `normalizePriceVersion` (`price_input_invalid`).
  计费事件引用为 1–191 个 ASCII 字符，以字母或数字开头，其余可用字母、数字和 `._:/-`。
  单位为 1–32 个字符，以小写英文字母开头，其余可用小写英文字母、数字和下划线。格式合法但与原价不符时返回 `price_meter_mismatch`。
  Require one workspace price at the given instant in `[effectiveFrom, effectiveUntil)`, reviewed no later than that instant.
  New platform approvals require a finite end. Historical `null` ends remain open for lookup and conflict checks.
  Return the immutable version, rate, acceptance and approval references, review time and the line amount rounded once to fen.
  按每条记录原计量时点和数量重算，保留版本 ID、摘要和审批依据。缺价、区间重叠、审批不完整、事件或单位不符均拒绝。
  调用方负责取可信计量时间并校验访问权限。此函数只读，不提供扣款授权。回退时停用该查询和正式价发布，保留已有引用。
- **Grants**: one payer, product and **price version** for life; created `disabled` with limits 0 (`perCharge <= daily <= monthly`) by
  OWNER/BILLING_ADMIN (S0 §6), human only; same key + content replays. `changeSpendGrant` (activate/pause/resume/revoke/set_limits) is
  `expectedVersion` CAS on database UTC time with AuditLog. The update trigger freezes binding, validity, evidence and creator, requires
  `version + 1`, allows only the service transitions and makes revoked/expired terminal. Standard grants refuse scheduled triggers and consumer prices.
- **Use gate** `lockSpendGrantForUseInTransaction` (S3-b): `PayerAccount FOR UPDATE`, grant `FOR SHARE`, refuses `payer_billing_off`; the
  use names price version, billing event, meter unit and quantity, and the gate **computes `chargeFen` from the bound price row** (a caller
  amount is never trusted). The use time is `UTC_TIMESTAMP(3)` read in the transaction (never a caller value); `usedFen` comes from the
  caller's locked BudgetBucket rows (`lockUsedFen`), then validity and per-charge/daily/monthly are checked. A charge that rounds to 0
  refuses `grant_charge_zero` (S3-b policy: never reserved as free). Returns the grant row, `chargeFen`, price `contentHash`, `at` and
  Asia/Shanghai `periodKeys`; see [reservations](BILLING_RESERVATIONS.md) for the full lock order.
- **Races**: writes and uses both lock PayerAccount first, so a revoke waits for an in-flight use (and a use behind a revoke sees it);
  of two writers on one version one wins (`grant_version_conflict`). No automatic retry.
- **Verify / rollback**: unit `price-grants.test.ts`; `npm run test:billing:mysql` (CI `model-egress-mysql`). Rollback: stop calling the
  service; `prisma/rollback/20261110_rollback_billing_price_grants.sql` refuses while any row exists.
- **Platform path (E1b)**: `publishPriceVersionInTransaction`, `createSpendGrantInTransaction` and `changeSpendGrantInTransaction` with
  authority `platform_checker` back the maker/checker CLI ([platform operations](BILLING_PLATFORM_OPERATIONS.md)). Approved prices
  can also be submitted and reviewed on a default-off page with session routes (same document); spend grants have no route.
- **Not here**: charge posting (S3-b2), price retirement, `expired` sweep, consumer grants, Pack event contract, routes.
  Before any route lets a service publish prices, the `SYSTEM` actor must be authenticated by `BillingServiceGrant` (S0 §5). The
  approved-price page is not such a route: a signed-in maker drafts, a different signed-in checker approves after typing the
  password again, and publishing still runs only inside `reviewPlatformOperation`. Two concurrent
  first-version publishes of one product may fail once with `billing_write_conflict`; retrying is safe (replay).
