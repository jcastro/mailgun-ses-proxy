import { randomUUID } from "node:crypto"
import { describe, expect, it, vi } from "vitest"

const testUrl = process.env.TEST_DATABASE_URL
describe.skipIf(!testUrl)("dashboard metrics and Ghost paging (real MySQL)", () => {
    it("separates local skips, unique events, delayed and resolved failures", async () => {
        if (!testUrl || !new URL(testUrl).pathname.endsWith("_test")) throw new Error("Requires *_test database")
        vi.stubEnv("DATABASE_URL", testUrl)
        vi.resetModules()
        const { prisma } = await import("@/lib/database")
        const { newsletterMetrics } = await import("@/service/dashboard-metrics")
        const { getEmailEvents } = await import("@/service/events-service/events-utils")
        const siteId = randomUUID()
        const id = randomUUID()
        const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), "proxy-suppressed-" + randomUUID()]
        try {
            await prisma.newsletterBatch.create({ data: {
                id, batchId: "campaign", siteId, contents: '{"subject":"Newsletter"}', fromEmail: "sender@example.com",
            } })
            await prisma.newsletterMessages.createMany({ data: ids.map((messageId, index) => ({
                messageId, newsletterBatchId: id, formatedContents: "", toEmail: index + "@example.com",
            })) })
            const timestamp = new Date("2026-01-01T00:00:00Z")
            const event = (index: number, type: string, eventType: string) => ({
                type, messageId: ids[index], timestamp, notificationId: randomUUID(), rawEvent: JSON.stringify({
                    Type: "Notification", Message: JSON.stringify({ eventType, mail: { messageId: ids[index] } }),
                }),
            })
            await prisma.newsletterNotifications.createMany({ data: [
                event(0, "delivered", "Delivery"), event(0, "failed", "DeliveryDelay"),
                event(0, "opened", "Open"), event(0, "opened", "Open"), event(0, "clicked", "Click"),
                event(1, "failed", "DeliveryDelay"), event(1, "failed", "Bounce"),
                event(2, "failed", "DeliveryDelay"), event(3, "failed", "Reject"), event(4, "failed", "Bounce"),
            ] })
            expect(await newsletterMetrics(id)).toMatchObject({
                totalMessages: 4, totalSuppressed: 1, totalDelivered: 1, totalOpened: 1, totalClicked: 1,
                totalDelayed: 1, totalBounced: 1, totalFailed: 2, bounceRate: 25, openRate: 100,
            })
            expect((await newsletterMetrics(randomUUID())).totalMessages).toBe(0)
            const page = (start: number) => getEmailEvents({
                siteId, limit: 1, start, begin: 0, end: 2_000_000_000, order: "asc",
                type: "opened", url: "https://proxy.example/events",
            })
            const first = await page(0), second = await page(1)
            expect(first.items[0].message.headers.subject).toBe("Newsletter")
            expect(first.items[0].id).not.toBe(second.items[0].id)
        } finally {
            await prisma.newsletterNotifications.deleteMany({ where: { messageId: { in: ids } } })
            await prisma.newsletterMessages.deleteMany({ where: { newsletterBatchId: id } })
            await prisma.newsletterBatch.deleteMany({ where: { id } })
            await prisma.$disconnect()
            vi.unstubAllEnvs()
        }
    })
})
