import { prisma } from "@/lib/database"
import type { Prisma } from "@/lib/generated"
import { batchMetadata } from "../database/batch-metadata"
import { getEventMetadata } from "@/lib/core/mailgun-metadata"

type Page = Pick<Prisma.NewsletterNotificationsFindManyArgs, "skip" | "take" | "orderBy" | "where">

export async function eventRows(page: Page, siteId?: string) {
    const result = await prisma.newsletterNotifications.findMany({
        ...page,
        select: {
            id: true, type: true, messageId: true, notificationId: true, timestamp: true, created: true, rawEvent: true,
            newsletter: { select: { toEmail: true, newsletterBatchId: true } },
        },
    })
    if (!result.length) return []

    const byId = await batchMetadata(result.map(row => row.newsletter.newsletterBatchId), getEventMetadata, siteId)
    return result.map(row => {
        const newsletterBatch = byId.get(row.newsletter.newsletterBatchId)
        if (!newsletterBatch) throw new Error("Missing batch while reading newsletter events")
        return { ...row, newsletter: { toEmail: row.newsletter.toEmail, newsletterBatch } }
    })
}
