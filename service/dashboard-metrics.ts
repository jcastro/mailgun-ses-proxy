import { prisma } from "@/lib/database"
import { Prisma } from "@/lib/generated"
import { tryUnwrapSnsEvent } from "@/lib/core/aws-utils"

const localPrefix = "proxy-suppressed-"
export const sentOnly = { NOT: { messageId: { startsWith: localPrefix } } }

type Outcome = "delayed" | "failed" | "bounced"
type EventCount = { type: string, count: bigint }

function percentage(value: number, total: number) {
    return total > 0 ? Number((100 * value / total).toFixed(1)) : 0
}

export function recordFailure(outcomes: Map<string, Outcome>, messageId: string, rawEvent: string) {
    const type = tryUnwrapSnsEvent(rawEvent)?.eventType
    const previous = outcomes.get(messageId)
    // SES notifications may arrive late or out of order. A delay is not a terminal failure.
    if (previous === "bounced" || (previous && type === "DeliveryDelay")) return
    outcomes.set(messageId, type === "Bounce" ? "bounced" : type === "DeliveryDelay" ? "delayed" : "failed")
}

async function unresolvedFailures(newsletterBatchId?: string) {
    const outcomes = new Map<string, Outcome>()
    let cursor: { id: string, messageId: string } | undefined
    // Keep raw SES / SNS payloads out of the main aggregation and bound each read.
    const take = 500
    while (true) {
        const rows: {id: string, messageId: string, rawEvent: string}[] = await prisma.newsletterNotifications.findMany({
            where: {
                type: "failed",
                ...(cursor ? { OR: [
                    { messageId: { gt: cursor.messageId } },
                    { messageId: cursor.messageId, id: { gt: cursor.id } },
                ] } : {}),
                newsletter: {
                    newsletterBatchId, ...sentOnly,
                    notificationEvents: { none: { type: "delivered" } },
                },
            },
            select: { id: true, messageId: true, rawEvent: true },
            orderBy: [{ messageId: "asc" }, { id: "asc" }],
            take,
        })
        for (const row of rows) recordFailure(outcomes, row.messageId, row.rawEvent)
        if (rows.length < take) break
        const last = rows[rows.length - 1]
        cursor = { messageId: last.messageId, id: last.id }
    }
    let totalBounced = 0, totalDelayed = 0
    for (const outcome of outcomes.values()) {
        if (outcome === "bounced") totalBounced++
        if (outcome === "delayed") totalDelayed++
    }
    return { totalBounced, totalDelayed, totalFailed: outcomes.size - totalDelayed }
}

async function readMetrics(newsletterBatchId?: string) {
    const filter = newsletterBatchId === undefined ? Prisma.empty
        : Prisma.sql`JOIN NewsletterMessages m ON m.messageId = n.messageId AND m.newsletterBatchId = ${newsletterBatchId}`
    const [totalMessages, totalSuppressed, counts, failures] = await Promise.all([
        prisma.newsletterMessages.count({ where: { newsletterBatchId, ...sentOnly } }),
        prisma.newsletterMessages.count({ where: { newsletterBatchId, messageId: { startsWith: localPrefix } } }),
        prisma.$queryRaw<EventCount[]>`
            SELECT n.type, COUNT(DISTINCT n.messageId) AS count
            FROM NewsletterNotifications n ${filter}
            WHERE n.messageId NOT LIKE ${localPrefix + "%"} AND n.type <> 'failed'
            GROUP BY n.type`,
        unresolvedFailures(newsletterBatchId),
    ])
    const unique = new Map(counts.map(row => [row.type, Number(row.count)]))
    const totalDelivered = unique.get("delivered") ?? 0
    const totalOpened = unique.get("opened") ?? 0
    const totalClicked = unique.get("clicked") ?? 0
    const totalComplaints = unique.get("complained") ?? 0
    const totalUnsubscribed = unique.get("unsubscribed") ?? 0
    return {
        totalMessages, totalSuppressed, totalAccepted: unique.get("accepted") ?? 0,
        totalDelivered, totalOpened, totalClicked, totalComplaints, totalUnsubscribed, ...failures,
        deliveryRate: percentage(totalDelivered, totalMessages),
        openRate: percentage(totalOpened, totalDelivered || totalMessages),
        clickRate: percentage(totalClicked, totalDelivered || totalMessages),
        bounceRate: percentage(failures.totalBounced, totalMessages),
        complaintRate: percentage(totalComplaints, totalMessages),
        unsubscribeRate: percentage(totalUnsubscribed, totalDelivered || totalMessages),
    }
}

// Coalesce overview refreshes across tabs. Never cache raw payloads or per-batch data.
let overview: { expires: number, value: ReturnType<typeof readMetrics> } | undefined
export function newsletterMetrics(newsletterBatchId?: string) {
    if (newsletterBatchId !== undefined) return readMetrics(newsletterBatchId)
    if (overview && overview.expires > Date.now()) return overview.value
    const value = readMetrics()
    overview = { value, expires: Date.now() + 15_000 }
    value.catch(() => { if (overview?.value === value) overview = undefined })
    return value
}
