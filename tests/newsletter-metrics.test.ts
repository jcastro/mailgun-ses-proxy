import { describe, expect, it, vi } from "vitest"
import { formatAsMailgunEvent } from "@/lib/core/aws-utils"
import { newsletterMetrics, recordFailure } from "@/service/dashboard-metrics"

const db = vi.hoisted(() => ({
    newsletterMessages: { count: vi.fn(async () => 0) },
    newsletterNotifications: { findMany: vi.fn(async () => [] as unknown[]) },
    $queryRaw: vi.fn(async () => [] as unknown[]),
}))
vi.mock("@/lib/database", () => ({ prisma: db }))

describe("newsletter metrics", () => {
    it("counts a delay, a terminal failure or a bounce once, regardless of order", () => {
        const outcomes = new Map()
        for (const [id, type] of [
            ["1", "DeliveryDelay"], ["1", "Bounce"], ["1", "DeliveryDelay"],
            ["2", "Reject"], ["2", "DeliveryDelay"], ["3", "DeliveryDelay"],
        ]) recordFailure(outcomes, id, JSON.stringify({ eventType: type }))
        recordFailure(outcomes, "4", "malformed")
        expect(Object.fromEntries(outcomes)).toEqual({ 1: "bounced", 2: "failed", 3: "delayed", 4: "failed" })
    })

    it("coalesces reads, discards rejected results and bounds history payload reads", async () => {
        db.$queryRaw.mockRejectedValueOnce(new Error("not available"))
        await expect(newsletterMetrics()).rejects.toThrow("not available")
        db.newsletterNotifications.findMany.mockResolvedValueOnce(Array.from({ length: 500 }, (_, i) => ({
            id: String(i), messageId: "a", rawEvent: JSON.stringify({ eventType: "DeliveryDelay" }),
        }))).mockResolvedValueOnce([{
            id: "500", messageId: "a", rawEvent: JSON.stringify({ Type: "Notification", Message: '{"eventType":"Bounce"}' }),
        }])
        const [one, two] = await Promise.all([newsletterMetrics(), newsletterMetrics()])
        expect(one).toEqual(two)
        expect(one).toMatchObject({ totalBounced: 1, totalDelayed: 0, totalFailed: 1, openRate: 0 })
        expect(db.$queryRaw).toHaveBeenCalledTimes(2)
        expect(db.newsletterNotifications.findMany).toHaveBeenLastCalledWith(expect.objectContaining({
            where: expect.objectContaining({ OR: [
                { messageId: { gt: "a" } },
                { messageId: "a", id: { gt: "499" } },
            ] }),
        }))
    })

    it("parses each physical batch once per page, even under the same campaign", () => {
        const read = vi.fn((id: string) => JSON.stringify({ subject: id }))
        const events = ["one", "two", "one"].map((id, i) => ({
            id: String(i), timestamp: new Date(), created: new Date(), messageId: String(i),
            type: "delivered", rawEvent: "{}",
            newsletter: {
                toEmail: i + "@example.com",
                newsletterBatch: { id, batchId: "shared", fromEmail: "test@example.com", get contents() { return read(id) } },
            },
        }))
        const page = formatAsMailgunEvent(events, "https://proxy.example/").items
        expect(page.map(e => e.message.headers.subject)).toEqual(["one", "two", "one"])
        expect(read).toHaveBeenCalledTimes(2)
        formatAsMailgunEvent(events, "https://proxy.example/")
        expect(read).toHaveBeenCalledTimes(4)
    })

    it("shares an outstanding overview even beyond its normal cache lifetime", async () => {
        vi.useFakeTimers()
        try {
            vi.advanceTimersByTime(16_000)
            let finish!: () => void
            db.$queryRaw.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve([]) }))
            const first = newsletterMetrics()
            vi.advanceTimersByTime(16_000)
            expect(newsletterMetrics()).toBe(first)
            finish()
            await first
            vi.advanceTimersByTime(14_000)
            expect(newsletterMetrics()).toBe(first)
            vi.advanceTimersByTime(2_000)
            expect(newsletterMetrics()).not.toBe(first)
            await newsletterMetrics()
        } finally {
            vi.useRealTimers()
        }
    })
})
