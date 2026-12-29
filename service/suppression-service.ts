import type { NotificationEvent, SuppressionDecision } from "@/lib/core/aws-utils"
import { Prisma } from "@/lib/generated"
import {
    getNewsletterMessageForSuppression,
    upsertRecipientSuppression,
} from "./database/db"

const DEFAULT_TRANSIENT_BOUNCE_THRESHOLD = 3

function getTransientBounceThreshold() {
    const parsed = Number(process.env.SUPPRESSION_TRANSIENT_BOUNCE_THRESHOLD)
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_TRANSIENT_BOUNCE_THRESHOLD
}

export async function applyNewsletterSuppression(
    event: NotificationEvent,
    decision: SuppressionDecision,
    db: Prisma.TransactionClient,
) {
    const message = await getNewsletterMessageForSuppression(event.messageId, db)
    if (!message) return

    const threshold = getTransientBounceThreshold()
    return upsertRecipientSuppression({
        siteId: message.newsletterBatch.siteId,
        email: message.toEmail,
        reason: decision.reason,
        source: decision.source,
        active: decision.shouldSuppress,
        incrementFailureCount: decision.incrementFailureCount,
        activateAtFailureCount: decision.incrementFailureCount ? threshold : undefined,
        lastEventType: event.type,
        lastMessageId: event.messageId,
        lastNewsletterBatchId: message.newsletterBatchId,
        metadata: decision.metadata,
    }, db)
}
