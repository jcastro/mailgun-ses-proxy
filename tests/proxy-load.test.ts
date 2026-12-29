import { describe, expect, it, vi } from "vitest"
import { eventRows } from "@/service/events-service/event-data"
import { newsletterMetrics } from "@/service/dashboard-metrics"
import { classifyNotificationSuppression, formatAsMailgunEvent, parseNotificationEvent, preparePayloadIterator } from "@/lib/core/aws-utils"

// No network, stored mail, or production secrets. Use a fresh process for comparisons.
const profile = process.env.PROXY_BENCH === "1"
const batches = profile ? 100 : 12
const failures = profile ? 100_000 : 1_500
const state = vi.hoisted(() => ({ read: 0, largest: 0, heap: 0 }))

function heap() {
    if (!profile) return 0
    if (!global.gc) throw new Error("Run Vitest with --execArgv=--expose-gc")
    global.gc()
    return process.memoryUsage().heapUsed
}

vi.mock("@/lib/database", () => ({
    prisma: {
        $queryRaw: async () => [],
        newsletterMessages: { count: async () => 0 },
        newsletterNotifications: {
            async findMany({ take, select }: { take: number, select: { newsletter?: unknown } }) {
                if (select.newsletter) return Array.from({ length: take }, (_, n) => ({
                    id: String(n), type: "opened", messageId: String(n), created: new Date(), timestamp: new Date(),
                    rawEvent: '{"eventType":"Open"}',
                    newsletter: { toEmail: n + "@example.org", newsletterBatchId: String(n % batches) },
                }))
                if (state.read === failures) {
                    state.heap = heap()
                    return []
                }
                return Array.from({ length: Math.min(take, failures - state.read) }, () => ({
                    id: String(state.read), messageId: String(state.read++).padStart(36, "0"),
                    rawEvent: '{"eventType":"Bounce"}',
                }))
            },
        },
        newsletterBatch: {
            async findMany({ where, select }: { where: { id: { in: string[] } }, select: { metadata?: boolean } }) {
                const ids = where.id.in
                if (select.metadata) return ids.map(id => ({ id, metadata: null }))
                state.largest = Math.max(state.largest, ids.length)
                return ids.map(id => ({
                    id, siteId: "test", batchId: "campaign", fromEmail: "from@example.org",
                    contents: JSON.stringify({ subject: "batch-" + id, html: "x".repeat(profile ? 262144 : 1024) }),
                }))
            },
        },
    },
}))

describe("synthetic proxy workloads", () => {
    it("keeps the correct subject for 1,000 events across physical batches", async () => {
        const start = heap()
        const rows = await eventRows({ take: 1000 }, "test")
        const delta = heap() - start
        const items = formatAsMailgunEvent(rows, "https://example.org").items
        expect(items).toHaveLength(1000)
        expect(state.largest).toBeLessThanOrEqual(8)
        expect(rows[0].newsletter.newsletterBatch).not.toHaveProperty("contents")
        expect(items.every((e, i) => e.message.headers.subject === "batch-" + i % batches)).toBe(true)
        if (profile) console.info({ batchHeapBytes: delta, largestBatchRead: state.largest })
    })

    it("counts failures across every page including the final empty page", async () => {
        const start = heap()
        const totals = await newsletterMetrics("bench")
        expect(totals.totalBounced).toBe(failures)
        expect(totals.totalFailed).toBe(failures)
        if (profile) console.info({ historyHeapBytes: state.heap - start })
    })

    it("parses notifications and renders individual templates without contacting SES", () => {
        const raw = JSON.stringify({ Type: "Notification", MessageId: "notification", Message: JSON.stringify({
            eventType: "Delivery", mail: { messageId: "ses", tags: { siteId: ["test"] } },
            delivery: { timestamp: "2026-01-02T03:04:05Z", smtpResponse: "250 ok" },
        }) })
        const size = profile ? 5000 : 20
        const to = Array.from({ length: size }, (_, i) => i + "@example.org")
        const sample = {
            to, subject: "Dear %recipient.name%", html: "x".repeat(100_000) + "%recipient.name%",
            "recipient-variables": Object.fromEntries(to.map(email => [email, {
                name: "Reader", list_unsubscribe: "https://example.org", id: 1, uuid: "test", extra: 2,
            }])),
        }
        for (let run = 0; run < (profile ? 6 : 1); run++) {
            const start = performance.now()
            let suppressed = 0
            for (let n = 0; n < size * 5; n++) {
                if (classifyNotificationSuppression(parseNotificationEvent("sqs", raw))) suppressed++
            }
            const midpoint = performance.now()
            let count = 0
            for (const mail of preparePayloadIterator(sample, "test")) {
                if (mail.request.Content?.Simple?.Body?.Html?.Data?.length === 100_006) count++
            }
            const end = performance.now()
            expect(suppressed).toBe(0)
            expect(count).toBe(size)
            if (profile && run) console.info({ eventsMs: Math.round(midpoint - start), renderMs: Math.round(end - midpoint) })
        }
    }, 30_000)
})
