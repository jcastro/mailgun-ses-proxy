import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { describe, expect, it, vi } from "vitest"

const testUrl = process.env.TEST_DATABASE_URL
describe.skipIf(!testUrl)("dashboard metrics and Ghost paging (real MySQL)", () => {
    it("reuses exact submissions under contention without merging previews or distinct chunks", async () => {
        if (!testUrl || !new URL(testUrl).pathname.endsWith("_test")) throw new Error("Requires *_test database")
        vi.stubEnv("DATABASE_URL", testUrl)
        vi.resetModules()
        const { prisma, createNewsletterBatchEntry: submit, markBatchQueued } = await import("@/service/database/db")
        const { batchMetadata } = await import("@/service/database/batch-metadata")
        const { getMailgunMessageMetadata } = await import("@/lib/core/mailgun-metadata")
        const site = randomUUID()
        const message = {
            from: "from@example.org", to: "a@example.org", "v:email-id": "0123456789abcdef01234567",
            subject: "News", html: "x".repeat(262144),
        }
        try {
            const [a, b] = await Promise.all([submit(site, message), submit(site, message)])
            expect(a.id).toBe(b.id)
            await markBatchQueued(a.id, "sqs-receipt")
            expect((await submit(site, message)).queueMessageId).toBe("sqs-receipt")
            expect((await submit(site, { ...message, to: "b@example.org" })).id).not.toBe(a.id)
            const preview = { ...message, "o:testmode": true }
            const p = await submit(site, preview)
            expect((await submit(site, preview)).id).not.toBe(p.id)
            const summary = await batchMetadata([a.id, p.id], getMailgunMessageMetadata, site)
            expect(summary.get(a.id)?.metadata).toMatchObject({ subject: "News", testMode: false, recipientCount: 1 })
            expect(summary.get(p.id)?.metadata.testMode).toBe(true)
            expect(await prisma.newsletterBatch.count({ where: { siteId: site } })).toBe(4)
        } finally {
            await prisma.newsletterBatch.deleteMany({ where: { siteId: site } })
            await prisma.$disconnect()
            vi.unstubAllEnvs()
        }
    })

    it("separates local skips, unique events, delayed and resolved failures", async () => {
        if (!testUrl || !new URL(testUrl).pathname.endsWith("_test")) throw new Error("Requires *_test database")
        vi.stubEnv("DATABASE_URL", testUrl)
        vi.resetModules()
        const { prisma } = await import("@/lib/database")
        const { newsletterMetrics } = await import("@/service/dashboard-metrics")
        const { getEmailEvents } = await import("@/service/events-service/events-utils")
        const { batchMetadata } = await import("@/service/database/batch-metadata")
        const { getMailgunMessageMetadata } = await import("@/lib/core/mailgun-metadata")
        const siteId = randomUUID()
        const id = randomUUID()
        const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), "proxy-suppressed-" + randomUUID()]
        try {
            await prisma.newsletterBatch.create({ data: {
                id, batchId: "campaign", siteId, fromEmail: "sender@example.com",
                contents: JSON.stringify({ subject: "Newsletter", "o:testmode": "yes", to: "a@example.org,b@example.org",
                    html: "not-a-tag", "o:tag": ["system-news", "updates"] }),
            } })
            const summaries = await batchMetadata([id, id], getMailgunMessageMetadata, siteId)
            expect(summaries.size).toBe(1)
            expect(summaries.get(id)?.metadata).toMatchObject({ testMode: true, recipientCount: 2 })
            expect(summaries.get(id)).not.toHaveProperty("contents")
            expect((await batchMetadata([id], getMailgunMessageMetadata, randomUUID())).size).toBe(0)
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
                event(0, "delivered", "Delivery"), event(0, "delayed", "DeliveryDelay"),
                event(0, "opened", "Open"), event(0, "opened", "Open"), event(0, "clicked", "Click"),
                event(1, "delayed", "DeliveryDelay"), event(1, "failed", "Bounce"),
                event(2, "failed", "DeliveryDelay"), event(3, "failed", "Reject"), event(4, "failed", "Bounce"),
            ] })
            expect(await newsletterMetrics(id)).toMatchObject({
                totalMessages: 4, totalSuppressed: 1, totalDelivered: 1, totalOpened: 1, totalClicked: 1,
                totalDelayed: 1, totalBounced: 1, totalFailed: 2, bounceRate: 25, openRate: 100,
            })
            expect((await newsletterMetrics(randomUUID())).totalMessages).toBe(0)
            const page = (start: number, tags?: string, site = siteId) => getEmailEvents({
                siteId: site, tags, limit: 1, start, begin: 0, end: 2_000_000_000, order: "asc",
                type: "opened", url: "https://proxy.example/events",
            })
            const first = await page(0), second = await page(1)
            expect(first.items[0].message.headers.subject).toBe("Newsletter")
            expect(first.items[0].flags?.["is-test-mode"]).toBe(false)
            expect(first.items[0].id).not.toBe(second.items[0].id)
            for (const metadata of [null, JSON.stringify({ subject: "Newsletter", "o:tag": ["system-news", "updates"] })]) {
                if (metadata) await prisma.newsletterBatch.update({ where: { id }, data: { metadata } })
                expect((await page(0, "system-news AND updates")).items).toHaveLength(1)
                expect((await page(0, "not-a-tag")).items).toHaveLength(0)
                expect((await page(0, "news")).items).toHaveLength(0)
                expect((await page(0, "Newsletter")).items).toHaveLength(0)
                expect((await page(0, "updates", randomUUID())).items).toHaveLength(0)
            }
        } finally {
            await prisma.newsletterNotifications.deleteMany({ where: { messageId: { in: ids } } })
            await prisma.newsletterMessages.deleteMany({ where: { newsletterBatchId: id } })
            await prisma.newsletterBatch.deleteMany({ where: { id } })
            await prisma.$disconnect()
            vi.unstubAllEnvs()
        }
    })

    it("migrates only failed SES delays, preserving malformed, synthetic and terminal events", async () => {
        if (!testUrl || !new URL(testUrl).pathname.endsWith("_test")) throw new Error("Requires *_test database")
        vi.stubEnv("DATABASE_URL", testUrl)
        vi.resetModules()
        const { prisma } = await import("@/lib/database")
        const migration = readFileSync("prisma/migrations/20261228123000_newsletter_delivery_delay/migration.sql", "utf8")
        const delay = JSON.stringify({ eventType: "DeliveryDelay" })
        const sns = (Message: string) => JSON.stringify({ Type: "Notification", Message })
        const fixtures = [
            ["direct", "failed", delay],
            ["wrapped", "failed", sns(delay)],
            ["proxy-suppressed-id", "failed", delay],
            ["broken", "failed", "not-json"],
            ["broken-sns", "failed", sns("not-json")],
            ["bounce", "failed", sns(JSON.stringify({ eventType: "Bounce", diagnostic: "DeliveryDelay" }))],
            ["other", "delivered", delay],
        ]
        try {
            await prisma.$transaction(async tx => {
                // Shadow the real table on this connection only, never migrate other tests' rows.
                await tx.$executeRaw`CREATE TEMPORARY TABLE NewsletterNotifications (
                    messageId VARCHAR(191) PRIMARY KEY, type VARCHAR(191), rawEvent LONGTEXT
                )`
                try {
                    for (const [id, type, raw] of fixtures) {
                        await tx.$executeRaw`INSERT INTO NewsletterNotifications VALUES (${id}, ${type}, ${raw})`
                    }
                    expect(await tx.$executeRawUnsafe(migration)).toBe(2)
                    expect(await tx.$executeRawUnsafe(migration)).toBe(0)
                    const rows = await tx.$queryRaw`SELECT * FROM NewsletterNotifications`
                    expect(rows).toEqual(expect.arrayContaining(fixtures.map(([messageId, type, rawEvent]) => ({
                        messageId, type: ["direct", "wrapped"].includes(messageId) ? "delayed" : type, rawEvent,
                    }))))
                } finally {
                    await tx.$executeRaw`DROP TEMPORARY TABLE NewsletterNotifications`
                }
            })
        } finally {
            await prisma.$disconnect()
            vi.unstubAllEnvs()
        }
    })
})
