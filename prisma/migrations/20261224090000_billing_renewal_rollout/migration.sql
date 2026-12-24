-- No seed: only the deployment controller may publish the complete inventory and its receipts.
CREATE TABLE `BillingRenewalRollout` (
    `id` TINYINT NOT NULL,
    `generation` CHAR(36) NOT NULL,
    `inventory` JSON NOT NULL,
    `confirmed` JSON NOT NULL,
    PRIMARY KEY (`id`),
    CONSTRAINT `BillingRenewalRollout_singleton` CHECK (`id` = 1)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
