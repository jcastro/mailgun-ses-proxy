CREATE TABLE `NewsletterDispatch` (
    `id` CHAR(36) NOT NULL,
    `deliveryKey` CHAR(64) NOT NULL,
    `newsletterBatchId` VARCHAR(191) NOT NULL,
    `confirmed` BOOLEAN NOT NULL DEFAULT false,
    `created` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (`id`),
    UNIQUE INDEX `NewsletterDispatch_deliveryKey_key` (`deliveryKey`),
    INDEX `NewsletterDispatch_newsletterBatchId_idx` (`newsletterBatchId`),
    INDEX `NewsletterDispatch_confirmed_created_idx` (`confirmed`, `created`),
    CONSTRAINT `NewsletterDispatch_newsletterBatchId_fkey`
        FOREIGN KEY (`newsletterBatchId`) REFERENCES `NewsletterBatch`(`id`)
        ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
