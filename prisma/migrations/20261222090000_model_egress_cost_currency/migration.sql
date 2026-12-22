-- Per-currency model egress receipts: widens two CHECK constraints of ModelEgressReceipt.
--
-- A terminal receipt may record its cost in USD or CNY, where the original constraints of
-- 20260723230000_caio_model_egress_governance admit USD only. Every other clause of both constraints is copied
-- unchanged from that migration; only the two `costCurrency` clauses change. No row is written, and every existing
-- row satisfies the new definitions.
--
-- Both constraints are dropped and re-added in ONE statement, so the table is never without them. Adding a CHECK
-- makes MySQL 8 validate every row with ALGORITHM=COPY: the table is copied once, reads continue and writes wait
-- for the copy (LOCK=SHARED). The append-only triggers on the table are kept and do not fire during the copy.
--
-- Rollback: prisma/rollback/20261222_rollback_model_egress_cost_currency.sql (refuses while any receipt records a
-- non-USD cost; then the only path is forward).

ALTER TABLE `ModelEgressReceipt`
  DROP CHECK `ModelEgressReceipt_state_chk`,
  ADD CONSTRAINT `ModelEgressReceipt_state_chk`
    CHECK (
      `sequence` IN (1, 2)
      AND `phase` IN ('DISPATCH_STARTED', 'TERMINAL')
      AND `outcome` IN ('UNKNOWN', 'SUCCESS', 'FAILURE', 'PARTIAL')
      AND `resolutionSource` IN ('NONE', 'INVOKE', 'RECONCILE')
      AND `requestDisposition` IN ('NOT_ACCEPTED', 'ACCEPTED', 'UNKNOWN')
      AND `deploymentForm` IN ('LOCAL', 'PRIVATE_DEPLOYMENT', 'DOMESTIC_CLOUD', 'FOREIGN_CLOUD')
      AND `jurisdiction` IN ('CUSTOMER_PREMISES', 'DOMESTIC', 'FOREIGN')
      AND `costBand` IN ('UNKNOWN', 'ZERO', 'LOW', 'MEDIUM', 'HIGH')
      AND (`latencyMs` IS NULL OR `latencyMs` >= 0)
      AND (`promptTokens` IS NULL OR `promptTokens` >= 0)
      AND (`completionTokens` IS NULL OR `completionTokens` >= 0)
      AND (`actualCostUsdMicros` IS NULL OR `actualCostUsdMicros` >= 0)
      AND (`costCurrency` IS NULL OR `costCurrency` IN ('USD', 'CNY'))
      AND (`finishedAt` IS NULL OR `finishedAt` >= `startedAt`)
      AND `recordedAt` >= `startedAt`
    ),
  DROP CHECK `ModelEgressReceipt_phase_shape_chk`,
  ADD CONSTRAINT `ModelEgressReceipt_phase_shape_chk`
    CHECK (
      (
        `sequence` = 1
        AND `phase` = 'DISPATCH_STARTED'
        AND `outcome` = 'UNKNOWN'
        AND `previousReceiptId` IS NULL
        AND `previousReceiptHash` IS NULL
        AND `dispatchGatewayRef` IS NULL
        AND `dispatchRuntimeHash` IS NULL
        AND `dispatchClaimHash` IS NULL
        AND `resolutionSource` = 'NONE'
        AND `requestDisposition` = 'UNKNOWN'
        AND `providerRequestRefHash` IS NULL
        AND `finishedAt` IS NULL
        AND `latencyMs` IS NULL
        AND `promptTokens` IS NULL
        AND `completionTokens` IS NULL
        AND `actualCostUsdMicros` IS NULL
        AND `costCurrency` IS NULL
        AND `pricingVersion` IS NULL
        AND `costBand` = 'UNKNOWN'
        AND `errorCode` IS NULL
        AND `fallbackTargetRouteRef` IS NULL
        AND `fallbackReason` IS NULL
      )
      OR
      (
        `sequence` = 2
        AND `phase` = 'TERMINAL'
        AND `outcome` IN ('SUCCESS', 'FAILURE', 'PARTIAL')
        AND `previousReceiptId` IS NOT NULL
        AND `previousReceiptHash` IS NOT NULL
        AND `dispatchGatewayRef` IS NOT NULL
        AND `dispatchRuntimeHash` IS NOT NULL
        AND `dispatchClaimHash` IS NOT NULL
        AND `resolutionSource` IN ('INVOKE', 'RECONCILE')
        AND `requestDisposition` IN ('ACCEPTED', 'NOT_ACCEPTED')
        AND `finishedAt` IS NOT NULL
        AND `actualCostUsdMicros` IS NOT NULL
        AND `costCurrency` IN ('USD', 'CNY')
        AND `pricingVersion` IS NOT NULL
      )
    );
