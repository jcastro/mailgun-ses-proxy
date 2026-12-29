import { prisma } from "@/lib/database"
import { newsletterMetrics } from "@/service/dashboard-metrics"
import { getSessionFromCookies } from "@/lib/dashboard/auth"
import { dashboardPage } from "@/lib/dashboard/pagination"
import logger from "@/lib/core/logger"
import { getMailgunMessageMetadata } from "@/lib/core/mailgun-metadata"
import { batchMetadata } from "@/service/database/batch-metadata"
import { NextRequest } from "next/server"

const log = logger.child({ path: "dashboard/api/newsletters/[id]" })

type PathParam = { params: Promise<{ id: string }> }

export async function GET(req: NextRequest, { params }: PathParam) {
    try {
        const session = await getSessionFromCookies()
        if (!session) {
            return Response.json({ error: "Unauthorized" }, { status: 401 })
        }

        const { id } = await params
        const searchParams = req.nextUrl.searchParams
        const { page, limit } = dashboardPage(searchParams)
        const errorPage = dashboardPage(searchParams, true)

        const batch = (await batchMetadata([id], getMailgunMessageMetadata)).get(id)

        if (!batch) {
            return Response.json({ error: "Batch not found" }, { status: 404 })
        }

        const [metrics, messages, totalErrors, errors] = await Promise.all([
            newsletterMetrics(id),
            prisma.newsletterMessages.findMany({
                where: { newsletterBatchId: id },
                orderBy: [{ created: "desc" }, { id: "desc" }],
                skip: (page - 1) * limit,
                take: limit,
                select: {
                    id: true,
                    messageId: true,
                    toEmail: true,
                    created: true,
                    notificationEvents: {
                        orderBy: [{ timestamp: "desc" }, { id: "desc" }],
                        take: 1,
                        select: {
                            type: true,
                            timestamp: true,
                        },
                    },
                    _count: {
                        select: { notificationEvents: true },
                    },
                },
            }),
            prisma.newsletterErrors.count({ where: { newsletterBatchId: id } }),
            prisma.newsletterErrors.findMany({
                where: { newsletterBatchId: id },
                orderBy: [{ created: "desc" }, { id: "desc" }],
                skip: (errorPage.page - 1) * errorPage.limit,
                take: errorPage.limit,
                select: {
                    id: true,
                    toEmail: true,
                    error: true,
                    created: true,
                    messageId: true,
                },
            }),
        ])
        const { metadata } = batch
        const records = metrics.totalMessages + metrics.totalSuppressed

        return Response.json({
            batch: {
                id: batch.id,
                siteId: batch.siteId,
                batchId: batch.batchId,
                fromEmail: batch.fromEmail,
                created: batch.created,
                subject: metadata.subject,
                tags: metadata.tags,
                recipientCount: metadata.recipientCount,
                testMode: metadata.testMode,
                trackingOpens: metadata.trackingOpens,
                deliveryTime: metadata.deliveryTime,
            },
            metrics: {
                ...metrics,
                totalErrors,
                totalComplained: metrics.totalComplaints,
            },
            messages: {
                data: messages.map((m) => ({
                    id: m.id,
                    messageId: m.messageId,
                    toEmail: m.toEmail,
                    created: m.created,
                    latestEvent: m.notificationEvents[0]?.type,
                    latestEventAt: m.notificationEvents[0]?.timestamp,
                    eventCount: m._count.notificationEvents,
                })),
                pagination: {
                    page,
                    limit,
                    total: records,
                    totalPages: Math.ceil(records / limit),
                },
            },
            errors: {
                data: errors,
                total: totalErrors,
                pagination: {
                    ...errorPage, total: totalErrors,
                    totalPages: Math.ceil(totalErrors / errorPage.limit),
                },
            },
        })
    } catch (error) {
        log.error(error, "Newsletter detail API error")
        return Response.json({ error: "Internal server error" }, { status: 500 })
    }
}
