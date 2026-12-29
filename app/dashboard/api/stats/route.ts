import { prisma } from "@/lib/database"
import { newsletterMetrics, sentOnly } from "@/service/dashboard-metrics"
import { getSessionFromCookies } from "@/lib/dashboard/auth"
import logger from "@/lib/core/logger"
import { batchMetadata } from "@/service/database/batch-metadata"
import { getEventMetadata } from "@/lib/core/mailgun-metadata"

const log = logger.child({ path: "dashboard/api/stats" })

function percentage(value: number, total: number) {
    if (total <= 0) return 0
    return Number(((value / total) * 100).toFixed(1))
}

export async function GET() {
    try {
        const session = await getSessionFromCookies()
        if (!session) {
            return Response.json({ error: "Unauthorized" }, { status: 401 })
        }

        const now = new Date()
        const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate())
        const startOfWeek = new Date(startOfToday)
        startOfWeek.setDate(startOfWeek.getDate() - startOfWeek.getDay())
        const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1)

        const [
            totalBatches,
            totalErrors,
            metrics,
            messagesToday,
            messagesThisWeek,
            messagesThisMonth,
            recentBatches,
        ] = await Promise.all([
            prisma.newsletterBatch.count(),
            prisma.newsletterErrors.count(),
            newsletterMetrics(),
            prisma.newsletterMessages.count({ where: { ...sentOnly, created: { gte: startOfToday } } }),
            prisma.newsletterMessages.count({ where: { ...sentOnly, created: { gte: startOfWeek } } }),
            prisma.newsletterMessages.count({ where: { ...sentOnly, created: { gte: startOfMonth } } }),
            prisma.newsletterBatch.findMany({
                orderBy: [{ created: "desc" }, { id: "desc" }],
                take: 10,
                select: {
                    id: true,
                    siteId: true,
                    batchId: true,
                    fromEmail: true,
                    created: true,
                    _count: {
                        select: {
                            NewslettersMessages: true,
                            NewslettersErrors: true,
                        },
                    },
                },
            }),
        ])

        const summaries = await batchMetadata(recentBatches.map(b => b.id), getEventMetadata)
        return Response.json({
            overview: {
                ...metrics,
                totalBatches,
                totalErrors,
                sendErrorRate: percentage(totalErrors, metrics.totalMessages + totalErrors),
            },
            activity: {
                today: messagesToday,
                thisWeek: messagesThisWeek,
                thisMonth: messagesThisMonth,
            },
            recentBatches: recentBatches.map((b) => {
                const metadata = summaries.get(b.id)?.metadata
                if (!metadata) throw new Error("Missing recent batch")

                return {
                    id: b.id,
                    siteId: b.siteId,
                    batchId: b.batchId,
                    fromEmail: b.fromEmail,
                    subject: metadata.subject,
                    tags: metadata.tags,
                    created: b.created,
                    messageCount: b._count.NewslettersMessages,
                    errorCount: b._count.NewslettersErrors,
                }
            }),
        })
    } catch (error) {
        log.error(error, "Stats API error")
        return Response.json({ error: "Internal server error" }, { status: 500 })
    }
}
