-- Keep day/week/month counts on the index, including the local-omission filter.
ALTER TABLE `NewsletterMessages`
    ADD INDEX `NewsletterMessages_created_messageId_idx` (`created`, `messageId`),
    ALGORITHM=INPLACE, LOCK=NONE;
