import { prisma } from "@/service/database/db";
import logger from "@/lib/core/logger";

const log = logger.child({ path: "service/stats-service" })

// Older API clients and mocks only know count (including local suppressions).
type Usage = {
    status: string
    data: {
        forRange: { gte: Date, lte: Date }
        message: string
        count: number
        suppressed?: number
        sent?: number
        timestamp: string
    }
}

export async function getNewsletterUsage(input: { from: number; to: number; siteId: string }): Promise<Usage> {
    log.debug({ input }, "[getNewsletterUsage] input parameters")
    const searchParam = {
        where: {
            created: {
                gte: new Date(input.from),
                lte: new Date(input.to),
            },
            newsletterBatch: {
                siteId: input.siteId
            }
        },
    }
    const [usageCount, suppressed] = await prisma.$transaction([
        prisma.newsletterMessages.count(searchParam),
        prisma.newsletterMessages.count({
            where: { ...searchParam.where, messageId: { startsWith: "proxy-suppressed-" } },
        }),
    ])
    return {
        status: "ok",
        data: {
            forRange: { ...searchParam.where.created },
            message: "newsletter usage",
            count: usageCount,
            suppressed,
            sent: usageCount - suppressed,
            timestamp: new Date().toISOString(),
        },
    }
}
