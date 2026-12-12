import { prisma } from "@/lib/database"
import type { Prisma } from "@/lib/generated"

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

    // Read large bodies once per physical batch, not once per notification.
    const batchIds = [...new Set(result.map(row => row.newsletter.newsletterBatchId))]
    const batches = await prisma.newsletterBatch.findMany({
        where: { siteId, id: { in: batchIds } },
        select: { id: true, siteId: true, batchId: true, contents: true, fromEmail: true },
    })
    const byId = new Map(batches.map(batch => [batch.id, batch]))
    return result.map(row => {
        const newsletterBatch = byId.get(row.newsletter.newsletterBatchId)
        if (!newsletterBatch) throw new Error("Missing batch while reading newsletter events")
        return { ...row, newsletter: { toEmail: row.newsletter.toEmail, newsletterBatch } }
    })
}
