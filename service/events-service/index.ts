import { createEventProcessor } from "@/lib/core/event-processor"
import { classifyNotificationSuppression, type NotificationEvent } from "@/lib/core/aws-utils"
import { getNewsletterMessage, saveNewsletterNotification, prisma } from "../database/db"
import { applyNewsletterSuppression } from "../suppression-service"
import { recoverDispatch } from "../database/dispatch"
import { suppressionCommitted } from "../active-suppressions"
import logger from "@/lib/core/logger"

function isGhostNewsletterEvent(event: NotificationEvent) {
    return Boolean(event.tags.siteId?.length && event.tags.batchId?.length)
}

async function saveNewsletterNotificationWithSuppression(event: NotificationEvent) {
    const decision = classifyNotificationSuppression(event)
    try {
        // Most events only need the unique insert, not a transaction and a pre-read.
        if (!decision) {
            await saveNewsletterNotification(event)
            return
        }
        const row = await prisma.$transaction(async tx => {
            await saveNewsletterNotification(event, tx)
            return applyNewsletterSuppression(event, decision, tx)
        })
        if (row?.active) {
            suppressionCommitted(row)
            const { siteId, reason, failureCount } = row
            logger.warn({ siteId, reason, failureCount }, "recipient added to local suppression list")
        }
    } catch (error) {
        // The unique constraint serializes competing deliveries. Check outside the
        // rolled-back transaction; unrelated constraint failures must still retry.
        if ((error as { code?: string })?.code !== "P2002") throw error
        const existing = await prisma.newsletterNotifications.findUnique({
            where: { notificationId: event.notificationId },
            select: { messageId: true, type: true },
        })
        if (!existing || existing.messageId !== event.messageId || existing.type !== event.type) throw error
    }
}

/**
 * Standardized handler for newsletter-related SES notification events.
 */
export const handleNewsletterEmailEvent = createEventProcessor({
    name: "newsletter-events",
    lookupMessage: getNewsletterMessage,
    recoverMessage: recoverDispatch,
    saveNotification: saveNewsletterNotificationWithSuppression,
    shouldProcessEvent: isGhostNewsletterEvent,
})
