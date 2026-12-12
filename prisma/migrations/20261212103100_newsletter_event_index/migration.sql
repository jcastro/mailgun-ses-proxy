-- Count unique messages per event type without reading the raw-event payload.
ALTER TABLE `NewsletterNotifications`
    ADD INDEX `NewsletterNotifications_type_messageId_idx` (`type`, `messageId`),
    ALGORITHM=INPLACE, LOCK=NONE;
