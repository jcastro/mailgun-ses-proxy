-- Leave historical and preview rows outside the publication uniqueness constraint.
ALTER TABLE `NewsletterBatch`
    ADD COLUMN `metadata` LONGTEXT NULL,
    ADD COLUMN `requestKey` CHAR(64) NULL,
    ADD COLUMN `queueMessageId` VARCHAR(191) NULL,
    ADD UNIQUE INDEX `NewsletterBatch_requestKey_key` (`requestKey`);
