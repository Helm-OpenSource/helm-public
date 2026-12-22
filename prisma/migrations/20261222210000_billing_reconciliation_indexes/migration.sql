-- Seek within one workspace and count only the current page's operations across the requested days.
ALTER TABLE `BillingReservation`
  ADD INDEX `BillingReservation_workspace_day_time_id_idx` (`subjectWorkspaceId`, `dayKey`, `reservedAt`, `id`),
  ADD INDEX `BillingReservation_workspace_operation_day_idx` (`subjectWorkspaceId`, `operationRef`, `dayKey`),
  ALGORITHM=INPLACE, LOCK=NONE;
